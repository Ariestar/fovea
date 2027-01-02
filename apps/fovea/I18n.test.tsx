import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/offline-entry.tsx";

function joined(app: App): string {
  return app.texts().join("\n");
}

async function openLanguage(app: App): Promise<void> {
  await app.waitFor("id:open-settings");
  await app.press("id:open-settings");
  await app.waitFor("id:appearance-language");
}

async function choose(app: App, value: string): Promise<void> {
  await app.press("id:appearance-language");
  await app.waitFor(`id:appearance-language-option-${value}`);
  await app.press(`id:appearance-language-option-${value}`);
}

test("language selector switches the interface between Chinese and English", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await openLanguage(app);
  expect(app.texts("id:appearance-language").join("")).toContain("跟随系统");
  expect(joined(app)).toContain("主题");

  await choose(app, "en");
  await app.waitUntil(() => joined(app).includes("Language"));
  expect(written(app)).toContain("Theme");
  expect(joined(app)).toContain("Settings");
  expect(written(app)).not.toContain("主题");

  await app.press("id:settings-close");
  await app.waitFor("id:sidebar-search");
  expect(app.accessibility("id:sidebar-search")?.label).toContain("Search commands");
  expect(app.accessibility("id:top-stash")?.label).toContain("Park a thought");
  await app.press("id:sidebar-search");
  await app.waitFor("id:command-toggle-workspace");
  expect(app.texts("id:command-toggle-workspace").join(" ")).toContain("Toggle workspace");
  await app.keyboard.press("escape");
  await app.waitFor("id:command-palette", { state: "gone" });
  await openLanguage(app);
  await choose(app, "zh-CN");
  await app.waitUntil(() => joined(app).includes("语言"));
  expect(written(app)).toContain("主题");
  expect(joined(app)).not.toContain("Language");
});

function written(app: App): string {
  return app.texts("id:settings-panel").join("\n");
}

test("Escape closes only the top page and returns to settings", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await openLanguage(app);
  await app.press("id:settings-tab-connection");
  await app.waitFor("id:settings-open-connect");
  await app.press("id:settings-open-connect");
  await app.waitFor("id:connect-url");
  await app.keyboard.press("escape");
  await app.waitFor("id:connect-url", { state: "gone" });
  expect(app.shows("id:settings-page")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-page", { state: "gone" });
});
