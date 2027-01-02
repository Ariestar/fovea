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

test("Composer stacks content, Agent toolbar and context above a clear project hierarchy", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await app.waitFor("id:project-chip");
  const content = visibleFrame(app, "composer-content");
  const toolbar = visibleFrame(app, "composer-agent-toolbar");
  const context = visibleFrame(app, "composer-context-bar");
  expect(toolbar.y >= content.y + content.height - 1).toBe(true);
  expect(context.y >= toolbar.y + toolbar.height - 1).toBe(true);

  await app.press("id:project-chip");
  await app.waitFor("id:project-picker-primary");
  await app.waitFor("id:project-picker-context");
  const primary = visibleFrame(app, "project-picker-primary");
  const references = visibleFrame(app, "project-picker-context");
  expect(references.y >= primary.y + primary.height - 1).toBe(true);

  await app.press("id:reference-project-project_docs");
  await app.waitFor("id:reference-access-project_docs");
  visibleFrame(app, "reference-access-project_docs");
  expect(app.texts("id:reference-access-project_docs").join("")).toContain("只读");
  expect(app.accessibility("id:reference-access-project_docs")?.selected ?? false).toBe(false);
  await app.press("id:reference-access-project_docs");
  await app.waitUntil(() => app.texts("id:reference-access-project_docs").join("").includes("可修改"));
  expect(app.accessibility("id:reference-access-project_docs")?.selected ?? false).toBe(true);
});

test("@ references real workspace files, survives IME composition and removes the preview", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await app.waitFor("id:project-chip");
  await app.type("id:composer", "@");
  await app.waitFor("id:file-mention-README.md");
  await app.waitFor("id:file-mention-src/main.ts");

  await app.compose("id:composer", "pin");
  expect(app.value("id:composer")).toBe("@");
  expect(app.shows("id:file-mention-src/main.ts")).toBe(true);
  await app.compose("id:composer", "");

  await app.press("id:file-mention-src/main.ts");
  await app.waitUntil(() => (app.value("id:composer") ?? "").includes("@src/main.ts"));
  await app.waitFor("id:file-reference-src/main.ts");
  visibleFrame(app, "file-reference-src/main.ts");

  await app.press("id:file-reference-remove-src/main.ts");
  await app.waitUntil(() => !(app.value("id:composer") ?? "").includes("src/main.ts"));
  await app.waitFor("id:file-reference-src/main.ts", { state: "gone" });
});

test("Composer paste inserts text and workspace file URLs, and rejects unsupported file input", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await app.waitFor("id:project-chip");
  await app.paste("id:composer", { text: "先看这段" });
  await app.waitUntil(() => app.value("id:composer") === "先看这段");

  await app.paste("id:composer", {
    text: " ",
    uris: ["file:///workspace/fovea-demo/src/main.ts"],
  });
  await app.waitUntil(() => (app.value("id:composer") ?? "").includes("@src/main.ts"));
  await app.waitFor("id:file-reference-src/main.ts");

  await app.paste("id:composer", { uris: ["file:///tmp/outside.txt"] });
  await app.waitFor("id:composer-paste-error");
  expect(app.texts("id:composer-paste-error").join("")).toContain("当前项目");
});

test("Main checkout can choose an existing linked worktree from the branch picker", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await app.waitFor("id:branch-chip");
  expect(app.shows("id:worktree-chip")).toBe(false);
  await app.press("id:branch-chip");
  await app.waitFor("id:branch-linked-worktrees");
  await app.waitFor("id:context-worktree-review_worktree");
  visibleFrame(app, "context-worktree-review_worktree");
  await app.press("id:context-worktree-review_worktree");
  await app.waitFor("id:worktree-chip");
  await app.waitUntil(() => app.texts("id:context-worktree").join("").includes("fovea-demo-wt-review"));
});

test("Compact composer context separates selectors from permission and message count", async () => {
  const app = await open(ENTRY, { width: 380, height: 740, platform: "windows", reducedMotion: true });
  await app.waitFor("id:project-chip");
  await app.waitFor("id:composer-context-meta");
  const bar = visibleFrame(app, "composer-context-bar");
  const info = visibleFrame(app, "composer-info");
  const meta = visibleFrame(app, "composer-context-meta");
  expect(meta.y >= info.y + info.height - 1).toBe(true);

  const permission = visibleFrame(app, "permission-badge");
  const project = visibleFrame(app, "project-chip");
  const branch = visibleFrame(app, "branch-chip");
  for (const frame of [info, meta, permission, project, branch]) {
    expect(frame.x >= bar.x - 1 && frame.x + frame.width <= bar.x + bar.width + 1).toBe(true);
  }
  const overlaps = (
    left: { x: number; y: number; width: number; height: number },
    right: { x: number; y: number; width: number; height: number },
  ) =>
    left.x < right.x + right.width - 1 &&
    right.x < left.x + left.width - 1 &&
    left.y < right.y + right.height - 1 &&
    right.y < left.y + left.height - 1;
  expect(overlaps(permission, project)).toBe(false);
  expect(overlaps(permission, branch)).toBe(false);
  expect(overlaps(project, branch)).toBe(false);
  if (app.shows("id:composer-context")) {
    const count = visibleFrame(app, "composer-context");
    expect(count.x + count.width <= bar.x + bar.width + 1).toBe(true);
    expect(overlaps(permission, count)).toBe(false);
  }
});
