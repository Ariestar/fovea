import { expect, test } from "nsh/test";
import {
  conversationTree,
  conversationKey,
  contextMessages,
  dedupeMessages,
  mergeWithPending,
  newestFirst,
  reentryIndex,
  titleFromText,
  toConversation,
} from "./model";
import type { ChatMessage, Conversation, PendingMessage } from "./model";

const lines = [
  {
    id: "line_a",
    title: "根想法",
    parent_line_id: null,
    selected_message_ids: [],
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "line_b",
    title: "分叉",
    parent_line_id: "line_a",
    selected_message_ids: ["m1", "m3"],
    created_at: "2026-01-02T00:00:00Z",
  },
  {
    id: "line_c",
    title: "另一根",
    parent_line_id: null,
    selected_message_ids: [],
    created_at: "2026-01-03T00:00:00Z",
  },
];

test("maps fovead's snake_case lines", () => {
  const conversation = toConversation(lines[1]);
  expect(conversation?.id).toBe("line_b");
  expect(conversation?.parentId).toBe("line_a");
  expect(conversation?.contextMessageIds).toEqual(["m1", "m3"]);
  expect(toConversation({ id: "x" })).toBe(null);
  expect(toConversation(null)).toBe(null);
});

test("builds branch depth and keeps every line", () => {
  const conversations = lines.map((line) => toConversation(line) as Conversation);
  const tree = conversationTree(conversations);
  expect(tree.length).toBe(3);
  expect(tree[0].conversation.id).toBe("line_a");
  expect(tree[0].depth).toBe(0);
  expect(tree[1].conversation.id).toBe("line_b");
  expect(tree[1].depth).toBe(1);
  expect(tree[1].parentTitle).toBe("根想法");
  expect(tree[2].depth).toBe(0);
});

test("a dangling parent becomes a root instead of vanishing", () => {
  const conversations = [
    toConversation({ id: "x", title: "孤儿", parent_line_id: "gone" }) as Conversation,
  ];
  const tree = conversationTree(conversations);
  expect(tree.length).toBe(1);
  expect(tree[0].depth).toBe(0);
});

test("newest first is stable on equal times", () => {
  const conversations = lines.map((line) => toConversation(line) as Conversation);
  const sorted = newestFirst(conversations);
  expect(sorted[0].id).toBe("line_c");
  expect(sorted[2].id).toBe("line_a");
});

test("pending echoes disappear only once the server shows them", () => {
  const server: ChatMessage[] = [
    { id: "m1", role: "user", text: "同一句话" },
    { id: "m2", role: "assistant", text: "旧回复" },
  ];
  const pending: PendingMessage[] = [{ id: "p1", text: "同一句话", baseline: 2 }];
  const merged = mergeWithPending(server, pending);
  expect(merged.length).toBe(3);
  expect(merged[2].pending).toBe(true);

  const withStored = mergeWithPending(
    [...server, { id: "m3", role: "user", text: "同一句话" }],
    pending,
  );
  expect(withStored.length).toBe(3);
  expect(withStored[2].id).toBe("m3");
});

test("reentry marker clamps to the visible messages", () => {
  const messages: ChatMessage[] = [
    { id: "1", role: "user", text: "a" },
    { id: "2", role: "assistant", text: "b" },
  ];
  expect(reentryIndex(0, messages)).toBe(0);
  expect(reentryIndex(1, messages)).toBe(1);
  expect(reentryIndex(9, messages)).toBe(2);
});

test("titles come from the first line, bounded", () => {
  expect(titleFromText("  第一行\n第二行 ")).toBe("第一行");
  expect(titleFromText("   ")).toBe("新想法");
  const long = titleFromText("字".repeat(80));
  expect(long.length).toBe(48);
  expect(long.endsWith("…")).toBe(true);
});

test("branch context keeps the picked order and counts missing ids", () => {
  const messages: ChatMessage[] = [
    { id: "m1", role: "user", text: "一" },
    { id: "m2", role: "assistant", text: "二" },
    { id: "m3", role: "user", text: "三" },
  ];
  const picked = contextMessages(messages, ["m3", "m1", "gone"]);
  expect(picked.picked.map((message) => message.id)).toEqual(["m3", "m1"]);
  expect(picked.missing).toBe(1);
});

test("keys split and dedupe keeps order", () => {
  expect(conversationKey("h", "c")).toBe("h:c");
  const messages: ChatMessage[] = [
    { id: "1", role: "user", text: "a" },
    { id: "1", role: "user", text: "a" },
    { id: "2", role: "assistant", text: "b" },
  ];
  expect(dedupeMessages(messages).length).toBe(2);
});
