import { expect, open, test } from "nsh/test";
import type { App, LayoutTreeNode } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";

function findTestIds(node: LayoutTreeNode, prefix: string, out: string[] = []): string[] {
  if (node.testID?.startsWith(prefix)) out.push(node.testID);
  for (const child of node.children) findTestIds(child, prefix, out);
  return out;
}

function joined(app: App): string {
  return app.texts().join("\n");
}

async function connect(app: App): Promise<void> {
  await app.waitFor("id:home-chip");
  await app.waitUntil(() => joined(app).includes("Studio"));
}

test("Sidebar renders the branch hierarchy and selects a child branch", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:branch-tree");
  expect(app.shows("id:branch-open-line_attention")).toBe(true);
  expect(app.shows("id:branch-open-line_dark")).toBe(true);
  await app.press("id:branch-open-line_dark");
  await app.waitUntil(() => joined(app).includes("深色模式的想法"));
});

test("Spotlight dims both panels without remounting or replaying their entrance", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", clock: {} });
  await connect(app);
  const clock = app.clock;
  if (!clock) throw new Error("expected a manual clock");
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  clock.pause();
  await clock.runFor(300);
  // viewStyle reports targets, not intermediate frames. A remount would lose the Files tab.
  for (let i = 0; i < 3; i++) {
    await app.press("id:toggle-spotlight");
    await clock.runFor(32);
    expect(app.shows("id:sidebar-panel")).toBe(true);
    expect(app.shows("id:workspace-entry-README.md")).toBe(true);
    await app.press("id:toggle-spotlight");
    await clock.runFor(32);
  }
  await clock.runFor(350);
  expect(app.shows("id:workspace-entry-README.md")).toBe(true);
  expect(app.viewStyle("id:sidebar-panel")?.opacity).toBe(1);
  expect(app.viewStyle("id:right-panel")?.opacity).toBe(1);
  expect(app.viewStyle("id:sidebar-search")?.opacity).toBe(1);
  expect(app.viewStyle("id:right-panel-dim")?.opacity).toBe(1);
});

test("Spotlight dims peripheral panels and restores them without stealing typing", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:sidebar-panel");
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");

  await app.press("id:toggle-spotlight");
  await app.wait(250);
  expect(app.shows("id:sidebar-panel")).toBe(true);
  expect(app.shows("id:right-panel")).toBe(true);
  expect(app.viewStyle("id:sidebar-search")?.opacity).toBeCloseTo(0.38, 5);
  expect(app.viewStyle("id:right-panel-dim")?.opacity).toBeCloseTo(0.32, 5);
  expect(app.shows("id:composer")).toBe(true);

  // F toggles Spotlight outside inputs and restores both panels.
  await app.keyboard.press("f");
  await app.wait(250);
  expect(app.shows("id:sidebar-panel")).toBe(true);
  expect(app.shows("id:right-panel")).toBe(true);
  expect(app.viewStyle("id:sidebar-search")?.opacity).toBe(1);
  expect(app.viewStyle("id:right-panel-dim")?.opacity).toBe(1);

  await app.type("id:composer", "focus");
  expect(app.value("id:composer")).toBe("focus");
  expect(app.shows("id:sidebar-panel")).toBe(true);
  expect(app.shows("id:right-panel")).toBe(true);

  await app.keyboard.press("escape");
});

test("closing directive details clears the source marker without changing the draft", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.type("id:composer", "preserve this draft");
  const source = "id:attention-gate-open";
  await app.waitFor(source);
  await app.press(source);
  await app.waitFor("id:instruction-detail-title");
  expect(app.shows("id:attention-gate")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:instruction-detail-title", { state: "gone" });
  await app.waitFor("id:attention-gate");
  expect(app.shows("id:attention-gate-open")).toBe(true);
  expect(app.value("id:composer")).toBe("preserve this draft");
});

test("branch search keeps the current rows through IME composition and clears immediately", async () => {
  const app = await open(ENTRY, { width: 1200, height: 900, platform: "windows" });
  await connect(app);
  await app.waitFor("id:branch-search");
  await app.compose("id:branch-search", "shen");
  expect(app.shows("id:branch-open-line_dark")).toBe(true);
  expect(joined(app)).not.toContain("没有匹配的分支");
  await app.compose("id:branch-search", "");
  await app.type("id:branch-search", "深色");
  await app.waitUntil(() => !app.shows("id:branch-open-line_attention"));
  expect(app.shows("id:branch-open-line_dark")).toBe(true);
  await app.press("id:branch-search-clear");
  await app.waitFor("id:branch-open-line_attention");
  expect(app.value("id:branch-search")).toBe("");
});

test("Sidebar search finds message content and jumps to the branch", async () => {
  const app = await open(ENTRY, { width: 1200, height: 900, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.press("id:branch-open-line_dark");
  await app.waitUntil(() => !joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:branch-search", "证据留在");
  await app.waitFor("id:search-content-matches");
  await app.waitFor("id:search-hit-msg_a2");
  expect(joined(app)).toContain("先说结果：三条分支已经合并");
  await app.press("id:search-hit-msg_a2");
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.waitUntil(() => app.value("id:branch-search") === "");
  await app.waitFor("id:search-content-matches", { state: "gone" });
});

test("Sidebar expands and collapses nested branch children", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:branch-toggle-line_attention");
  expect(app.shows("id:branch-open-line_dark")).toBe(true);
  await app.press("id:branch-toggle-line_attention");
  await app.waitFor("id:branch-open-line_dark", { state: "gone" });
  expect(app.texts("id:branch-hidden-line_attention").join("")).toBe("1");
  await app.press("id:branch-toggle-line_attention");
  await app.waitFor("id:branch-open-line_dark");
  await app.press("id:branch-snooze-line_dark");
  expect(app.shows("id:branch-open-line_dark")).toBe(true);
});

test("Right panel splits into two resizable panes and collapses back", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-drop-bottom-dock-main");
  await app.drag("id:right-tab-git", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  await app.press("id:right-tab-terminal");
  await app.waitFor("id:terminal-open");
  await app.press("id:right-layout-reset");
  await app.waitFor("id:workspace-dock");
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

  await app.press("id:workspace-copy-path");
  await app.waitUntil(() => app.clipboard() === "src/main.ts");

  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
  expect(joined(app)).toContain("feat/attention-shell");
  await app.press("id:git-change-src/main.ts");
  await app.waitFor("id:git-diff-path");
  await app.waitFor("id:git-diff-view");
  expect(app.texts("id:git-diff-path").join(" ")).toContain("src/main.ts");
  await app.press("id:git-copy-diff");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("export const focus = 'fovea'"));
  await app.press("id:git-open-file");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("src/main.ts"));
  await app.waitFor("id:workspace-entry-src/main.ts");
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
  await app.press("id:terminal-close-cancel");
  await app.waitFor("id:terminal-close-confirm", { state: "gone" });
  await app.waitFor("id:terminal-view");
  await app.press("id:terminal-close");
  await app.press("id:terminal-close-confirm");
  await app.waitFor("id:terminal-open");
  await app.waitUntil(() => !app.shows("id:terminal-view"));
});

test("Preview tab accepts a local URL and exposes the WebView surface", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-preview");
  await app.press("id:right-tab-preview");
  await app.waitFor("id:preview-tab");
  await app.waitFor("id:preview-url");
  await app.clear("id:preview-url");
  await app.type("id:preview-url", "not-a-url");
  await app.press("id:preview-open");
  await app.waitFor("id:preview-error");
  expect(app.texts("id:preview-error").join("")).toContain("http");
});

test("Terminal split view shows two shells and can collapse back", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-terminal");
  await app.press("id:right-tab-terminal");
  await app.waitFor("id:terminal-open");
  await app.press("id:terminal-open");
  await app.waitFor("id:terminal-view");
  await app.press("id:terminal-new");
  await app.waitFor("id:terminal-session-1");
  await app.press("id:terminal-split-toggle");
  await app.waitFor("id:terminal-split");
  await app.waitFor("id:terminal-view-secondary");
  await app.press("id:terminal-split-toggle");
  await app.waitFor("id:terminal-view-secondary", { state: "gone" });
});

test("Composer switches model and permission mode, and binds a project worktree", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.waitFor("id:model-chip");
  expect(app.texts("id:model-chip").join(" ")).toContain("claude-sonnet-5-6");
  await app.press("id:model-chip");
  await app.waitFor("id:model-option-default");
  expect(app.shows("id:model-option-gpt-5_2-codex")).toBe(false);
  await app.keyboard.press("escape");

  expect(app.texts("id:permission-label").join(" ")).toContain("询问权限");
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
  await app.press("id:worktree-chip");
  await app.waitFor("id:context-worktree-new");
  await app.press("id:context-worktree-new");
  await app.waitUntil(() => app.texts("id:context-worktree").join(" ").includes("fovea/line_attention"));
  expect(app.texts("id:project-chip").join(" ")).toContain("docs-site");
});

test("tool detail reveals settle to the latest state during rapid reversals", async () => {
  for (const reducedMotion of [false, true]) {
    const app = await open(ENTRY, {
      width: 1200, height: 840, platform: "windows", reducedMotion, clock: {},
    });
    await connect(app);
    await app.waitFor("id:run-activity-run-history-1");
    await app.press("id:run-activity-run-history-1");
    await app.waitFor("id:tool-hist-tool-1");
    const clock = app.clock;
    if (!clock) throw new Error("expected a manual clock");
    clock.pause();
    await clock.runFor(300);
    expect(app.accessibility("id:tool-hist-tool-1")?.expanded ?? false).toBe(false);
    await app.press("id:tool-hist-tool-1");
    expect(app.accessibility("id:tool-hist-tool-1")?.expanded).toBe(true);
    await clock.runFor(24);
    await app.press("id:tool-hist-tool-1");
    await clock.runFor(24);
    await app.press("id:tool-hist-tool-1");
    await clock.runFor(500);
    expect(app.accessibility("id:tool-hist-tool-1")?.expanded).toBe(true);
    expect(joined(app)).toContain("cargo test");
    await app.press("id:tool-hist-tool-1");
    await clock.runFor(reducedMotion ? 0 : 500);
    expect(app.accessibility("id:tool-hist-tool-1")?.expanded ?? false).toBe(false);
    expect(joined(app)).not.toContain("cargo test");
  }
});

test("Persisted run tools and plan are restored in the transcript", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:persisted-run-meta-run-history-1");
  expect(app.shows("id:tool-hist-tool-1")).toBe(false);
  await app.press("id:run-activity-run-history-1");
  await app.waitFor("id:tool-hist-tool-1");
  expect(joined(app)).toContain("Inspect repo");
  expect(joined(app)).toContain("Run tests");
  await app.waitFor("id:tool-icon-hist-read");
  await app.waitFor("id:tool-icon-hist-search");
  await app.waitFor("id:tool-icon-hist-tool-1");
  const step = app.layout("id:tool-icon-hist-tool-1")!;
  expect(step.x > app.layout("id:run-activity-run-history-1")!.x).toBe(true);
  expect(Math.abs(step.x - app.layout("id:tool-icon-hist-read")!.x) < 1).toBe(true);
  await app.press("id:run-activity-run-history-1");
  await app.waitFor("id:tool-step-hist-tool-1", { state: "gone" });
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

test("Model chip replaces configured guesses with models the Agent advertises", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:composer");
  await app.type("id:composer", "列出可选模型");
  await app.press("id:send");
  await app.waitFor("id:model-chip");
  await app.press("id:model-chip");
  await app.waitFor("id:model-option-model-2");
  await app.waitUntil(() => joined(app).includes("Model 2"));
  await app.press("id:model-option-model-2");
  await app.waitUntil(() => app.texts("id:model-chip").join(" ").includes("Model 2"));
  await app.press("id:model-chip");
  await app.waitUntil(() => joined(app).includes("跟随 Agent 默认 · 当前 model-1"));
  await app.press("id:model-chip");

  await app.waitFor("id:config-chip-thought_level");
  expect(app.texts("id:config-chip-thought_level").join(" ")).toContain("Reasoning · Medium");
  await app.press("id:config-chip-thought_level");
  await app.waitFor("id:config-option-thought_level-high");
  await app.press("id:config-option-thought_level-high");
  await app.waitUntil(() =>
    app.texts("id:config-chip-thought_level").join(" ").includes("Reasoning · High"),
  );
  await app.waitFor("id:mode-chip");
  expect(app.texts("id:mode-chip").join(" ")).toContain("模式 · Default");
  await app.press("id:mode-chip");
  await app.waitFor("id:mode-option-plan");
  await app.press("id:mode-option-plan");
  await app.waitUntil(() => app.texts("id:mode-chip").join(" ").includes("模式 · Plan"));
  await app.type("id:composer", "再次列出可选模型");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("thought_level=high"));
  await app.waitUntil(() => joined(app).includes("mode=plan"));

  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:agent-details-agent_claude");
  await app.press("id:agent-details-agent_claude");
  await app.waitUntil(() => app.texts("id:agent-ledger-agent_claude-models").join(" ").includes("已声明 2 项"));
});

test("Model chip reports when the Agent advertises no model selector", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:composer");
  await app.type("id:composer", "不支持模型");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.waitFor("id:model-chip");
  await app.waitUntil(() => app.texts("id:model-chip").join(" ").includes("默认模型"));
  await app.press("id:model-chip");
  await app.waitFor("id:model-option-default");
  expect(app.shows("id:model-option-gpt-5_2-codex")).toBe(false);
});

test("Files can create a new empty file and open it for editing", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.press("id:workspace-new-file");
  await app.waitFor("id:workspace-new-file-input");
  await app.type("id:workspace-new-file-input", "NEW.md");
  await app.press("id:workspace-new-file-create");
  await app.waitUntil(() => joined(app).includes("NEW.md"));
  await app.waitFor("id:workspace-file-path");
  expect(app.texts("id:workspace-file-path").join(" ")).toContain("NEW.md");
  await app.waitFor("id:workspace-entry-NEW.md");
  await app.waitFor("id:workspace-edit");
});

test("Files search finds nested workspace files and opens them in their directory", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.type("id:workspace-file-search", "main");
  await app.waitFor("id:workspace-search-result-src/main.ts");
  await app.press("id:workspace-search-result-src/main.ts");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("src/main.ts"));
  await app.waitFor("id:workspace-entry-src/main.ts");
  await app.waitUntil(() => joined(app).includes("/src"));
  await app.waitFor("id:workspace-file-search");
  expect(app.value("id:workspace-file-search")).toBe("");
});

test("Files content search finds matching lines and opens the file", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.type("id:workspace-file-search", "fovea");
  await app.submit("id:workspace-file-search");
  await app.waitFor("id:workspace-content-results");
  await app.waitFor("id:workspace-content-result-src/main.ts-1");
  await app.waitUntil(() => joined(app).includes("export const focus = 'fovea';"));
  await app.press("id:workspace-content-result-src/main.ts-1");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("src/main.ts"));
  await app.waitFor("id:workspace-content-results", { state: "gone" });
});

test("Files rename an open file and delete it only after explicit confirmation", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:workspace-file-path");

  await app.press("id:workspace-rename");
  await app.waitFor("id:workspace-rename-input");
  await app.clear("id:workspace-rename-input");
  await app.type("id:workspace-rename-input", "GUIDE.md");
  await app.press("id:workspace-rename-save");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("GUIDE.md"));
  await app.waitFor("id:workspace-entry-GUIDE.md");
  await app.waitFor("id:workspace-entry-README.md", { state: "gone" });

  await app.press("id:workspace-delete");
  expect(app.texts("id:workspace-file-path").join(" ")).toContain("GUIDE.md");
  await app.waitFor("id:workspace-delete-cancel");
  await app.press("id:workspace-delete-cancel");
  await app.waitFor("id:workspace-delete-cancel", { state: "gone" });
  await app.press("id:workspace-delete");
  await app.press("id:workspace-delete");
  await app.waitFor("id:workspace-file-path", { state: "gone" });
  await app.waitFor("id:workspace-entry-GUIDE.md", { state: "gone" });
});

test("Git tab stages, unstages, commits and attaches review notes to reply", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
  await app.press("id:git-change-src/main.ts");
  await app.waitFor("id:git-diff-view");

  await app.type("id:git-review-note", "请检查边界条件");
  await app.press("id:git-review-add");
  await app.waitUntil(() => joined(app).includes("请检查边界条件"));
  await app.press("id:git-review-attach");
  await app.waitUntil(() => (app.value("id:composer") ?? "").includes("[Code review notes]"));
  expect(app.value("id:composer")).toContain("src/main.ts");

  await app.press("id:git-stage-all");
  await app.waitFor("id:git-unstage-src/main.ts");
  await app.waitFor("id:git-unstage-all");
  await app.press("id:git-unstage-all");
  await app.waitFor("id:git-stage-src/main.ts");
  await app.press("id:git-stage-src/main.ts");
  await app.waitFor("id:git-unstage-src/main.ts");
  await app.press("id:git-unstage-src/main.ts");
  await app.waitFor("id:git-stage-src/main.ts");
  await app.press("id:git-stage-src/main.ts");
  await app.waitFor("id:git-unstage-src/main.ts");

  await app.type("id:git-commit-message", "fix: verify git review flow");
  await app.press("id:git-commit");
  await app.waitUntil(() => joined(app).includes("Working tree clean"));
  expect(joined(app)).toContain("0 staged");
  await app.waitFor("id:git-push");
  await app.press("id:git-push");
  await app.waitFor("id:git-push", { state: "gone" });
});

test("Git branch menu blocks switching a dirty tree and switches after committing", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-branch-menu");
  expect(app.texts("id:git-branch-menu").join(" ")).toContain("feat/attention-shell");
  await app.waitFor("id:git-pr-status");
  await app.waitUntil(() => app.texts("id:git-pr-checks").join(" ").includes("2/3"));

  await app.press("id:git-branch-menu");
  await app.waitFor("id:git-branch-option-main");
  await app.press("id:git-branch-option-main");
  await app.waitUntil(() => joined(app).includes("uncommitted changes"));
  expect(app.texts("id:git-branch-menu").join(" ")).toContain("feat/attention-shell");

  await app.press("id:git-stage-src/main.ts");
  await app.waitFor("id:git-unstage-src/main.ts");
  await app.type("id:git-commit-message", "chore: clean before switch");
  await app.press("id:git-commit");
  await app.waitUntil(() => joined(app).includes("Working tree clean"));
  await app.press("id:git-branch-menu");
  await app.waitFor("id:git-branch-option-main");
  await app.press("id:git-branch-option-main");
  await app.waitUntil(() => app.texts("id:git-branch-menu").join(" ").includes("main"));
  expect(app.texts("id:git-branch-menu").join(" ")).not.toContain("feat/attention-shell");
});

test("Git branch manager renames the current branch and safely deletes another", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-branch-menu");
  await app.press("id:git-branch-manage-toggle");
  await app.waitFor("id:git-branch-rename-input");
  await app.clear("id:git-branch-rename-input");
  await app.type("id:git-branch-rename-input", "feat/renamed");
  await app.press("id:git-branch-rename");
  await app.waitUntil(() => app.texts("id:git-branch-menu").join(" ").includes("feat/renamed"));
  await app.waitFor("id:git-worktree-feat/renamed");
  await app.press("id:git-worktree-prune");
  await app.waitFor("id:git-branch-delete-main");
  await app.press("id:git-branch-delete-main");
  await app.waitFor("id:git-branch-delete-main");
  await app.press("id:git-branch-delete-main");
  await app.waitFor("id:git-branch-delete-main", { state: "gone" });
  await app.press("id:git-branch-menu");
  await app.waitUntil(() => app.shows("id:git-branch-option-feat/renamed"));
  expect(app.shows("id:git-branch-option-main")).toBe(false);
});

test("Git history lists recent commits and opens a commit patch", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-commit-aaaaaaa");
  await app.waitUntil(() => joined(app).includes("feat: seed workspace"));
  await app.press("id:git-commit-aaaaaaa");
  await app.waitFor("id:git-commit-detail");
  await app.waitFor("id:git-commit-diff");
  expect(joined(app)).toContain("aaaaaaa");
  await app.waitFor("id:git-commit-compare-toggle");
  await app.press("id:git-commit-compare-toggle");
  await app.waitFor("id:git-commit-diff");
  await app.press("id:git-commit-compare-toggle");
  await app.waitFor("id:git-commit-diff");
});

test("full-page settings exposes conversation, shortcuts, connection, storage and about", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("后台运行"));
  await app.press("id:open-settings");
  await app.waitFor("id:settings-page");
  await app.press("id:settings-tab-conversation");
  await app.waitFor("id:setting-machine-activity");
  await app.press("id:setting-machine-activity");
  expect(app.accessibility("id:setting-machine-activity")?.selected).toBe(false);

  await app.press("id:settings-tab-notifications");
  await app.waitFor("id:setting-notifications-enabled");
  expect(app.accessibility("id:setting-notifications-enabled")?.selected).toBe(false);

  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("id:shortcut-command-palette");
  expect(joined(app)).toContain("打开命令面板");

  await app.press("id:settings-tab-connection");
  await app.waitFor("id:settings-open-connect");
  expect(joined(app)).toContain("Studio");
  expect(joined(app)).toContain("已连接");

  await app.press("id:settings-tab-storage");
  await app.waitFor("id:settings-clear-reading");
  expect(joined(app)).toContain("暂存的想法");
  await app.waitFor("id:settings-export-home");
  await app.press("id:settings-export-home");
  await app.waitUntil(() => joined(app).includes("/data/exports/home.fovea.json"));

  await app.press("id:settings-tab-about");
  expect(joined(app)).toContain("Native Shell");

  await app.press("id:settings-close");
  await app.waitFor("id:settings-page", { state: "gone" });
  expect(joined(app)).not.toContain("后台运行");
  expect(joined(app)).toContain("待你处理");
});

test("Workbench settings discovers and adds a local ACP adapter", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:detected-agent-claude-code");
  await app.waitUntil(() => joined(app).includes("/usr/local/bin/claude-agent-acp"));
  await app.press("id:detected-agent-add-claude-code");
  await app.waitFor("id:detected-agent-add-claude-code", { state: "gone" });
  expect(joined(app)).toContain("已添加");
});

test("Workbench settings probes a Project directory", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.waitFor("id:project-probe-project_docs");
  await app.press("id:project-probe-project_docs");
  await app.waitUntil(() => joined(app).includes("/workspace/docs-site"));
  await app.waitFor("id:project-probe-result-project_docs");
  expect(joined(app)).toContain("可用");
});

test("Workbench settings probes an Agent executable and reports its version", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:agent-probe-agent_claude");
  await app.press("id:agent-probe-agent_claude");
  await app.waitUntil(() => joined(app).includes("Claude Code 1.2.0"));
  await app.waitFor("id:agent-probe-result-agent_claude");
});

test("Renaming the current branch from the topbar updates the conversation title", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitFor("id:rename-branch-title");
  await app.press("id:rename-branch-title");
  await app.waitFor("id:rename-branch-input");
  await app.clear("id:rename-branch-input");
  await app.type("id:rename-branch-input", "核心发布方案");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:topbar-path").join(" ").includes("核心发布方案"));
  await app.waitFor("id:rename-branch-input", { state: "gone" });
  expect(app.texts("id:rename-branch-title").join(" ")).toContain("核心发布方案");
});

test("Workbench settings adds a project and an agent", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.press("id:open-settings");
  await app.waitFor("id:settings-page");
  await app.waitFor("id:open-workbench");
  expect(app.layout("id:settings-page")?.width).toBe(1200);
  await app.press("id:open-workbench");
  await app.waitFor("id:workbench-tab-projects");
  expect(joined(app)).toContain("/workspace/fovea-demo");

  expect(app.shows("id:project-name-input")).toBe(false);
  await app.press("id:project-new-toggle");
  await app.type("id:project-name-input", "new-proj");
  await app.type("id:project-path-input", "/workspace/new-proj");
  await app.press("id:project-add");
  await app.waitUntil(() => joined(app).includes("/workspace/new-proj"));

  await app.press("id:workbench-tab-agents");
  await app.press("id:agent-new-toggle");
  await app.waitFor("id:agent-name-input");
  await app.type("id:agent-name-input", "Added Agent");
  await app.type("id:agent-executable-input", "/usr/local/bin/added-agent");
  await app.type("id:agent-model-input", "added-model");
  await app.press("id:agent-project-option-2");
  await app.press("id:agent-save");
  await app.waitUntil(() => joined(app).includes("Added Agent"));
  await app.press("id:settings-close");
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
  await app.waitUntil(() => joined(app).includes("Claude Code"));

  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.waitFor("id:workbench-tab-projects");
  expect(app.shows("id:project-name-input")).toBe(false);
  await app.press("id:project-new-toggle");
  await app.type("id:project-name-input", "fresh-project");
  await app.type("id:project-path-input", "/workspace/fresh-project");
  await app.press("id:project-add");
  await app.waitUntil(() => joined(app).includes("/workspace/fresh-project"));
  await app.press("id:workbench-tab-agents");
  await app.press("id:agent-new-toggle");
  await app.waitFor("id:agent-name-input");
  await app.type("id:agent-name-input", "Fresh Agent");
  await app.type("id:agent-executable-input", "/usr/local/bin/fresh-agent");
  await app.type("id:agent-model-input", "fresh-model");
  await app.press("id:agent-project-option-0");
  await app.press("id:agent-save");
  await app.waitUntil(() => joined(app).includes("Fresh Agent"));
  await app.press("id:settings-close");
  await app.waitUntil(() => !app.shows("id:workbench-tab-projects"));

  await app.press("id:new-branch-top");
  await app.waitFor("id:blank-line");
  await app.press("id:rename-branch-title");
  await app.waitFor("id:rename-branch-input");
  await app.clear("id:rename-branch-input");
  await app.type("id:rename-branch-input", "First branch");
  await app.submit("id:rename-branch-input");
  await app.waitUntil(() => joined(app).includes("First branch"));
  await app.waitFor("id:composer");
  await app.type("id:composer", "开始执行");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("收到。"));
});

test("Markdown files toggle between source editor and rendered preview", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("fovea-demo"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:workspace-preview-toggle");
  await app.press("id:workspace-preview-toggle");
  await app.waitFor("id:workspace-document-preview");
  await app.waitUntil(() => joined(app).includes("演示工作区的 README"));
  expect(app.shows("id:workspace-file-editor")).toBe(false);
  await app.press("id:workspace-preview-toggle");
  await app.waitFor("id:workspace-file-editor");
});

test("Review width and tree visibility preserve the open document and panel size", async () => {
  const app = await open(ENTRY, { width: 1280, height: 820, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-files");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  const initial = app.layout("id:right-panel")!.width;
  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:workspace-toggle-tree");
  await app.press("id:workspace-edit");
  await app.press("id:workspace-toggle-tree");
  await app.waitFor("id:workspace-file-search", { state: "gone" });
  await app.press("id:right-wide-toggle");
  await app.waitUntil(() => (app.layout("id:right-panel")?.width ?? 0) > initial + 100);
  expect(app.shows("id:workspace-save")).toBe(true);
  await app.press("id:right-wide-toggle");
  await app.waitUntil(() => app.layout("id:right-panel")?.width === initial);
  await app.press("id:workspace-cancel");
  await app.press("id:workspace-tab-close-README.md");
  await app.waitFor("id:workspace-entry-README.md");
  expect(app.shows("id:workspace-file-path")).toBe(false);
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
});

test("Terminal shortcut toggles the workspace without changing the draft", async () => {
  const app = await open(ENTRY, { width: 1100, height: 760, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.type("id:composer", "keep this");
  await app.keyboard.press("Control+`");
  await app.waitFor("id:right-panel");
  expect(app.accessibility("id:right-tab-terminal")?.selected).toBe(true);
  await app.keyboard.press("Control+`");
  await app.waitFor("id:right-panel", { state: "gone" });
  expect(app.value("id:composer")).toBe("keep this");
});

test("A decision has one page-level entry and stays available when navigation closes", async () => {
  const app = await open(ENTRY, { width: 1100, height: 760, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.waitFor("id:attention-gate-open");
  expect(app.shows("id:attention-item-instr_docs")).toBe(false);
  expect(app.shows("id:conversation-decision")).toBe(false);
  await app.press("id:toggle-sidebar");
  await app.waitFor("id:attention-gate-open");
  await app.press("id:attention-gate-open");
  await app.waitFor("id:instruction-detail-title");
  expect(app.shows("id:attention-gate")).toBe(false);
});

test("Composer context selects a linked worktree for the conversation", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.waitFor("id:worktree-chip");
  await app.press("id:worktree-chip");
  await app.waitFor("id:context-worktree-review_worktree");
  await app.press("id:context-worktree-review_worktree");
  await app.waitUntil(() => app.texts("id:context-worktree").join(" ").includes("review/worktree"));
  await app.waitUntil(() => app.texts("id:context-branch").join(" ").includes("review/worktree"));
});

test("Composer context switches a clean checkout to another branch", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-stage-all");
  await app.press("id:git-stage-all");
  await app.type("id:git-commit-message", "chore: clean before context switch");
  await app.press("id:git-commit");
  await app.waitUntil(() => joined(app).includes("Working tree clean"));
  await app.press("id:workspace-close");
  await app.press("id:branch-chip");
  await app.waitFor("id:context-branch-main");
  await app.press("id:context-branch-main");
  await app.waitUntil(() => app.texts("id:context-branch").join(" ").includes("main"));
});

test("F6 cycles visible areas in both directions and skips closed panels", async () => {
  const app = await open(ENTRY, { width: 1200, height: 800, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.type("id:composer", "hold");
  await app.keyboard.press("f6");
  await app.keyboard.press("shift+f6");
  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("holdx");
  await app.press("id:toggle-right");
  await app.press("id:toggle-sidebar");
  await app.keyboard.press("f6");
  await app.keyboard.press("f6");
  await app.keyboard.press("y");
  expect(app.value("id:composer")).toBe("holdxy");
});

test("File navigation preserves forward history and pinned order", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows" });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-files");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:file-pin");
  await app.press("id:workspace-entry-src");
  await app.waitFor("id:workspace-entry-src/main.ts");
  await app.press("id:workspace-entry-src/main.ts");
  await app.waitFor("id:file-back");
  await app.press("id:file-pin");
  const main = "id:workspace-tab-src/main.ts";
  const readme = "id:workspace-tab-README.md";
  await app.waitUntil(() => app.layout(main)!.x < app.layout(readme)!.x);
  await app.press("id:file-back");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join("").includes("README.md"));
  await app.press("id:file-forward");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join("").includes("src/main.ts"));
  expect(app.accessibility("id:file-pin")?.selected).toBe(true);
});

test("Settings search finds agent resources and opens their inventory", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows" });
  await connect(app);
  await app.press("id:open-settings");
  await app.waitFor("id:settings-search");
  await app.type("id:settings-search", "MCP");
  await app.submit("id:settings-search");
  await app.waitFor("id:workbench-tab-agents");
  await app.press("id:workbench-tab-agents");
  await app.waitFor("id:agent-details-agent_claude");
  await app.press("id:agent-details-agent_claude");
  await app.waitFor("id:agent-resource-search-agent_claude");
  expect(app.shows("id:settings-tab-about")).toBe(false);
});

test("Evidence shows workspace changes without repeating the transcript", async () => {
  const app = await open(ENTRY, { width: 1280, height: 820, platform: "windows" });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:workspace-overview");
  expect(app.shows("id:workspace-file-editor")).toBe(false);
  expect(app.shows("id:overview-agent")).toBe(false);
  expect(app.shows("id:overview-attention")).toBe(false);
  await app.waitFor("id:overview-changes");
  await app.press("id:overview-changes");
  await app.waitFor("id:git-change-src/main.ts");
  await app.waitFor("id:git-diff-view");
});

test("Pull request page shows body, authorship and native checks", async () => {
  const app = await open(ENTRY, { width: 1280, height: 820, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:overview-checks");
  await app.waitUntil(() => app.texts("id:overview-checks").join(" ").includes("2/3"));
  await app.press("id:overview-checks");
  await app.waitFor("id:pull-request-page");
  expect(joined(app)).toContain("Attention workspace");
  expect(app.texts("id:pull-request-body").join(" ")).toContain("Native controls");
  expect(app.texts("id:pull-request-checks").join(" ")).toContain("2/3");
  expect(app.texts("id:pull-request-files").join(" ")).toContain("src/main.ts");
  expect(app.texts("id:pull-request-commits").join(" ")).toContain("attention workspace");
  await app.press("id:pull-request-ask");
  await app.waitFor("id:pull-request-page", { state: "gone" });
  expect(app.value("id:composer")).toContain("Review PR demo/fovea #12");
});

test("Dock splits recursively by dragging a tab to pane edges", async () => {
  const app = await open(ENTRY, { width: 1600, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-wide-toggle");
  await app.press("id:right-wide-toggle");
  await app.waitUntil(() => (app.layout("id:right-panel")?.width ?? 0) > 640);
  await app.waitFor("id:dock-drop-bottom-dock-main");
  await app.drag("id:right-tab-terminal", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  await app.waitFor("id:dock-drop-right-dock-main");
  await app.drag("id:right-tab-git", "id:dock-drop-right-dock-main");
  expect(app.shows("id:right-tab-terminal")).toBe(true);
  expect(app.shows("id:right-tab-git")).toBe(true);
  await app.press("id:right-layout-reset");
  await app.waitFor("id:workspace-dock");
  expect(app.shows("id:right-tab-files")).toBe(true);
});

test("Dock tabs move between leaves by drag", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-drop-bottom-dock-main");
  await app.drag("id:right-tab-terminal", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  const ids = findTestIds(app.layoutTree()[0], "dock-leaf-");
  const target = ids.find((id) => id !== "dock-leaf-dock-main");
  if (!target) throw new Error("missing second dock leaf");
  await app.drag("id:right-tab-git", "id:" + target);
  await app.waitFor("id:right-tab-git");
  expect(app.texts("id:" + target).join(" ")).toContain("Git");
});

test("Saved layout documents switch without hardcoded work modes", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-layout-menu");
  await app.press("id:right-layout-menu");
  await app.type("id:dock-layout-name", "Review layout");
  await app.press("id:dock-layout-save");
  await app.waitFor("id:dock-layout-save", { state: "gone" });
  await app.drag("id:right-tab-git", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  await app.press("id:right-layout-menu");
  await app.press("id:dock-layout-default");
  await app.waitFor("id:workspace-dock");
  await app.press("id:right-layout-menu");
  await app.press("text:Review layout");
  await app.waitFor("id:workspace-dock-split");
  expect(app.shows("id:right-tab-overview")).toBe(true);
});

test("Narrow workspace disables horizontal splits instead of creating tiny panes", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-drop-right-dock-main");
  await app.drag("id:right-tab-git", "id:dock-drop-right-dock-main");
  expect(app.shows("id:workspace-dock-split")).toBe(false);
  await app.drag("id:right-tab-git", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
});

test("Closing a companion panel returns to the previous context", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-overview");
  await app.press("id:right-tab-git");
  await app.press("id:right-tab-terminal");
  await app.waitFor("id:dock-close-terminal");
  await app.press("id:dock-close-terminal");
  await app.waitFor("id:right-tab-git");
  expect(app.accessibility("id:right-tab-git")?.selected).toBe(true);
});

test("Maximizing a dock panel covers the main window and restores the layout", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-max-dock-main");
  await app.press("id:dock-max-dock-main");
  await app.waitFor("id:dock-maximized-page");
  expect((app.layout("id:dock-maximized-page")?.width ?? 0) >= 1200).toBe(true);
  await app.press("id:dock-maximize-close");
  await app.waitFor("id:dock-maximized-page", { state: "gone" });
  await app.waitFor("id:workspace-dock");
});


test("Compact workspace preserves title controls and routes decisions back to the anchor", async () => {
  const app = await open(ENTRY, { width: 600, height: 760, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:attention-gate-open");
  const toggle = app.layout("id:toggle-right")!;
  expect(app.layout("id:compact-workspace-page")!.y >= toggle.y + toggle.height).toBe(true);
  await app.press("id:toggle-sidebar");
  await app.waitFor("id:compact-nav-page");
  expect(app.shows("id:compact-workspace-page")).toBe(false);
  await app.press("id:toggle-right");
  await app.waitFor("id:compact-workspace-page");
  expect(app.shows("id:compact-nav-page")).toBe(false);
  await app.press("id:attention-gate-open");
  await app.waitFor("id:instruction-detail-title");
  expect(app.shows("id:compact-workspace-page")).toBe(false);
});

test("Overview opens a specific file without repeating the sidebar decision", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:overview-file-src/main.ts");
  expect(app.shows("id:overview-attention")).toBe(false);
  await app.press("id:overview-file-src/main.ts");
  await app.waitFor("id:git-diff-path");
  expect(app.texts("id:git-diff-path").join("")).toContain("src/main.ts");
});


test("Search reveals a nested conversation inside a collapsed branch", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  if (!app.shows("id:branch-tree")) await app.press("id:toggle-sidebar");
  await app.waitFor("id:branch-toggle-line_attention");
  await app.press("id:branch-toggle-line_attention");
  await app.type("id:branch-search", "深色");
  await app.waitFor("id:branch-open-line_dark");
  expect(app.texts("id:branch-open-line_dark").join("")).toContain("Attention shell");
  await app.press("id:branch-open-line_dark");
  if (!app.shows("id:branch-tree")) await app.press("id:toggle-sidebar");
  await app.waitFor("id:branch-toggle-line_attention");
  expect(app.accessibility("id:branch-open-line_dark")?.selected).toBe(true);
});

test("Git review moves next to Changes when maximized", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.setViewport(600, 760);
  await app.press("id:toggle-right");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
  await app.press("id:git-change-src/main.ts");
  await app.waitFor("id:git-review");
  expect(app.layout("id:git-review")!.y > app.layout("id:git-changes")!.y).toBe(true);
  await app.press("id:dock-max-dock-main");
  await app.waitFor("id:dock-maximized-page");
  await app.setViewport(1280, 840);
  await app.waitFor("id:git-review");
  await app.waitUntil(() => app.layout("id:git-review")!.x > app.layout("id:git-changes")!.x);
  await app.press("id:git-filter-staged");
  await app.waitFor("id:git-change-src/main.ts", { state: "gone" });
  await app.press("id:git-filter-unstaged");
  await app.waitFor("id:git-stage-src/main.ts");
});


test("Branch history opens in the transcript without navigating away from the composer", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.waitFor("id:fork-toggle-line_dark");
  await app.press("id:fork-toggle-line_dark");
  await app.waitFor("id:branch-activity-line_dark");
  await app.type("id:composer", "Keep this draft");
  await app.press("id:branch-activity-line_dark");
  await app.waitUntil(() => joined(app).includes("暂无执行记录"));
  expect(app.value("id:composer")).toBe("Keep this draft");
  await app.press("id:branch-activity-line_dark");
  await app.waitUntil(() => !joined(app).includes("暂无执行记录"));
});
