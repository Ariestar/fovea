import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";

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
  const text = luminance(app.spanStyle("text:外观").color);
  const bg = luminance(background);
  expect((Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05) >= 4.5).toBe(true);
}

async function waitTrigger(app: App, title: string): Promise<void> {
  await app.waitUntil(() => triggerText(app).includes(title));
}

/** Opens the anchored Settings panel from the single bottom-left Settings entry. */
async function openSettings(app: App): Promise<void> {
  await app.waitFor("id:open-settings");
  await app.press("id:open-settings");
  await app.waitFor("id:appearance-mode");
}

/** Opens a native MenuButton menu and chooses one item. */
async function chooseMenu(app: App, testID: string, next: string): Promise<void> {
  await app.press(`id:${testID}`);
  await app.waitUntil(() => (app.menu() ?? []).some((item) => item.label === next));
  await app.chooseMenuItem(next);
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
  await openSettings(app);
  expect(triggerText(app)).toContain("跟随系统");
  expect(app.shows("text:浅色")).toBe(false);
  expect(app.shows("text:深色")).toBe(false);
  expect(app.spanStyle("text:外观").fontSize).toBe(13);
  expect(app.spanStyle("text:Fovea").fontSize).toBe(16);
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
  await openSettings(app);

  const draft = "还没发出去的草稿，切换外观也不能丢";
  await app.type("id:composer", draft);
  expect(app.value("id:composer")).toBe(draft);
  const light = await waitTone(app, "light");

  // The system is light; picking 深色 overrides it on screen.
  await choose(app, "跟随系统", "深色");
  const dark = await waitTone(app, "dark");
  expect(dark).not.toBe(light);
  expect(app.value("id:composer")).toBe(draft);

  // The system turns dark; picking 浅色 overrides it the other way.
  await app.setColorScheme("dark");
  await choose(app, "深色", "浅色");
  await waitTone(app, "light");
  expect(app.value("id:composer")).toBe(draft);

  // Explicit 浅色 stays light while the system scheme changes underneath it.
  await app.setColorScheme("light");
  await app.setColorScheme("dark");
  expect(await waitTone(app, "light")).toBe(light);
  expect(triggerText(app)).toContain("浅色");
  expect(app.value("id:composer")).toBe(draft);

  // Returning to 跟随系统 picks up the current system scheme (dark).
  await choose(app, "浅色", "跟随系统");
  await waitTone(app, "dark");
  expect(app.value("id:composer")).toBe(draft);

  await app.setColorScheme("light");
  expect(await waitTone(app, "light")).toBe(light);
  expect(app.value("id:composer")).toBe(draft);
  expect(joined(app)).not.toContain("已存入本机暂存");
  await closeSettings(app);
  expect(app.value("id:composer")).toBe(draft);
});

test("per-scheme styles change real colors, keep contrast and keep the draft", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  const draft = "切换风格也要保留草稿";
  await app.type("id:composer", draft);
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
  expect(app.value("id:composer")).toBe(draft);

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
  expect(app.value("id:composer")).toBe(draft);

  // Each scheme keeps its own choice: light still uses 纸白 when returning.
  await choose(app, "深色", "浅色");
  await app.waitUntil(() => surfaceColor(app) === paper);
  expect(app.texts("id:appearance-light-style").join("")).toContain("纸白");
  expectTextContrast(app, paper);
  expect(app.value("id:composer")).toBe(draft);
});
