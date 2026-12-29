import { conversationKey, reentryIndex } from "../../model";
import type {
  ChatMessage,
  Conversation as ConversationInfo,
  ConversationMerge,
  Run,
  RunNote,
} from "../../model";
import type { FoveaStore } from "../../store";

export type RowDraft =
  | { kind: "message"; key: string; message: ChatMessage; index: number; dim: boolean }
  | { kind: "fork"; key: string; child: ConversationInfo; dim: boolean }
  | { kind: "divider"; key: string; count: number; dim: boolean }
  | { kind: "merge"; key: string; merge: ConversationMerge; dim: boolean }
  | { kind: "run"; key: string; run: Run; dim: boolean }
  | { kind: "note"; key: string; note: RunNote; dim: boolean };

export type Row = RowDraft & { first: boolean; last: boolean };

/**
 * Flattens the current conversation into virtual-list rows: messages, real
 * child branches anchored to the message they forked from, merges, the live
 * run and local notes, with the re-entry divider at its real boundary.
 */
export function buildRows(store: FoveaStore): Row[] {
  const home = store.homeId();
  const conversationId = store.conversationId();
  if (!home || !conversationId) return [];
  const key = conversationKey(home, conversationId);
  const messages = store.messagesFor(home, conversationId);
  const reentry = store.reentry();
  const active = reentry && reentry.key === key ? reentry : null;
  const dividerAt = active ? reentryIndex(active.seenCount, messages) : -1;
  const run = store.runs()[key] ?? null;
  const notes = store.notes()[key] ?? [];
  const result: Row[] = [];
  const push = (row: RowDraft) => {
    result.push({ ...row, first: false, last: false });
  };

  // Real child branches attach to the parent message they forked from.
  const messageIndex = new Map(messages.map((message, index) => [message.id, index]));
  const forksByMessage = new Map<string, ConversationInfo[]>();
  const trailingForks: ConversationInfo[] = [];
  for (const child of store.conversations()) {
    if (child.parentId !== conversationId || child.id === conversationId) continue;
    let anchor = -1;
    for (const id of child.contextMessageIds) {
      const index = messageIndex.get(id);
      if (index !== undefined && index > anchor) anchor = index;
    }
    if (anchor >= 0) {
      const anchorId = messages[anchor].id;
      const siblings = forksByMessage.get(anchorId) ?? [];
      siblings.push(child);
      forksByMessage.set(anchorId, siblings);
    } else if (child.contextMessageIds.length === 0) {
      trailingForks.push(child);
    }
  }
  const pushForks = (children: ConversationInfo[] | undefined, dim: boolean) => {
    if (!children) return;
    for (const child of children) {
      push({ kind: "fork", key: `fork-${child.id}`, child, dim });
    }
  };

  messages.forEach((message, index) => {
    const dim = dividerAt >= 0 && index < dividerAt;
    if (index === dividerAt) {
      push({ kind: "divider", key: `divider-${index}`, count: messages.length - dividerAt, dim: false });
    }
    push({ kind: "message", key: message.id, message, index, dim });
    pushForks(forksByMessage.get(message.id), dim);
  });
  if (dividerAt === messages.length && dividerAt >= 0) {
    push({ kind: "divider", key: `divider-${dividerAt}`, count: 0, dim: false });
  }
  pushForks(trailingForks, false);
  for (const merge of store.mergesFor(conversationId)) {
    push({ kind: "merge", key: `merge-${merge.id}`, merge, dim: false });
  }
  if (run) push({ kind: "run", key: `run-${run.id}`, run, dim: false });
  for (const note of notes) {
    push({ kind: "note", key: note.id, note, dim: false });
  }
  return result.map((row, index) => ({
    ...row,
    first: index === 0,
    last: index === result.length - 1,
  }));
}
