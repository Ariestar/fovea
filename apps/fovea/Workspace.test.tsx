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

test("Composer switches model and permission mode, and binds a project worktree", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.waitFor("id:model-chip");
  expect(app.texts("id:model-chip").join(" ")).toContain("claude-sonnet-5-6");
  await app.press("id:model-chip");
  await app.waitFor("id:model-option-gpt-5_2-codex");
  await app.press("id:model-option-gpt-5_2-codex");
  await app.waitUntil(() => app.texts("id:model-chip").join(" ").includes("gpt-5.2-codex"));

  expect(app.texts("id:permission-label").join(" ")).toContain("Ask");
  await app.press("id:permission-badge");
  await app.waitFor("id:permission-mode-full_access");
  await app.press("id:permission-mode-full_access");
  await app.waitUntil(() =>
    app.texts("id:permission-label").join(" ").includes("完全访问"),
  );

  await app.press("id:project-chip");
  await app.waitFor("id:project-option-project_docs");
  await app.press("id:project-option-project_docs");
  await app.waitUntil(() => app.texts("id:project-chip").join(" ").includes("docs-site"));
  await app.press("id:project-chip");
  await app.waitFor("id:worktree-toggle");
  await app.press("id:worktree-toggle");
  await app.waitFor("id:project-worktree-badge");
  expect(app.texts("id:project-chip").join(" ")).toContain("docs-site");
});

test("Persisted run tools and plan are restored in the transcript", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:persisted-run-meta-run-history-1");
  expect(joined(app)).toContain("Inspect repo");
  expect(joined(app)).toContain("Run tests");
});

test("Permission requests show command details, locations, and diffs", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:composer");
  await app.type("id:composer", "需要权限");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("允许运行本地验证命令？"));
  await app.waitUntil(() => joined(app).includes("cargo test --workspace"));
  expect(joined(app)).toContain("src/main.ts:1");
  expect(joined(app)).toContain("execute");
});

test("Workbench settings adds a project and an agent", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.waitFor("id:workbench-tab-projects");
  expect(joined(app)).toContain("/workspace/fovea-demo");

  await app.type("id:project-name-input", "new-proj");
  await app.type("id:project-path-input", "/workspace/new-proj");
  await app.press("id:project-add");
  await app.waitUntil(() => joined(app).includes("/workspace/new-proj"));

  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:agent-name-input");
  await app.type("id:agent-name-input", "Added Agent");
  await app.type("id:agent-executable-input", "/usr/local/bin/added-agent");
  await app.type("id:agent-model-input", "added-model");
  await app.press("id:agent-project-option-2");
  await app.press("id:agent-save");
  await app.waitUntil(() => joined(app).includes("Added Agent"));
  await app.press("id:workbench-close");
  await app.waitUntil(() => !app.shows("id:workbench-tab-projects"));
});

test("A new Home can add a project and agent, create a branch, and send", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.press("id:home-chip");
  await app.waitFor("id:home-create-toggle");
  await app.press("id:home-create-toggle");
  await app.waitFor("id:home-name");
  await app.type("id:home-name", "Fresh Home");
  await app.press("id:home-create-submit");
  await app.waitUntil(() => joined(app).includes("Fresh Home"));
  await app.waitUntil(() => joined(app).includes("未配置 Agent"));

  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.waitFor("id:workbench-tab-projects");
  await app.type("id:project-name-input", "fresh-project");
  await app.type("id:project-path-input", "/workspace/fresh-project");
  await app.press("id:project-add");
  await app.waitUntil(() => joined(app).includes("/workspace/fresh-project"));
  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:agent-name-input");
  await app.type("id:agent-name-input", "Fresh Agent");
  await app.type("id:agent-executable-input", "/usr/local/bin/fresh-agent");
  await app.type("id:agent-model-input", "fresh-model");
  await app.press("id:agent-project-option-0");
  await app.press("id:agent-save");
  await app.waitUntil(() => joined(app).includes("Fresh Agent"));
  await app.press("id:workbench-close");
  await app.waitUntil(() => !app.shows("id:workbench-tab-projects"));

  await app.press("id:new-branch-top");
  await app.waitFor("id:branch-title");
  await app.type("id:branch-title", "First branch");
  await app.press("id:branch-create");
  await app.waitUntil(() => joined(app).includes("First branch"));
  await app.waitFor("id:composer");
  await app.type("id:composer", "开始执行");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("收到。"));
});
