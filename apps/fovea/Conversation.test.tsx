import { expect, open, test } from "nsh/test";
import type { App, LayoutTreeNode } from "nsh/test";
import { branchTransition, motionTokens } from "./src/ui/motion";

const ENTRY = "./src/testing/app-entry.tsx";
const LONG =
  "当侧栏开合改变正文宽度时，正在读的这一段应当停在原来的视口位置，而不是被重新换行推走。".repeat(4);

function joined(app: App): string {
  return app.texts().join("\n");
}

function findIds(node: LayoutTreeNode, prefix: string, ids: string[] = []): string[] {
  if (node.testID?.startsWith(prefix)) ids.push(node.testID);
  for (const child of node.children) findIds(child, prefix, ids);
  return ids;
}

function messageIds(app: App): string[] {
  const ids: string[] = [];
  for (const root of app.layoutTree()) findIds(root, "message-", ids);
  return ids;
}

async function connect(app: App): Promise<void> {
  await app.waitFor("id:composer");
  await app.waitUntil(() => joined(app).includes("先说结果：三条分支已经合并"));
}

test("branch feedback reuses the shared 240 ms enter and 180 ms exit vocabulary", () => {
  expect(branchTransition.enter).toEqual({ type: "bezier", duration: 240, bezier: motionTokens.easing.enter });
  expect(branchTransition.back).toEqual({ type: "bezier", duration: 180, bezier: motionTokens.easing.exit });
});

test("keeps the message being read at the same viewport y when the transcript reflows", async () => {
  const app = await open(ENTRY, { width: 900, height: 320, platform: "windows" });
  await connect(app);
  await app.waitFor("id:transcript");
  await app.type("id:composer", LONG);
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.type("id:composer", LONG);
  await app.submit("id:composer");
  // Earlier replies may be recycled in this short viewport. Wait for persisted count.
  await app.waitUntil(() => joined(app).includes("消息 6 条"));
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");
  await app.wait(80);
  // Scroll from the top until the first tall user message is mounted; this
  // avoids depending on which side of the virtual list happens to be visible.
  await app.scroll("id:transcript", -10000);
  await app.wait(120);
  let longId: string | null = null;
  for (let step = 0; step < 20 && !longId; step++) {
    for (const id of messageIds(app)) {
      if (id === "message-msg_a1" || id === "message-msg_a2") continue;
      if ((app.layout(id)?.height ?? 0) > 140) {
        longId = id;
        break;
      }
    }
    if (!longId) {
      await app.scroll("id:transcript", 80);
      await app.wait(60);
    }
  }
  if (!longId) throw new Error("expected the long message row");
  const foundList = app.layout("id:transcript");
  const foundLong = app.layout(longId);
  if (!foundList || !foundLong) throw new Error("expected the long row to be visible");
  await app.scroll("id:transcript", foundLong.y - foundList.y + 32);
  await app.wait(120);

  const list = app.layout("id:transcript");
  const anchor = app.layout(longId);
  const above = app.layout("id:message-msg_a2");
  if (!list || !anchor || !above) throw new Error("expected visible rows");
  expect(anchor.y).toBeLessThan(list.y);
  expect(anchor.y + anchor.height).toBeGreaterThan(list.y);
  const readingRatio = (list.y - anchor.y) / anchor.height;
  expect(readingRatio).toBeGreaterThan(0);
  await app.press("id:toggle-sidebar");
  await app.wait(350);
  const widened = app.layout(longId);
  const listWidened = app.layout("id:transcript");
  if (!widened || !listWidened) throw new Error("expected reflowed rows");
  // Hiding the sidebar widens the column; the right inspector stays open.
  expect(listWidened.width > 500).toBe(true);
  expect(widened.height < anchor.height).toBe(true);
  const widenedRatio = (listWidened.y - widened.y) / widened.height;
  expect(Math.abs(widenedRatio - readingRatio)).toBeLessThanOrEqual(0.04);

  // Restoring the sidebar narrows the column again; the anchor holds too.
  await app.press("id:toggle-sidebar");
  await app.wait(350);
  const narrowed = app.layout(longId);
  const listNarrowed = app.layout("id:transcript");
  if (!narrowed || !listNarrowed) throw new Error("expected restored rows");
  // Two 1px resizable handles sit between the fixed sidebar, center column and right inspector.
  expect(Math.abs(listNarrowed.width - 322)).toBeLessThan(1);
  expect(narrowed.height > widened.height).toBe(true);
  const narrowedRatio = (listNarrowed.y - narrowed.y) / narrowed.height;
  expect(Math.abs(narrowedRatio - readingRatio)).toBeLessThanOrEqual(0.04);
});

test("Spotlight dims older transcript rows and keeps the current exchange bright", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:message-msg_a1");
  await app.type("id:composer", "继续");
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.press("id:toggle-spotlight");
  await app.wait(250);
  expect(app.viewStyle("id:message-msg_a1")?.opacity).toBeCloseTo(0.32, 5);
  expect(app.viewStyle("id:message-msg_a2")?.opacity).toBeCloseTo(0.32, 5);
  const latestUser = messageIds(app).filter((id) => id !== "message-msg_a1" && id !== "message-msg_a2").at(-1);
  if (!latestUser) throw new Error("missing new message");
  expect(app.viewStyle(latestUser)?.opacity).toBe(1);
});

test("a reader at the live edge stays at the last reply when the column narrows", async () => {
  const app = await open(ENTRY, { width: 1000, height: 500, platform: "windows" });
  await connect(app);
  await app.type("id:composer", LONG);
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.wait(200);
  const latest = messageIds(app).at(-1);
  if (!latest) throw new Error("missing reply");
  expect(app.texts(latest).join("")).toContain("收到。先做最小的一步");
  await app.press("id:toggle-right");
  await app.waitFor("id:right-panel");
  await app.wait(300);
  const last = app.layout(latest);
  const viewport = app.layout("id:transcript");
  if (!last || !viewport) throw new Error("last reply is no longer mounted");
  expect(last.y + last.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
  expect(last.y + last.height).toBeGreaterThan(viewport.y);
});

test("scrolling up releases follow and new content waits behind a jump control", async () => {
  const app = await open(ENTRY, { width: 1000, height: 360, platform: "windows" });
  await connect(app);
  await app.type("id:composer", LONG);
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).includes("收到。先做最小的一步"));
  await app.type("id:composer", LONG);
  await app.submit("id:composer");
  await app.waitUntil(() => joined(app).split("收到。先做最小的一步").length >= 3);
  await app.wait(200);

  // Stay inside the native 80 pt threshold: an upward gesture still breaks
  // follow immediately instead of waiting for the reader to leave that band.
  await app.scroll("id:transcript", -40);
  await app.wait(180);
  expect(app.shows("id:jump-to-latest")).toBe(false);
  // Recycling order is not visual order. Anchor on the message under the viewport midpoint.
  const viewport = app.layout("id:transcript")!;
  const midpoint = viewport.y + viewport.height / 2;
  const latest = messageIds(app).find((id) => {
    const row = app.layout(id);
    return row && !row.hidden && row.y <= midpoint && row.y + row.height >= midpoint;
  });
  if (!latest) throw new Error("missing visible reading anchor");
  const held = app.layout(latest);
  if (!held) throw new Error("expected the last reply to stay mounted");

  await app.type("id:composer", "慢慢展开这个想法");
  await app.submit("id:composer");
  await app.waitFor("id:jump-to-latest");
  const stillHeld = app.layout(latest);
  if (!stillHeld) throw new Error("reading anchor moved away");
  expect(Math.abs(stillHeld.y - held.y)).toBeLessThanOrEqual(2);

  await app.press("id:jump-to-latest");
  await app.waitFor("id:jump-to-latest", { state: "gone" });
});

test("entering a branch reveals its parent reference and returning marks the parent fork", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.waitFor("id:fork-toggle-line_dark");
  await app.press("id:fork-toggle-line_dark");
  await app.waitFor("id:fork-line_dark");
  await app.press("id:fork-line_dark");
  await app.waitFor("id:origin-strip");
  expect(app.texts("id:origin-parent").join("")).toContain("Attention shell");
  expect(app.shows("id:merge-into-parent")).toBe(true);
  expect(app.shows("id:fork-line_dark")).toBe(false);

  await app.press("id:origin-parent");
  await app.waitUntil(() => app.shows("id:message-msg_a1"));
  await app.waitFor("id:fork-row-line_dark");
  expect(app.texts("id:fork-line_dark").join("")).toContain("深色模式的想法");
  expect(app.shows("id:origin-parent")).toBe(false);
});

test("branch draft keeps its existing context and parent path before a branch exists", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await connect(app);
  await app.rightClick("id:message-msg_a1");
  await app.waitUntil(() =>
    (app.menu() ?? []).some((item) => item.label === "从此消息分出子 Agent"),
  );
  await app.chooseMenuItem("从此消息分出子 Agent");
  await app.waitFor("id:blank-line");
  await app.waitUntil(() => joined(app).includes("分叉草稿 · 承自 Attention shell"));
  await app.waitUntil(() => joined(app).includes("上下文 1 条"));
  expect(app.shows("id:parent-line")).toBe(true);
  expect(app.shows("id:origin-strip")).toBe(false);
  expect(app.shows("id:fork-arm-msg_a1")).toBe(false);
});

test("reduced motion keeps the branch origin reference visible without travel", async () => {
  const app = await open(ENTRY, {
    width: 1200,
    height: 840,
    platform: "windows",
    reducedMotion: true,
    clock: {},
  });
  await connect(app);
  await app.waitFor("id:fork-toggle-line_dark");
  await app.press("id:fork-toggle-line_dark");
  await app.waitFor("id:fork-line_dark");
  const clock = app.clock;
  if (!clock) throw new Error("expected a manual clock");
  clock.pause();
  await app.press("id:fork-line_dark");
  expect(app.shows("id:origin-strip")).toBe(true);
  expect(app.viewStyle("id:origin-strip")?.opacity).toBe(1);
  await app.press("id:origin-parent");
  expect(app.shows("id:fork-row-line_dark")).toBe(true);
  expect(app.viewStyle("id:fork-row-line_dark")?.opacity).toBe(1);
});
