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
  // Check actual resolved control text, not only the manifest's color literals.
  const text = luminance(app.spanStyle("text:外观").color);
  const bg = luminance(color);
  expect((Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05) >= 4.5).toBe(true);
  return color;
}

async function waitTrigger(app: App, title: string): Promise<void> {
  await app.waitUntil(() => triggerText(app).includes(title));
}

/** Opens the appearance Select and picks another item, waiting for the list to close. */
async function choose(app: App, current: string, next: string): Promise<void> {
  await app.press("id:appearance-mode");
  await app.waitFor(`text:${next}`);
  await app.press(`text:${next}`);
  await app.waitUntil(() => {
    const text = triggerText(app);
    return text.includes(next) && !text.includes(current) && !app.shows(`text:${current}`);
  });
}

test("desktop appearance defaults to 跟随系统 and follows the system scheme", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:appearance-mode");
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
  await app.waitFor("id:appearance-mode");
  await app.waitFor("id:composer");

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
});
