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

test("offline keeps the idea in local stash, without a fake reply", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");
  expect(app.shows("id:blank-line")).toBe(true);
  expect(app.shows("id:agent-chip")).toBe(false);

  await app.type("id:composer", "离线记下这个想法");
  await app.press("id:send");
  await app.waitUntil(() => joined(app).includes("已存入本机暂存"));
  expect(app.value("id:composer")).toBe("");

  await app.press("id:top-stash");
  await app.waitUntil(() => joined(app).includes("离线记下这个想法"));
  expect(joined(app)).toContain("暂存只在本机");
});

test("connects on a phone, streams a reply, and cancels quietly", async () => {
  const app = await open(ENTRY);
  await connect(app);
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));

  expect(app.texts("id:agent-chip").join("")).toContain("仅记录");
  await app.press("id:agent-chip");
  await app.press("text:Reviewer");
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("Reviewer"));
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

test("only-record mode stores the message and runs nothing", async () => {
  const app = await open(ENTRY);
  await connect(app);
  await app.waitUntil(() => joined(app).includes("把注意力放在结果上"));

  await app.press("id:agent-chip");
  await app.waitUntil(() => joined(app).includes("仅记录，不执行"));
  await app.press("text:仅记录，不执行");
  await app.waitUntil(() => !app.shows("text:仅记录，不执行"));

  await app.type("id:composer", "只记下这句话，不要执行");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("只记下这句话，不要执行"));
  expect(app.shows("id:cancel-run")).toBe(false);
});

test("forks from a message and keeps its context as evidence", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));

  await app.press("id:branch-msg_a1");
  await app.waitFor("id:branch-title");
  await app.press("id:branch-create");
  await app.waitUntil(() => !app.shows("id:branch-create"));
  await app.waitUntil(() => joined(app).includes("承自"));

  await app.press("id:toggle-right");
  await app.waitUntil(() => joined(app).includes("来源上下文"));
  await app.waitUntil(() => joined(app).includes("只作参考"));
  expect(joined(app)).toContain("把注意力放在结果上");
});

test("creates a blank branch and starts it without a repository", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);

  await app.press("id:new-branch-top");
  await app.waitFor("id:branch-title");
  await app.clear("id:branch-title");
  await app.type("id:branch-title", "空白的开始");
  await app.press("id:branch-create");
  await app.waitUntil(() => !app.shows("id:branch-create"));
  await app.waitUntil(() => joined(app).includes("空白的开始"));
  await app.waitFor("id:blank-line");
  expect(app.value("id:composer")).toBe("");

  expect(app.texts("id:agent-chip").join("")).toContain("仅记录");
  await app.press("id:agent-chip");
  await app.press("text:Reviewer");
  await app.waitUntil(() => app.texts("id:agent-chip").join("").includes("Reviewer"));
  await app.type("id:composer", "第一句话");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
});

test("a quick fork starts empty, keeps both drafts and takes its title from the first message", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:quick-fork");
  await app.type("id:composer", "保留父分支草稿");
  await app.press("id:quick-fork");
  await app.waitFor("id:parent-line");
  expect(app.value("id:composer")).toBe("");
  await app.type("id:composer", "跨设备交接");
  await app.press("id:parent-line");
  await app.waitUntil(() => app.value("id:composer") === "保留父分支草稿");
  await app.press("id:quick-fork");
  await app.waitUntil(() => app.value("id:composer") === "跨设备交接");
  await app.submit("id:composer");
  await app.waitUntil(() => app.shows("id:quick-fork") && joined(app).includes("跨设备交接"));
  expect(app.shows("id:cancel-run")).toBe(false);
});

test("switches Home and its branches", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);

  await app.press("id:home-chip");
  await app.waitUntil(() => joined(app).includes("第二空间"));
  await app.press("text:第二空间");
  await app.waitUntil(() => joined(app).includes("第二空间的分支"));
  await app.waitUntil(() => joined(app).includes("换一个 Home"));
});
