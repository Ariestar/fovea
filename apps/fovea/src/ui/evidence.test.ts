import { expect, open, test } from "nsh/test";
import { extractEvidence } from "./evidence";
import type { ChatMessage } from "../model";

function message(id: string, role: ChatMessage["role"], text: string): ChatMessage {
  return { id, role, text };
}

test("extracts fenced code blocks verbatim with their language", () => {
  const text = [
    "结论如下：",
    "```ts",
    "const answer = 42;",
    "  return answer;",
    "```",
    "",
    "~~~json",
    '{"ok":true}',
    "~~~",
  ].join("\n");
  const items = extractEvidence([message("m1", "assistant", text)]);
  expect(items.length).toBe(2);
  expect(items[0].kind).toBe("code");
  expect(items[0].language).toBe("ts");
  expect(items[0].text).toBe("const answer = 42;\n  return answer;");
  expect(items[0].messageIndex).toBe(1);
  expect(items[0].role).toBe("assistant");
  expect(items[1].kind).toBe("code");
  expect(items[1].language).toBe("json");
  expect(items[1].text).toBe('{"ok":true}');
});

test("extracts a quoted document excerpt attributed by the preceding line", () => {
  const text = ["参考 docs/DESIGN.md:12：", "> 安静是默认行为", "> 普通工具输出默认静默。"].join(
    "\n",
  );
  const items = extractEvidence([message("m1", "assistant", text)]);
  expect(items.length).toBe(1);
  expect(items[0].kind).toBe("doc");
  expect(items[0].path).toBe("docs/DESIGN.md");
  expect(items[0].line).toBe("12");
  expect(items[0].text).toBe("安静是默认行为\n普通工具输出默认静默。");
});

test("extracts a quoted document excerpt attributed on its first line", () => {
  const text = ["> `README.md:3-5`", "> 第一行", "> 第二行"].join("\n");
  const items = extractEvidence([message("m1", "user", text)]);
  expect(items.length).toBe(1);
  expect(items[0].kind).toBe("doc");
  expect(items[0].path).toBe("README.md");
  expect(items[0].line).toBe("3-5");
  expect(items[0].text).toBe("第一行\n第二行");
});

test("attributes path-labeled fences and keeps code fences as code", () => {
  const text = [
    "```docs/notes.md",
    "# 笔记",
    "内容",
    "```",
    "```ts src/app.ts",
    "export const x = 1;",
    "```",
  ].join("\n");
  const items = extractEvidence([message("m1", "assistant", text)]);
  expect(items.length).toBe(2);
  expect(items[0].kind).toBe("doc");
  expect(items[0].path).toBe("docs/notes.md");
  expect(items[0].line).toBe(null);
  expect(items[0].text).toBe("# 笔记\n内容");
  expect(items[1].kind).toBe("code");
  expect(items[1].language).toBe("ts");
  expect(items[1].path).toBe("src/app.ts");
  expect(items[1].text).toBe("export const x = 1;");
});

test("attributes labelled code fences and trailing quote citations from message text alone", () => {
  const text = [
    "src/app.ts:3",
    "```ts",
    "export const x = 1;",
    "```",
    "> 安静是默认行为",
    "> —— docs/DESIGN.md:12",
  ].join("\n");
  const items = extractEvidence([message("m1", "assistant", text)]);
  expect(items.length).toBe(2);
  expect(items[0].kind).toBe("code");
  expect(items[0].language).toBe("ts");
  expect(items[0].path).toBe("src/app.ts");
  expect(items[0].line).toBe("3");
  expect(items[0].text).toBe("export const x = 1;");
  expect(items[1].kind).toBe("doc");
  expect(items[1].path).toBe("docs/DESIGN.md");
  expect(items[1].line).toBe("12");
  expect(items[1].text).toBe("安静是默认行为");
});

test("never invents content, ignores URLs as local files, and keeps ids unique", () => {
  expect(extractEvidence([message("m1", "user", "一段没有代码或引用的普通消息")]).length).toBe(0);

  const text = ["来源 https://example.com/a.md：", "> 网页上的句子"].join("\n");
  const items = extractEvidence([
    message("m1", "assistant", text),
    message("m2", "user", "```sh\nls -la\n```"),
  ]);
  expect(items.length).toBe(2);
  expect(items[0].kind).toBe("doc");
  expect(items[0].path).toBe(null);
  expect(items[0].text).toBe("网页上的句子");
  expect(items[1].id).toBe("code-m2-1");
  expect(items[1].messageIndex).toBe(2);
  expect(items[1].role).toBe("user");
});

test("right panel inspects current branch messages, selects one, and copies its original", async () => {
  const app = await open("../testing/app-entry.tsx", { width: 1200, height: 840, platform: "windows" });
  const joined = () => app.texts().join("\n");
  await app.press("id:connection");
  await app.waitFor("id:connect-url");
  await app.type("id:connect-url", "ws://127.0.0.1:47831/ws");
  await app.type("id:connect-token", "test-token-012345678901234567890123456789");
  await app.press("id:connect-submit");
  await app.waitUntil(() => joined().includes("Studio"));
  await app.waitUntil(() => joined().includes("先说结果：三条分支已经合并"));

  await app.press("id:toggle-right");
  await app.waitFor("id:evidence-message-msg_a1");
  expect(app.shows("id:copy-original-msg_a1")).toBe(false);

  await app.press("id:evidence-message-msg_a1");
  await app.waitFor("id:copy-original-msg_a1");
  expect(app.shows("id:copy-original-msg_a2")).toBe(false);
  await app.press("id:copy-original-msg_a1");
  await app.waitUntil(() => app.clipboard() === "把注意力放在结果上，不要被工具输出淹没。");
  await app.waitUntil(() => joined().includes("已复制"));

  await app.press("id:evidence-message-msg_a2");
  await app.waitFor("id:copy-original-msg_a2");
  expect(app.shows("id:copy-original-msg_a1")).toBe(false);
  await app.press("id:copy-original-msg_a2");
  await app.waitUntil(
    () =>
      app.clipboard() ===
      "先说结果：三条分支已经合并，证据留在右侧。下一步只等你决定是否采用。",
  );
});
