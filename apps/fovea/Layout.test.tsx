import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";

function visibleFrame(app: App, id: string) {
  const frame = app.layout(`id:${id}`);
  if (!frame || frame.clipped || frame.hidden || frame.width <= 0 || frame.height <= 0) {
    throw new Error(`${id} is not fully visible: ${JSON.stringify(frame)}`);
  }
  return frame;
}

test("Compact title and settings controls fit the minimum desktop width", async () => {
  const app = await open(ENTRY, { width: 380, height: 620, platform: "windows", reducedMotion: true });
  await app.waitFor("id:rename-branch-title");
  const title = visibleFrame(app, "rename-branch-title");
  const search = visibleFrame(app, "top-search");
  expect(title.x + title.width <= search.x + 1).toBe(true);
  expect(app.shows("id:home-chip")).toBe(false);
  await app.press("id:toggle-sidebar");
  await app.press("id:open-settings");
  await app.waitFor("id:appearance-mode");
  const mode = app.layout("id:appearance-mode");
  if (!mode || mode.hidden) throw new Error("The theme selector is missing");
  expect(mode.width >= 180 && mode.height >= 32).toBe(true);
  expect(mode.x >= 16 && mode.x + mode.width <= 365).toBe(true);
  expect(mode.y >= 48 && mode.y + mode.height <= 620).toBe(true);
  await app.press("id:appearance-mode");
  await app.press("id:appearance-mode-option-dark");
  await app.waitUntil(() => app.texts("id:appearance-mode").join("").includes("深色"));
  await app.press("id:settings-section");
  await app.press("id:settings-section-option-conversation");
  await app.waitUntil(() => app.texts("id:settings-section").join("").includes("对话"));
  await app.press("id:settings-close");
  await app.waitFor("id:composer");
});

test("Three panes keep the model readable and send actions on the trailing edge", async () => {
  const app = await open(ENTRY, { width: 980, height: 800, platform: "windows", reducedMotion: true });
  await app.waitFor("id:model-chip");
  await app.waitFor("id:toggle-right");
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");
  await app.waitUntil(() => (app.layout("id:composer")?.width ?? 1000) < 400);
  expect(visibleFrame(app, "model-chip").width >= 100).toBe(true);
  const input = visibleFrame(app, "composer");
  const send = visibleFrame(app, "send");
  expect(Math.abs(send.x + send.width - input.x - input.width) <= 2).toBe(true);
  visibleFrame(app, "permission-badge");
  visibleFrame(app, "project-chip");
  visibleFrame(app, "branch-chip");
  expect(app.shows("id:worktree-chip")).toBe(false);
  expect(app.accessibility("id:toggle-right")?.selected).toBe(true);
});


test("Narrow workbench keeps the Agent list visible and creation cancellable", async () => {
  const app = await open(ENTRY, { width: 380, height: 740, platform: "windows", reducedMotion: true });
  await app.waitFor("id:project-chip");
  await app.press("id:toggle-sidebar");
  await app.press("id:open-settings");
  await app.press("id:settings-section");
  await app.press("id:settings-section-option-workspace");
  await app.press("id:workbench-tab-agents");
  visibleFrame(app, "agent-new-toggle");
  visibleFrame(app, "agent-row-agent_claude");
  await app.press("id:agent-new-toggle");
  await app.waitFor("id:agent-name-input");
  await app.press("id:agent-cancel-edit");
  await app.waitFor("id:agent-name-input", { state: "gone" });
  visibleFrame(app, "agent-row-agent_claude");
});
