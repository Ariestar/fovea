import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";
const OFFLINE = "./src/testing/offline-entry.tsx";

function joined(app: App): string {
  return app.texts().join("\n");
}

async function connect(app: App): Promise<void> {
  await app.waitFor("id:home-chip");
  await app.waitUntil(() => joined(app).includes("Studio"));
}

async function openPalette(app: App): Promise<void> {
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.waitUntil(() => joined(app).includes("新建空白分支"));
}

async function typeQuery(app: App, query: string): Promise<void> {
  for (const char of query) await app.keyboard.press(char);
}

async function runCommand(app: App, query: string): Promise<void> {
  await openPalette(app);
  await typeQuery(app, query);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:command-palette"));
}

test("palette accepts input before its entrance ends from either search button", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", clock: {} });
  await connect(app);
  const clock = app.clock;
  if (!clock) throw new Error("expected a manual clock");
  clock.pause();
  await clock.runFor(300);
  for (const id of ["sidebar-search", "top-search"]) {
    if (id === "top-search") {
      await app.press("id:toggle-sidebar");
      await clock.runFor(300);
    }
    await app.press(`id:${id}`);
    await typeQuery(app, "park");
    await clock.runFor(32);
    expect(app.value("命令面板")).toBe("park");
    expect(app.shows("id:command-park")).toBe(true);
    expect(app.shows("id:command-directive")).toBe(false);
    await app.keyboard.press("escape"); // Clear the query first.
    expect(app.value("命令面板")).toBe("");
    await app.keyboard.press("escape");
    await clock.runFor(300);
    expect(app.shows("id:command-palette")).toBe(false);
  }
});

test("Mod+K opens the native command palette, filters, navigates by keyboard, and closes", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));

  await openPalette(app);
  expect(joined(app)).toContain("新建空白分支");
  expect(joined(app)).toContain("暂存想法");
  expect(joined(app)).toContain("沉思");
  expect(joined(app)).toContain("新建指令");
  expect(joined(app)).toContain("切换侧栏");
  expect(joined(app)).toContain("切换工作区");
  expect(joined(app)).toContain("聚焦输入框");
  expect(app.shows("id:command-new-branch")).toBe(true);

  await typeQuery(app, "directive");
  await app.waitUntil(() => app.shows("id:command-directive") && !app.shows("id:command-park"));
  expect(app.texts("id:command-directive").join("")).toContain("新建指令");
  expect(app.shows("id:command-park")).toBe(false);

  // First Escape clears the query; the second closes the palette.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.shows("id:command-park"));
  await typeQuery(app, "toggle");
  await app.waitUntil(() =>
    app.shows("id:command-toggle-sidebar") && app.shows("id:command-toggle-workspace"),
  );
  expect(app.shows("id:command-park")).toBe(false);
  // Down moves from Toggle sidebar to Toggle workspace; Enter runs the active command.
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:right-panel");
  await app.waitUntil(() => !app.shows("id:command-palette"));
  expect(joined(app)).toContain("工作区");

  // Reopening starts with a clean query; no matches does nothing until closed.
  await openPalette(app);
  await typeQuery(app, "zzzz");
  await app.waitFor("id:command-empty");
  expect(joined(app)).toContain("没有匹配的命令");
  await app.keyboard.press("enter");
  expect(app.shows("id:command-palette")).toBe(true);
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-palette"));

  // Mod+K toggles the palette closed even while its search field has focus.
  await openPalette(app);
  await app.keyboard.press("mod+k");
  await app.waitUntil(() => !app.shows("id:command-palette"));
});

test("palette commands execute real Shell actions", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.waitUntil(() => joined(app).includes("PR 合并后更新发布文档"));

  await runCommand(app, "park");
  await app.waitFor("id:park-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:park-input"));

  await runCommand(app, "contemplate");
  await app.waitFor("id:blank-line");
  await app.waitFor("id:composer");

  await runCommand(app, "directive");
  await app.waitFor("id:directive-title");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:directive-title"));

  // New blank branch needs an online conversation; it opens the real draft.
  await runCommand(app, "blank");
  await app.waitFor("id:parent-line");
  await app.waitFor("id:blank-line");
  await app.waitUntil(() => joined(app).includes("新分支草稿"));
  expect(app.value("id:composer")).toBe("");

  await runCommand(app, "sidebar");
  await app.waitFor("id:sidebar-panel", { state: "gone" });
  await runCommand(app, "sidebar");
  await app.waitFor("id:sidebar-panel");

  await runCommand(app, "panel");
  await app.waitFor("id:right-panel");
  await runCommand(app, "panel");
  await app.waitFor("id:right-panel", { state: "gone" });

  // Focus composer puts the caret in the real input, so P types text instead of opening Park.
  await runCommand(app, "composer");
  await app.keyboard.press("p");
  await app.waitUntil(() => app.value("id:composer") === "p");
  expect(app.shows("id:park-input")).toBe(false);
  expect(app.shows("id:think-input")).toBe(false);

  await runCommand(app, "keyboard");
  await app.waitFor("id:shortcuts-overlay");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:shortcuts-overlay"));
});

test("palette quick-opens indexed workspace files in the Files panel", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await openPalette(app);
  await typeQuery(app, "README");
  await app.waitFor("id:command-file-README.md");
  await app.press("id:command-file-README.md");
  await app.waitFor("id:right-panel");
  await app.waitFor("id:workspace-file-path");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join(" ").includes("README.md"));
});

test("offline palette keeps New blank branch disabled and still opens real dialogs", async () => {
  const app = await open(OFFLINE, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  await openPalette(app);
  expect(joined(app)).toContain("离线");
  await typeQuery(app, "blank");
  await app.waitUntil(() => app.shows("id:command-new-branch") && !app.shows("id:command-park"));
  await app.keyboard.press("enter");
  expect(app.shows("id:command-palette")).toBe(true);
  expect(app.shows("id:parent-line")).toBe(false);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.shows("id:command-park"));
  await typeQuery(app, "park");
  await app.keyboard.press("enter");
  await app.waitFor("id:park-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:park-input"));
});

test("shortcuts overlay opens from ? or Ctrl+/ outside inputs and lists only real shortcuts", async () => {
  const app = await open(OFFLINE, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");

  await app.keyboard.press("shift+/");
  await app.waitFor("id:shortcuts-overlay");
  const text = joined(app);
  expect(text).toContain("快捷键");
  expect(text).toContain("打开命令面板");
  expect(text).toContain("暂存想法");
  expect(text).toContain("沉思");
  expect(text).toContain("Ctrl+K");
  expect(text).toContain("Ctrl+/");
  expect(text).not.toContain("Snooze");
  expect(text).toContain("切换专注模式");
  expect(text).not.toContain("Tier 2");
  expect(text).not.toContain("Choose an answer");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:shortcuts-overlay"));

  await app.keyboard.press("ctrl+/");
  await app.waitFor("id:shortcuts-overlay");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:shortcuts-overlay"));

  // While editing, ? and Ctrl+/ stay ordinary input and never open the overlay.
  await app.type("id:composer", "why?");
  await app.waitUntil(() => app.value("id:composer") === "why?");
  expect(app.shows("id:shortcuts-overlay")).toBe(false);
  await app.keyboard.press("ctrl+/");
  await app.wait(40);
  expect(app.shows("id:shortcuts-overlay")).toBe(false);
  expect(app.value("id:composer")).toBe("why?");
  await app.keyboard.press("shift+/");
  await app.waitUntil(() => app.value("id:composer") === "why??");
  expect(app.shows("id:shortcuts-overlay")).toBe(false);

  // Mod+K still opens the palette from an editing input and keeps the draft.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-palette"));
  expect(app.value("id:composer")).toBe("why??");
});

test("palette jumps to another branch by title or id", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await openPalette(app);
  await typeQuery(app, "dark");
  await app.waitFor("id:command-branch-line_dark");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:command-palette"));
  await app.waitUntil(() => !joined(app).includes("先说结果：三条分支已经合并"));
});

test("Mod+P finds files by path without mixing in commands or consuming the draft", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.type("id:composer", "draft");
  await app.keyboard.press("mod+p");
  await app.waitFor("id:command-file-README.md");
  expect(app.shows("id:command-new-branch")).toBe(false);
  await typeQuery(app, "main");
  await app.waitFor("id:command-file-src/main.ts");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.texts("id:workspace-file-path").join("").includes("src/main.ts"));
  expect(app.value("id:composer")).toBe("draft");
});
