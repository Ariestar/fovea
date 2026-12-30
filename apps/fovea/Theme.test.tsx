import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import manifest from "./nsh.json";

const ENTRY = "./src/testing/offline-entry.tsx";

function joined(app: App): string {
  return app.texts().join("\n");
}

function triggerText(app: App): string {
  return app.texts("id:appearance-mode").join("");
}

/** Relative luminance (0..1) of a resolved `#rrggbb[aa]` color from viewStyle. */
function luminance(color: string): number {
  const match = /^#([0-9a-fA-F]{6})/.exec(color.trim());
  if (!match) throw new Error(`unexpected color format: ${color}`);
  const hex = match[1];
  const channels = [0, 2, 4].map((offset) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** Resolved background of a chrome surface (`bg-surface`) that follows the appearance. */
function surfaceColor(app: App): string {
  const style = app.viewStyle("id:appearance-mode");
  if (!style || !style.backgroundColor) {
    throw new Error(`appearance-mode has no resolved background: ${JSON.stringify(style)}`);
  }
  return style.backgroundColor;
}

async function waitTone(app: App, tone: "light" | "dark"): Promise<string> {
  let color = "";
  try {
    await app.waitUntil(() => {
      color = surfaceColor(app);
      const value = luminance(color);
      return tone === "light" ? value > 0.6 : value < 0.15;
    });
  } catch (error) {
    throw new Error(`expected ${tone} surface, got ${color || "no color"}: ${String(error)}`);
  }
  // Let the shared theme transition finish before reading the resolved color.
  color = await settledSurface(app);
  expectTone(color, tone);
  expectTextContrast(app, color);
  return color;
}

/** Waits until the surface color stops changing (theme transitions are 180ms). */
async function settledSurface(app: App): Promise<string> {
  let last = surfaceColor(app);
  for (let i = 0; i < 15; i++) {
    await app.wait(40);
    const current = surfaceColor(app);
    if (current === last) return current;
    last = current;
  }
  return last;
}

function expectTone(color: string, tone: "light" | "dark"): void {
  const value = luminance(color);
  expect(tone === "light" ? value > 0.6 : value < 0.15).toBe(true);
}

/** Check actual resolved control text against the surface, not manifest literals alone. */
function expectTextContrast(app: App, background: string): void {
  const text = luminance(app.spanStyle("text:主题").color);
  const bg = luminance(background);
  expect((Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05) >= 4.5).toBe(true);
}

async function waitTrigger(app: App, title: string): Promise<void> {
  await app.waitUntil(() => triggerText(app).includes(title));
}

test("Text and status tokens keep normal text contrast on the surfaces that use them", () => {
  for (const scheme of ["light", "dark"] as const) {
    const palette = manifest.theme.cssVars[scheme];
    for (const [text, surface] of [
      ["foreground", "background"],
      ["muted-foreground", "sidebar"],
      ["subtle", "sidebar-accent"],
      ["subtle", "card"],
      ["subtle", "warn-bg"],
      ["warn", "warn-bg"],
      ["verified", "verified-bg"],
      ["destructive", "danger-bg"],
    ] as const) {
      const fg = luminance(palette[text]);
      const bg = luminance(palette[surface]);
      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      if (ratio < 4.5) throw new Error(`${scheme} ${text} on ${surface}: ${ratio.toFixed(2)}:1`);
    }
  }
});

/** Open the full settings page from the sidebar. */
async function openSettings(app: App): Promise<void> {
  await app.waitFor("id:open-settings");
  await app.press("id:open-settings");
  await app.waitFor("id:appearance-mode");
}

/** Opens a native MenuButton menu and chooses one item. */
const optionValues: Record<string, string> = {
  跟随系统: "system",
  浅色: "light",
  深色: "dark",
  默认: "default",
  纸白: "paper",
  石青: "slate",
};

async function chooseMenu(app: App, testID: string, next: string): Promise<void> {
  const value = optionValues[next];
  if (!value) throw new Error(`unknown option ${next}`);
  await app.press(`id:${testID}`);
  await app.waitFor(`id:${testID}-option-${value}`);
  await app.press(`id:${testID}-option-${value}`);
  await app.waitUntil(() => app.texts(`id:${testID}`).join("").includes(next));
}

async function choose(app: App, current: string, next: string): Promise<void> {
  await chooseMenu(app, "appearance-mode", next);
  await app.waitUntil(() => {
    const text = triggerText(app);
    return text.includes(next) && !text.includes(current);
  });
}

async function closeSettings(app: App): Promise<void> {
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:appearance-mode"));
}

test("desktop appearance defaults to 跟随系统 and follows the system scheme", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  expect(app.shows("id:open-settings")).toBe(true);
  expect(app.shows("id:settings-panel")).toBe(false);
  await app.setColorScheme("light");
  await openSettings(app);
  expect(triggerText(app)).toContain("跟随系统");
  expect(app.shows("text:浅色")).toBe(false);
  expect(app.shows("text:深色")).toBe(false);
  expect(app.spanStyle("text:主题").fontSize).toBe(14);
  expect(app.spanStyle("text:设置 >> nth=0").fontSize).toBe(16);
  const light = await waitTone(app, "light");

  await app.setColorScheme("dark");
  await waitTrigger(app, "跟随系统");
  const dark = await waitTone(app, "dark");
  expect(dark).not.toBe(light);

  await app.setColorScheme("light");
  expect(await waitTone(app, "light")).toBe(light);
});

test("selecting 浅色/深色 changes real colors, returning to 跟随系统 works, and the unsent draft stays", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  const draft = "还没发出去的草稿，切换外观也不能丢";
  await app.type("id:composer", draft);
  expect(app.value("id:composer")).toBe(draft);
  await app.setColorScheme("light");
  await openSettings(app);

  const light = await waitTone(app, "light");

  // The system is light; picking 深色 overrides it on screen.
  await choose(app, "跟随系统", "深色");
  const dark = await waitTone(app, "dark");
  expect(dark).not.toBe(light);

  // The system turns dark; picking 浅色 overrides it the other way.
  await app.setColorScheme("dark");
  await choose(app, "深色", "浅色");
  await waitTone(app, "light");

  // Explicit 浅色 stays light while the system scheme changes underneath it.
  await app.setColorScheme("light");
  await app.setColorScheme("dark");
  expect(await waitTone(app, "light")).toBe(light);
  expect(triggerText(app)).toContain("浅色");

  // Returning to 跟随系统 picks up the current system scheme (dark).
  await choose(app, "浅色", "跟随系统");
  await waitTone(app, "dark");

  await app.setColorScheme("light");
  expect(await waitTone(app, "light")).toBe(light);
  await closeSettings(app);
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe(draft);
  expect(joined(app)).not.toContain("已存入本机暂存");
});

test("per-scheme styles change real colors, keep contrast and keep the draft", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  const draft = "切换风格也要保留草稿";
  await app.type("id:composer", draft);
  await app.setColorScheme("light");
  await openSettings(app);

  const baseLight = await waitTone(app, "light");
  await chooseMenu(app, "appearance-light-style", "纸白");
  let paper = "";
  await app.waitUntil(() => {
    paper = surfaceColor(app);
    return paper !== baseLight && luminance(paper) > 0.6;
  });
  paper = await settledSurface(app);
  expect(paper).not.toBe(baseLight);
  expectTone(paper, "light");
  expectTextContrast(app, paper);

  await choose(app, "跟随系统", "深色");
  const baseDark = await settledSurface(app);
  expectTone(baseDark, "dark");
  await chooseMenu(app, "appearance-dark-style", "石青");
  let slate = "";
  await app.waitUntil(() => {
    slate = surfaceColor(app);
    return slate !== baseDark && luminance(slate) < 0.15;
  });
  slate = await settledSurface(app);
  expect(slate).not.toBe(baseDark);
  expectTone(slate, "dark");
  expectTextContrast(app, slate);

  // Each scheme keeps its own choice: light still uses 纸白 when returning.
  await choose(app, "深色", "浅色");
  await app.waitUntil(() => surfaceColor(app) === paper);
  expect(app.texts("id:appearance-light-style").join("")).toContain("纸白");
  expectTextContrast(app, paper);
  await closeSettings(app);
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe(draft);
});
