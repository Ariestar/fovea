import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
const ENTRY = "./src/testing/app-entry.tsx";
const OFFLINE = "./src/testing/offline-entry.tsx";
const URL = "ws://127.0.0.1:47831/ws";
const TOKEN = "0123456789abcdef0123456789abcdef";
function joined(app: App): string {
  return app.texts().join("\n");
}
async function connect(app: App): Promise<void> {
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
}

async function connectWithDialog(app: App): Promise<void> {
  await app.press("id:connection");
  await app.waitFor("id:connect-url");
  await app.type("id:connect-url", URL);
  await app.type("id:connect-token", TOKEN);
  await app.press("id:connect-submit");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
}
test("offline parks the idea locally, without a fake reply or a Park panel error", async () => {
  const app = await open(OFFLINE, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  expect(app.shows("id:blank-line")).toBe(true);
  expect(app.shows("id:agent-chip")).toBe(false);
  expect(app.texts("id:permission-label").join("")).toContain("离线");
  expect(joined(app)).not.toContain("仅记录");
  expect(app.shows("id:composer-notice")).toBe(false);
  expect(app.shows("id:model-chip")).toBe(false);
  expect(app.shows("id:project-chip")).toBe(false);
  expect(app.shows("id:branch-chip")).toBe(false);
  expect(app.shows("id:worktree-chip")).toBe(false);
  await app.type("id:composer", "离线记下这个想法");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("已暂存到本机"));
  expect(app.value("id:composer")).toBe("");
  // A non-empty draft is parked by the Park button as well.
  await app.type("id:composer", "用 Park 按钮记下");
  await app.press("id:composer-stash");
  await app.waitUntil(() => app.value("id:composer") === "");
  // An empty composer's Park button opens the Park panel supplied by Shell.
  await app.press("id:composer-stash");
  await app.waitFor("id:park-input");
  await app.waitUntil(() => joined(app).includes("离线记下这个想法"));
  await app.waitUntil(() => joined(app).includes("用 Park 按钮记下"));
  expect(app.shows("id:agent-chip")).toBe(false);
  expect(app.shows("id:cancel-run")).toBe(false);
  expect(app.shows("id:park-input")).toBe(true);
});
test("connects on a phone, picks an Agent scope, streams a reply, and cancels quietly", async () => {
  const app = await open(ENTRY);
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  expect(app.texts("id:agent-chip").join("")).toContain("Claude Code");
  expect(app.texts("id:permission-label").join("")).toContain("权限未声明");
  expect(joined(app)).not.toContain("仅记录");
  await app.press("id:agent-chip");
  await app.waitUntil(() => joined(app).includes("选择 Agent"));
  expect(joined(app)).not.toContain("仅记录");
  await app.press("text:Reviewer");
  await app.waitFor("id:model-option-review-1");
  expect(app.texts("id:agent-chip").join("")).toContain("Claude Code");
  await app.press("id:model-option-review-1");
  await app.waitFor("id:model-picker", {state:"gone"});
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("Reviewer"));
  expect(app.texts("id:permission-label").join("")).toContain("权限未声明");
  await app.type("id:composer", "你好，先给结论");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  expect(app.value("id:composer")).toBe("");
  await app.type("id:composer", "慢慢展开这个想法");
  await app.submit("id:composer");
  await app.waitUntil(() => app.shows("id:cancel-run"));
  await app.press("id:cancel-run");
  await app.waitUntil(() => joined(app).includes("已取消。"));
  expect(app.shows("id:cancel-run")).toBe(false);
});
test("without an Agent, Send keeps the draft and does not execute or fake a reply", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.press("id:open-think");
  await app.waitFor("id:blank-line");
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("Claude Code"));
  await app.press("id:open-settings");
  await app.waitFor("id:open-workbench");
  await app.press("id:open-workbench");
  await app.press("id:workbench-tab-agents");
  await app.waitUntil(() => joined(app).includes("Claude Code"));
  await app.press("删除 Agent Reviewer");
  await app.press("删除 Agent Claude Code");
  await app.waitUntil(() => joined(app).includes("暂无 Agent"));
  await app.press("id:settings-close");
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("未配置 Agent"));
  expect(app.texts("id:permission-label").join("")).toContain("未配置 Agent");
  await app.type("id:composer", "没有 Agent 时不应执行");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("请选择 Agent，或先暂存"));
  expect(app.value("id:composer")).toBe("没有 Agent 时不应执行");
  expect(app.shows("id:cancel-run")).toBe(false);
  expect(app.shows("id:blank-line")).toBe(true);
});
test("forks from a message through the right-click menu and keeps its selected context", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  expect(app.shows("id:branch-msg_a1")).toBe(false);
  expect(joined(app)).not.toContain("分叉");
  await app.rightClick("id:message-msg_a1");
  await app.waitUntil(() =>
    (app.menu() ?? []).some((item) => item.label === "从此消息分出子 Agent"),
  );
  const labels = (app.menu() ?? []).map((item) => item.label);
  expect(labels).toContain("从此消息分出子 Agent");
  expect(labels).not.toContain("新建空白子分支");
  expect(labels).toContain("暂存想法");
  await app.chooseMenuItem("从此消息分出子 Agent");
  await app.waitFor("id:blank-line");
  await app.waitUntil(() => joined(app).includes("分叉草稿"));
  await app.waitUntil(() => joined(app).includes("上下文 1 条"));
  expect(app.shows("id:parent-line")).toBe(true);
  expect(app.shows("id:branch-msg_a1")).toBe(false);
  await app.type("id:composer", "从这条消息继续");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.waitUntil(() => joined(app).includes("承自"));
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");
  await app.waitFor("id:right-tab-files");
  expect(joined(app)).toContain("工作区");
});
test("message context menu closes and opens Park", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.rightClick("id:message-msg_a2");
  await app.waitUntil(() => (app.menu() ?? []).length > 0);
  await app.closeMenu();
  await app.waitUntil(() => app.menu() === null);
  await app.rightClick("id:message-msg_a1");
  await app.waitUntil(() => (app.menu() ?? []).length > 0);
  await app.chooseMenuItem("暂存想法");
  await app.waitFor("id:park-input");
});
test("creates a blank branch from the topbar and starts it without a repository", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.press("id:open-think");
  await app.waitFor("id:blank-line");
  await app.press("id:rename-branch-title");
  await app.waitFor("id:rename-branch-input");
  await app.clear("id:rename-branch-input");
  await app.type("id:rename-branch-input", "空白的开始");
  await app.submit("id:rename-branch-input");
  await app.waitUntil(() => joined(app).includes("空白的开始"));
  await app.waitFor("id:blank-line");
  expect(app.value("id:composer")).toBe("");
  expect(app.texts("id:agent-chip").join("")).toContain("Claude Code");
  await app.press("id:agent-chip");
  await app.press("text:Reviewer");
  await app.waitFor("id:model-option-review-1");
  expect(app.texts("id:agent-chip").join("")).toContain("Claude Code");
  await app.press("id:model-option-review-1");
  await app.waitFor("id:model-picker", {state:"gone"});
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("Reviewer"));
  await app.type("id:composer", "第一句话");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
});
test("a message fork starts empty, keeps both drafts and takes its title from the first message", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:message-msg_a1");
  await app.type("id:composer", "保留父分支草稿");
  await app.rightClick("id:message-msg_a1");
  await app.waitUntil(() => (app.menu() ?? []).length > 0);
  await app.chooseMenuItem("从此消息分出子 Agent");
  await app.waitFor("id:parent-line");
  expect(app.value("id:composer")).toBe("");
  await app.type("id:composer", "跨设备交接");
  await app.press("id:parent-line");
  await app.waitUntil(() => app.value("id:composer") === "保留父分支草稿");
  await app.rightClick("id:message-msg_a1");
  await app.waitUntil(() => (app.menu() ?? []).length > 0);
  await app.chooseMenuItem("从此消息分出子 Agent");
  await app.waitUntil(() => app.value("id:composer") === "跨设备交接");
  await app.submit("id:composer");
  await app.waitUntil(() => !app.shows("id:blank-line") && joined(app).includes("跨设备交接"));
  expect(app.shows("id:cancel-run")).toBe(false);
});
test("permission requests, plan and collapsed tool details use the new ACP events", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "请看权限");
  await app.submit("id:composer");
  await app.waitFor("id:permission-requests");
  await app.waitUntil(() => joined(app).includes("允许运行本地验证命令？"));
  expect(joined(app)).toContain("确认执行权限");
  expect(joined(app)).not.toContain("执行计划");
  expect(joined(app)).not.toContain("12 passed");
  await app.press("id:permission-requests >> text:允许一次");
  await app.waitUntil(() => joined(app).includes("处理中… 允许一次"));
  await app.waitFor("id:tool-call_test");
  expect(joined(app)).toContain("运行测试");
  expect(joined(app)).not.toContain("12 passed");
  await app.press("id:tool-call_test");
  await app.waitUntil(() => joined(app).includes("12 passed"));
  await app.waitUntil(() => joined(app).includes("权限已确认，最小验证通过。"));
  await app.waitUntil(() => !app.shows("id:permission-requests"));
  await app.waitUntil(() => !app.shows("id:tool-call_test"));
});
test("Agent-advertised slash commands appear while typing and fill the composer", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "列出命令");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.type("id:composer", "/");
  await app.waitFor("id:slash-commands");
  await app.waitFor("id:slash-command-compact");
  await app.waitUntil(() => joined(app).includes("压缩当前会话上下文"));
  await app.type("id:composer", "co");
  await app.waitUntil(() => !app.shows("id:slash-command-review"));
  await app.press("id:slash-command-compact");
  await app.waitUntil(() => app.value("id:composer") === "/compact ");
  await app.waitFor("id:slash-commands", { state: "gone" });
});

test("follow-up messages queue while a reply is active and send after it finishes", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "请看权限");
  await app.submit("id:composer");
  await app.waitFor("id:permission-requests");
  await app.type("id:composer", "接着处理下一步");
  await app.waitFor("id:queue-run");
  await app.press("id:queue-run");
  await app.waitFor("id:queued-prompts");
  expect(joined(app)).toContain("接着处理下一步");
  expect(app.value("id:composer")).toBe("");
  await app.press("id:permission-requests >> text:允许一次");
  await app.waitFor("id:tool-call_test");
  await app.waitUntil(() => !app.shows("id:queued-prompts"));
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.waitFor("id:send");
  expect(app.value("id:composer")).toBe("");
});

test("cancelling while a permission request is pending clears it quietly", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "权限后取消");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("允许运行本地验证命令？"));
  await app.press("id:cancel-run");
  await app.waitUntil(() => joined(app).includes("已取消。"));
  expect(app.shows("id:permission-requests")).toBe(false);
  expect(app.shows("id:cancel-run")).toBe(false);
});
test("denying and cancelling permission requests answer the agent quietly", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "权限拒绝");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("允许运行本地验证命令？"));
  await app.press("id:permission-requests >> text:拒绝");
  await app.waitUntil(() => joined(app).includes("已拒绝权限请求。"));
  expect(app.shows("id:permission-requests")).toBe(false);
  await app.type("id:composer", "权限取消");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("允许运行本地验证命令？"));
  await app.press("label:取消这次权限请求");
  await app.waitUntil(() => joined(app).includes("已取消权限请求。"));
  expect(app.shows("id:permission-requests")).toBe(false);
});
test("message context menu is reachable with the keyboard", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  let opened = false;
  for (let step = 0; step < 40; step += 1) {
    await app.keyboard.press("tab");
    await app.keyboard.press("shift+f10");
    if (app.menu()) {
      const labels = (app.menu() ?? []).map((item) => item.label);
      expect(labels).toContain("从此消息分出子 Agent");
      opened = true;
      await app.closeMenu();
      break;
    }
  }
  expect(opened).toBe(true);
  expect(app.menu()).toBe(null);
});
test("does not expose runtime storage as navigation", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  expect(app.shows("id:home-chip")).toBe(false);
});
test("attention queue shows needsHuman first, folds settled, and cancels a directive", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("PR 合并后更新发布文档"));
  expect(app.shows("id:attention-queue")).toBe(true);
  const text = joined(app);
  expect(text).toContain("需要决定");
  expect(text).toContain("doc.update");
  expect(text).not.toContain("需要宿主授予 doc.update 后才能执行");
  // Machine-only waits and running work never become attention.
  expect(text).not.toContain("等三份分支结论齐全");
  expect(text).not.toContain("等待 · pr-88");
  expect(text).toContain("等待审阅");
  expect(text).toContain("归档注意力原型决策");
  await app.press("id:attention-later-result:instr_archive");
  await app.waitUntil(() => !joined(app).includes("归档注意力原型决策"));
  // Details show real criteria, conditions and the attempt budget.
  await app.press("id:attention-item-instr_docs");
  await app.waitFor("id:instruction-detail-title");
  await app.waitUntil(() => joined(app).includes("docs build passes"));
  expect(joined(app)).toContain("All links resolve");
  expect(joined(app)).toContain("pr-42");
  expect(joined(app)).toContain("已用 0 / 3 · 剩余 3");
  expect(joined(app)).toContain("doc.update");
  // Cancelling calls instructions.cancel and moves the real item to settled.
  await app.press("id:instruction-cancel");
  await app.waitUntil(() => !app.shows("id:instruction-detail-title"));
  expect(app.shows("id:attention-needs")).toBe(false);
  expect(joined(app)).not.toContain("PR 合并后更新发布文档");
});
test("created conditional directives wait quietly outside attention", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("PR 合并后更新发布文档"));
  await app.press("id:new-directive");
  await app.waitFor("id:directive-title");
  await app.type("id:directive-title", "清理发布检查清单");
  await app.type("id:directive-condition", "pr-99");
  await app.type("id:directive-criteria", "checklist reviewed");
  await app.type("id:directive-capability", "publish");
  await app.type("id:directive-attempts", "2");
  await app.press("id:directive-submit");
  await app.waitUntil(() => !app.shows("id:directive-title"));
  expect(joined(app)).not.toContain("清理发布检查清单");
  expect(joined(app)).not.toContain("等三份分支结论齐全");
});
test("merges a child branch into its parent with real assistant summary and readback", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.press("id:branch-open-line_dark");
  await app.waitFor("id:merge-into-parent");
  // No assistant message yet: the summary starts empty, never fabricated.
  await app.press("id:merge-into-parent");
  await app.waitFor("id:merge-summary");
  expect(app.value("id:merge-summary")).toBe("");
  await app.press("id:merge-close");
  await app.waitUntil(() => !app.shows("id:merge-summary"));
  // A real reply in the child branch becomes the prefilled summary.
  await app.type("id:composer", "子分支的结论");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.waitUntil(() => !app.shows("id:cancel-run"));
  await app.waitUntil(() => app.shows("id:merge-into-parent"));
  await app.press("id:merge-into-parent");
  await app.waitFor("id:merge-summary");
  await app.waitUntil(() =>
    (app.value("id:merge-summary") ?? "").includes("收到。先做最小的一步，证据留在右侧。"),
  );
  await app.press("id:merge-confirm");
  await app.waitUntil(() => !app.shows("id:merge-summary"));
  // The parent ends with a merge record, not a fake agent message.
  await app.press("id:parent-line");
  await app.waitUntil(() => joined(app).includes("Merge"));
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步，证据留在右侧。"));
  expect(joined(app)).toContain("来自");
  expect(joined(app)).toContain("深色模式的想法");
  // Leaving and returning reads the persisted merge back from conversations.merges.
  await app.press("id:branch-open-line_dark");
  await app.waitFor("id:merge-into-parent");
  await app.press("id:parent-line");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步，证据留在右侧。"));
  expect(joined(app)).toContain("Merge");
});
test("global shortcuts open Park, Contemplate and the command palette without stealing typing", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.keyboard.press("p");
  await app.waitFor("id:park-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:park-input"));
  await app.keyboard.press("t");
  await app.waitFor("id:blank-line");
  await app.waitFor("id:composer");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  expect(app.shows("id:directive-title")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:command-palette"));
  // While editing the composer, P and T are plain text and open nothing.
  await app.type("id:composer", "pt");
  await app.keyboard.press("p");
  await app.keyboard.press("t");
  await app.waitUntil(() => app.value("id:composer") === "ptpt");
  expect(app.shows("id:park-input")).toBe(false);
  expect(app.shows("id:think-input")).toBe(false);
});

test("a return note is stored for the branch and shown above the transcript", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", clock: {}, colorScheme: "light" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.waitFor("id:open-return-note");
  await app.press("id:open-return-note");
  await app.waitFor("id:return-note-input");
  await app.type("id:return-note-input", "先确认权限边界，再看发布清单");
  await app.type("id:return-note-return-at", "25:00");
  await app.press("id:return-note-save");
  await app.waitFor("id:return-note-error");
  for (const minutes of [15, 60, 30]) {
    await app.press(`id:return-after-${minutes}`);
    await app.waitFor("id:return-note-error", { state: "gone" });
    expect(app.texts("id:return-time-preview").join("")).toContain("暂停排队任务");
  }
  const returnClock = app.value("id:return-note-return-at");
  await app.press("id:return-note-save");
  await app.waitFor("id:return-note");
  await app.waitUntil(() => joined(app).includes("先确认权限边界，再看发布清单"));
  expect(joined(app)).toContain("回来先看");
  await app.waitFor("id:attention-horizon-label");
  expect(app.texts("id:attention-intent").join("")).toContain("再看发布清单");
  expect(app.texts("id:attention-horizon-label").join("")).toContain(`离开至 ${returnClock}`);
  await app.waitFor("id:return-note-input", { state: "gone" });
  await app.clock!.fastForward(31 * 60_000);
  await app.waitFor("id:attention-reentry");
  expect(app.texts("id:attention-reentry").join("")).toContain("暂无新结果");
  await app.press("id:return-note-edit");
  await app.waitFor("id:return-note-input");
  expect(app.value("id:return-note-input")).toBe("先确认权限边界，再看发布清单");
  expect(app.value("id:return-note-return-at")).toBe(returnClock);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:return-note-input"));
  await app.press("id:return-note-clear");
  await app.waitFor("id:return-note", { state: "gone" });
  await app.waitFor("id:attention-intent", { state: "gone" });
  expect(app.shows("id:attention-horizon-label")).toBe(true);
  await app.press("id:attention-horizon-clear");
  await app.waitFor("id:attention-horizon-label", { state: "gone" });
});

test("compact topbar opens the return note and horizon dialog", async () => {
  const app = await open(ENTRY, { width: 880, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:top-return-note");
  await app.press("id:top-return-note");
  await app.waitFor("id:return-note-input");
  await app.waitFor("id:return-note-return-at");
});

test("streamed agent thoughts stay collapsed until the user expands them", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.type("id:composer", "慢慢思考");
  await app.submit("id:composer");
  await app.waitFor("id:run-thoughts");
  expect(joined(app)).not.toContain("先检查权限边界，再决定最小验证步骤。");
  await app.press("id:toggle-thoughts");
  await app.waitUntil(() => joined(app).includes("先检查权限边界，再决定最小验证步骤。"));
  expect(joined(app)).toContain("思考 ·");
});

test("the transcript context menu copies a message to the clipboard", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.keyboard.press("shift+f10");
  await app.waitUntil(() => (app.menu() ?? []).some((item) => item.label === "复制消息"));
  await app.chooseMenuItem("复制消息");
  await app.waitUntil(() =>
    app.clipboard() === "先说结果：三条分支已经合并，证据留在右侧。下一步只等你决定是否采用。",
  );
});

test("command palette resets the current Agent session after confirmation", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  for (const char of "reset") await app.keyboard.press(char);
  await app.waitFor("id:command-reset-session");
  await app.keyboard.press("enter");
  await app.waitFor("id:reset-session-confirm");
  await app.press("id:reset-session-confirm");
  await app.waitUntil(() => joined(app).includes("已重置 Agent 会话"));
  await app.waitUntil(() => !app.shows("id:reset-session-confirm"));
});

test("command palette copies the current branch transcript as Markdown", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  for (const char of "transcript") await app.keyboard.press(char);
  await app.waitFor("id:command-copy-transcript");
  await app.keyboard.press("enter");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("# Attention shell"));
  expect(app.clipboard()).toContain("## 你");
  expect(app.clipboard()).toContain("## Agent");
  expect(app.clipboard()).toContain("先说结果：三条分支已经合并");
});

test("launches connected through the local daemon without the connection form", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  expect(app.shows("id:connection")).toBe(false);
  expect(app.shows("id:connect-url")).toBe(false);
});

test("real Run outcomes group by conversation, reveal their source, and mark the version read", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:attention-item-result:runs:line_attention");
  const attention = app.texts("id:attention-queue").join(" ");
  expect(attention).toContain("Claude Code");
  expect(attention).toContain("先说结果：三条分支已经合并");

  await app.press("id:branch-open-line_dark");
  await app.waitFor("id:message-msg_a2", { state: "gone" });
  await app.press("id:attention-item-result:runs:line_attention");
  await app.waitFor("id:message-msg_a2");
  await app.waitFor("id:attention-item-result:runs:line_attention", { state: "gone" });
  expect(joined(app)).toContain("先说结果：三条分支已经合并，证据留在右侧。");
});

test("deferred attention restores, and sidebar permission approval shows the real scope first", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("归档注意力原型决策"));
  await app.press("id:attention-later-result:instr_archive");
  await app.waitUntil(() => !joined(app).includes("归档注意力原型决策"));
  await app.waitFor("id:attention-deferred");
  await app.press("id:attention-deferred");
  await app.waitFor("id:attention-item-instr_archive");

  await app.type("id:composer", "权限拒绝");
  await app.submit("id:composer");
  await app.waitUntil(() =>
    app.texts("id:attention-queue").join(" ").includes("操作范围"),
  );
  const scope = app.texts("id:attention-queue").join(" ");
  expect(scope).toContain("cargo test --workspace");
  expect(scope).toContain("src/main.ts:1");
  await app.press("id:attention-queue >> text:拒绝");
  await app.waitUntil(() => joined(app).includes("已拒绝权限请求。"));
  await app.waitUntil(() => !app.shows("id:permission-requests"));
});

test("Sidebar switches project, recent, and thought-tree views around one search entry", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:branch-tree");
  await app.waitFor("id:branch-search");

  await app.press("id:sidebar-view-projects");
  await app.waitFor("id:branch-projects");
  expect(app.shows("id:branch-open-line_attention")).toBe(true);
  await app.type("id:branch-search", "深色");
  await app.waitUntil(() =>
    app.shows("id:branch-open-line_dark") && !app.shows("id:branch-open-line_attention"),
  );
  await app.press("id:branch-search-clear");
  await app.waitFor("id:branch-open-line_attention");

  await app.press("id:sidebar-view-recent");
  await app.waitFor("id:branch-recent");
  expect(app.shows("id:branch-open-line_attention")).toBe(true);

  await app.press("id:sidebar-view-tree");
  await app.waitFor("id:branch-tree");
  await app.waitFor("id:branch-toggle-line_attention");
});

test("manual connection hides the topbar indicator once online", async () => {
  const app = await open(OFFLINE, { width: 1200, height: 840, platform: "windows" });
  expect(app.shows("id:connection")).toBe(true);
  await connectWithDialog(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  expect(app.shows("id:connection")).toBe(false);
});
