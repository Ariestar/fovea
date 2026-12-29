import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";
const URL = "ws://127.0.0.1:47831/ws";
const TOKEN = "0123456789abcdef0123456789abcdef";

function joined(app: App): string {
  return app.texts().join("\n");
}

async function connect(app: App): Promise<void> {
  await app.press("id:connection");
  await app.waitFor("id:connect-url");
  await app.type("id:connect-url", URL);
  await app.type("id:connect-token", TOKEN);
  await app.press("id:connect-submit");
  await app.waitUntil(() => joined(app).includes("Studio"));
}

test("Worktree overview lists real branches and selects one", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.press("id:open-worktree");
  await app.waitFor("id:worktree-overlay");
  expect(joined(app)).toContain("Worktree");
  expect(joined(app)).toContain("Attention shell");
  expect(joined(app)).toContain("深色模式的想法");
  expect(app.texts("id:worktree-stat-branches").join(" ")).toContain("Branches");
  expect(app.texts("id:worktree-stat-branches").join(" ")).toContain("2");
  expect(app.texts("id:worktree-stat-needs").join(" ")).toContain("Needs you");
  expect(app.texts("id:worktree-row-line_dark").join(" ")).toContain("深色模式的想法");

  await app.press("id:worktree-row-line_dark");
  await app.waitUntil(() => !app.shows("id:worktree-overlay"));
  await app.waitUntil(() => joined(app).includes("深色模式的想法"));
});

test("Spotlight hides side panels, restores them, and does not steal typing", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:sidebar-panel");
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");

  await app.press("id:toggle-spotlight");
  await app.waitFor("id:sidebar-panel", { state: "gone" });
  await app.waitFor("id:right-panel", { state: "gone" });
  expect(app.shows("id:composer")).toBe(true);

  // F toggles Spotlight outside inputs and restores both panels.
  await app.keyboard.press("f");
  await app.waitFor("id:sidebar-panel");
  await app.waitFor("id:right-panel");

  await app.type("id:composer", "focus");
  expect(app.value("id:composer")).toBe("focus");
  expect(app.shows("id:sidebar-panel")).toBe(true);
  expect(app.shows("id:right-panel")).toBe(true);

  await app.keyboard.press("escape");
});

test("Sidebar uses flat Working / Snoozed / Quiet layers instead of a directory tree", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.waitFor("id:layer-working");
  expect(app.texts("id:layer-working").join(" ")).toContain("Attention shell");
  expect(app.texts("id:layer-working").join(" ")).not.toContain("深色模式的想法");
  expect(app.texts("id:layer-quiet").join(" ")).toContain("深色模式的想法");
  expect(app.texts("id:layer-snoozed").join(" ")).toContain("0");
  expect(app.shows("id:branch-fold-line_attention")).toBe(false);

  await app.press("id:branch-snooze-line_dark");
  await app.waitUntil(() => app.texts("id:layer-snoozed").join(" ").includes("深色模式的想法"));
  expect(app.texts("id:layer-quiet").join(" ")).not.toContain("深色模式的想法");

  await app.press("id:branch-snooze-line_dark");
  await app.waitUntil(() => app.texts("id:layer-quiet").join(" ").includes("深色模式的想法"));
  expect(app.texts("id:layer-snoozed").join(" ")).not.toContain("深色模式的想法");
});

test("Right panel browses workspace files and shows git status with diffs", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));

  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-files");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  expect(app.texts("id:workspace-entry-src").join(" ")).toContain("src");

  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:workspace-file-path");
  await app.waitFor("id:workspace-file-editor");
  expect(app.texts("id:workspace-file-path").join(" ")).toContain("README.md");
  await app.waitFor("id:workspace-edit");
  await app.press("id:workspace-edit");
  await app.waitFor("id:workspace-save");
  await app.press("id:workspace-cancel");
  await app.waitFor("id:workspace-edit");

  await app.press("id:workspace-entry-src");
  await app.waitFor("id:workspace-entry-src/main.ts");
  await app.press("id:workspace-entry-src/main.ts");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("src/main.ts"));

  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
  expect(joined(app)).toContain("feat/attention-shell");
  await app.press("id:git-change-src/main.ts");
  await app.waitFor("id:git-diff-path");
  await app.waitFor("id:git-diff-view");
  expect(app.texts("id:git-diff-path").join(" ")).toContain("src/main.ts");
});

test("Terminal tab starts a workspace shell and closes it", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-terminal");
  await app.press("id:right-tab-terminal");
  await app.waitFor("id:terminal-open");
  await app.press("id:terminal-open");
  await app.waitFor("id:terminal-view");
  await app.waitUntil(() => joined(app).includes("运行中"));

  await app.press("id:terminal-close");
  await app.waitFor("id:terminal-open");
  await app.waitUntil(() => !app.shows("id:terminal-view"));
});
