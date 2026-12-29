import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { filterCommands, firstEnabledIndex } from "./src/ui/commands";
import type { PaletteCommand } from "./src/ui/commands";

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

async function openPalette(app: App): Promise<void> {
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-input");
}

async function runCommand(app: App, query: string): Promise<void> {
  await openPalette(app);
  await app.type("id:command-input", query);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:command-input"));
}

test("command list filtering is case-insensitive and skips disabled rows for the initial selection", () => {
  const commands: PaletteCommand[] = [
    { id: "offline", label: "New blank branch", disabled: true, run: () => {} },
    { id: "park", label: "Park a thought", hint: "P", keywords: ["stash"], run: () => {} },
    { id: "toggle", label: "Toggle sidebar", keywords: ["panel"], run: () => {} },
  ];
  expect(filterCommands(commands, "").map((item) => item.id)).toEqual(["offline", "park", "toggle"]);
  expect(filterCommands(commands, "PARK").map((item) => item.id)).toEqual(["park"]);
  expect(filterCommands(commands, "stash").map((item) => item.id)).toEqual(["park"]);
  expect(filterCommands(commands, "panel").map((item) => item.id)).toEqual(["toggle"]);
  expect(filterCommands(commands, "missing").length).toBe(0);
  expect(firstEnabledIndex(commands)).toBe(1);
  expect(firstEnabledIndex([commands[0]])).toBe(-1);
});

test("Mod+K opens the command palette, filters, navigates by keyboard, and closes", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));

  await openPalette(app);
  expect(joined(app)).toContain("New blank branch");
  expect(joined(app)).toContain("Park a thought");
  expect(joined(app)).toContain("Contemplate");
  expect(joined(app)).toContain("New directive");
  expect(joined(app)).toContain("Toggle sidebar");
  expect(joined(app)).toContain("Toggle evidence");
  expect(joined(app)).toContain("Focus composer");
  expect(app.shows("id:command-new-branch")).toBe(true);
  expect(app.value("id:command-input")).toBe("");

  await app.type("id:command-input", "directive");
  await app.waitUntil(() => app.shows("id:command-directive") && !app.shows("id:command-park"));
  expect(app.texts("id:command-directive").join("")).toContain("New directive");
  expect(app.shows("id:command-park")).toBe(false);

  await app.clear("id:command-input");
  await app.type("id:command-input", "toggle");
  await app.waitUntil(() =>
    app.shows("id:command-toggle-sidebar") && app.shows("id:command-toggle-evidence"),
  );
  expect(app.shows("id:command-park")).toBe(false);
  // Down moves from Toggle sidebar to Toggle evidence; Enter runs the active command.
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:right-panel");
  await app.waitUntil(() => !app.shows("id:command-input"));
  expect(joined(app)).toContain("上下文与证据");

  // Reopening starts with a clean query; no matches does nothing until closed.
  await openPalette(app);
  expect(app.value("id:command-input")).toBe("");
  await app.type("id:command-input", "zzzz");
  await app.waitFor("id:command-empty");
  expect(joined(app)).toContain("No matches");
  await app.keyboard.press("enter");
  expect(app.shows("id:command-input")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-input"));

  // Mod+K toggles the palette closed even while its search field has focus.
  await openPalette(app);
  await app.keyboard.press("mod+k");
  await app.waitUntil(() => !app.shows("id:command-input"));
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
  await app.waitFor("id:think-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:think-input"));

  await runCommand(app, "directive");
  await app.waitFor("id:directive-title");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:directive-title"));

  // New blank branch needs an online conversation; it opens the real draft.
  await runCommand(app, "new blank");
  await app.waitFor("id:parent-line");
  await app.waitFor("id:blank-line");
  await app.waitUntil(() => joined(app).includes("新分支草稿"));
  expect(app.value("id:composer")).toBe("");

  await runCommand(app, "toggle sidebar");
  await app.waitFor("id:sidebar-panel", { state: "gone" });
  await runCommand(app, "toggle sidebar");
  await app.waitFor("id:sidebar-panel");

  await runCommand(app, "toggle evidence");
  await app.waitFor("id:right-panel");
  await runCommand(app, "toggle evidence");
  await app.waitFor("id:right-panel", { state: "gone" });

  // Focus composer puts the caret in the real input, so P types text instead of opening Park.
  await runCommand(app, "focus composer");
  await app.keyboard.press("p");
  await app.waitUntil(() => app.value("id:composer") === "p");
  expect(app.shows("id:park-input")).toBe(false);
  expect(app.shows("id:think-input")).toBe(false);

  await runCommand(app, "keyboard");
  await app.waitFor("id:shortcuts-overlay");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:shortcuts-overlay"));
});

test("offline palette keeps New blank branch disabled and still opens real dialogs", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  await openPalette(app);
  expect(app.enabled("id:command-new-branch")).toBe(false);
  expect(joined(app)).toContain("offline");
  await app.type("id:command-input", "new blank");
  await app.waitUntil(() => app.shows("id:command-new-branch") && !app.shows("id:command-park"));
  await app.keyboard.press("enter");
  expect(app.shows("id:command-input")).toBe(true);
  expect(app.shows("id:parent-line")).toBe(false);

  await app.clear("id:command-input");
  await app.type("id:command-input", "park");
  await app.keyboard.press("enter");
  await app.waitFor("id:park-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:park-input"));
});

test("shortcuts overlay opens from ? or Ctrl+/ outside inputs and lists only real shortcuts", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");

  await app.keyboard.press("shift+/");
  await app.waitFor("id:shortcuts-overlay");
  const text = joined(app);
  expect(text).toContain("Keyboard shortcuts");
  expect(text).toContain("Open command palette");
  expect(text).toContain("Park a thought");
  expect(text).toContain("Contemplate");
  expect(text).toContain("Ctrl+K");
  expect(text).toContain("Ctrl+/");
  expect(text).not.toContain("Snooze");
  expect(text).toContain("Toggle spotlight");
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
  await app.waitFor("id:command-input");
  expect(app.value("id:composer")).toBe("why??");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-input"));
  expect(app.value("id:composer")).toBe("why??");
});
