import { computed } from "nsh";
import type { Accessor, ReadonlyListSource } from "nsh";
import { conversationKey, reentryIndex } from "../../model";
import type {
  ChatMessage,
  Conversation as ConversationInfo,
  ConversationMerge,
  PersistedRun,
  Run,
  RunNote,
} from "../../model";
import type { FoveaStore } from "../../store";

export type RowDraft =
  | {
      kind: "message";
      key: string;
      message: ChatMessage;
      index: number;
      dim: boolean;
      run?: PersistedRun;
    }
  | { kind: "history"; key: string; run: PersistedRun; dim: boolean }
  | { kind: "fork"; key: string; child: ConversationInfo; dim: boolean }
  | { kind: "divider"; key: string; count: number; dim: boolean }
  | { kind: "merge"; key: string; merge: ConversationMerge; dim: boolean }
  | { kind: "run"; key: string; run: Run; dim: boolean }
  | { kind: "note"; key: string; note: RunNote; dim: boolean };

export type Row = RowDraft & { first: boolean; last: boolean };

const EMPTY_ROWS: readonly Row[] = [];

interface HistoryBase {
  rows: readonly Row[];
  persistedIds: ReadonlySet<string>;
}

const EMPTY_HISTORY: HistoryBase = { rows: EMPTY_ROWS, persistedIds: new Set() };

/**
 * Stable transcript history: messages, real child branches anchored to the
 * message they forked from, merges, dividers and persisted run history. It
 * does not read live run state, so streaming deltas never rebuild it.
 */
function buildHistoryRows(store: FoveaStore): HistoryBase {
  const home = store.homeId();
  const conversationId = store.conversationId();
  if (!home || !conversationId) return EMPTY_HISTORY;
  const key = conversationKey(home, conversationId);
  const messages = store.messagesFor(home, conversationId);
  const reentry = store.reentry();
  const active = reentry && reentry.key === key ? reentry : null;
  const dividerAt = active ? reentryIndex(active.seenCount, messages) : -1;
  const persisted = store.persistedRunsFor(conversationId);
  const byAssistant = new Map<string, PersistedRun>();
  const orphansByUser = new Map<string, PersistedRun[]>();
  const persistedIds = new Set<string>();
  for (const item of persisted) {
    if (item.status === "running") continue;
    if (item.assistantMessageId) {
      byAssistant.set(item.assistantMessageId, item);
      persistedIds.add(item.id);
    } else if (
      item.text.length > 0 ||
      item.error ||
      item.tools.length > 0 ||
      (item.plan?.length ?? 0) > 0
    ) {
      const list = orphansByUser.get(item.userMessageId) ?? [];
      list.push(item);
      orphansByUser.set(item.userMessageId, list);
      persistedIds.add(item.id);
    }
  }
  const result: RowDraft[] = [];
  const push = (row: RowDraft) => {
    result.push(row);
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
    const historyRun = message.role === "assistant" ? byAssistant.get(message.id) : undefined;
    push({
      kind: "message",
      key: message.id,
      message,
      index,
      dim,
      ...(historyRun ? { run: historyRun } : {}),
    });
    pushForks(forksByMessage.get(message.id), dim);
    if (message.role === "user") {
      for (const orphan of orphansByUser.get(message.id) ?? []) {
        push({ kind: "history", key: `history-${orphan.id}`, run: orphan, dim });
      }
    }
  });
  if (dividerAt === messages.length && dividerAt >= 0) {
    push({ kind: "divider", key: `divider-${dividerAt}`, count: 0, dim: false });
  }
  pushForks(trailingForks, false);
  for (const merge of store.mergesFor(conversationId)) {
    push({ kind: "merge", key: `merge-${merge.id}`, merge, dim: false });
  }
  if (result.length === 0) return EMPTY_HISTORY;
  return {
    rows: result.map((row) => ({ ...row, first: false, last: false })),
    persistedIds,
  };
}

/**
 * Hides persisted history rows duplicated by a reattached live run. Run text
 * deltas do not change the active id set, so this normally returns the same
 * cached history array untouched.
 */
function applyActiveRuns(base: HistoryBase, activeKey: string): readonly Row[] {
  if (activeKey.length === 0 || base.persistedIds.size === 0) return base.rows;
  const active = new Set(activeKey.split("\n"));
  let conflicts = false;
  for (const id of active) {
    if (base.persistedIds.has(id)) {
      conflicts = true;
      break;
    }
  }
  if (!conflicts) return base.rows;
  const filtered: Row[] = [];
  for (const row of base.rows) {
    if (row.kind === "history" && active.has(row.run.id)) continue;
    if (row.kind === "message" && row.run && active.has(row.run.id)) {
      const { run: _duplicate, ...rest } = row;
      filtered.push(rest);
      continue;
    }
    filtered.push(row);
  }
  return filtered;
}

/**
 * Streaming tail: every active run of the conversation (several Agents may
 * run at once) and local run notes. Rebuilt on run deltas without touching
 * the cached history rows.
 */
function buildTailRows(store: FoveaStore): readonly Row[] {
  const home = store.homeId();
  const conversationId = store.conversationId();
  if (!home || !conversationId) return EMPTY_ROWS;
  const key = conversationKey(home, conversationId);
  const result: RowDraft[] = [];
  for (const run of store.runsFor(conversationId)) {
    result.push({ kind: "run", key: `run-${run.id}`, run, dim: false });
  }
  for (const note of store.notes()[key] ?? []) {
    result.push({ kind: "note", key: note.id, note, dim: false });
  }
  if (result.length === 0) return EMPTY_ROWS;
  return result.map((row) => ({ ...row, first: false, last: false }));
}

function sameMessage(a: ChatMessage, b: ChatMessage): boolean {
  return (
    a === b ||
    (a.id === b.id && a.role === b.role && a.text === b.text && a.pending === b.pending)
  );
}

function samePersistedRun(a: PersistedRun | undefined, b: PersistedRun | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.error === b.error &&
    a.text === b.text &&
    a.tools === b.tools &&
    a.plan === b.plan &&
    a.assistantMessageId === b.assistantMessageId &&
    a.userMessageId === b.userMessageId
  );
}

function sameRow(a: Row, b: Row): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.kind !== b.kind ||
    a.dim !== b.dim ||
    a.first !== b.first ||
    a.last !== b.last
  ) {
    return false;
  }
  switch (a.kind) {
    case "message": {
      const other = b as Extract<Row, { kind: "message" }>;
      return sameMessage(a.message, other.message) && samePersistedRun(a.run, other.run);
    }
    case "history": {
      const other = b as Extract<Row, { kind: "history" }>;
      return samePersistedRun(a.run, other.run);
    }
    case "fork": {
      const other = b as Extract<Row, { kind: "fork" }>;
      return (
        a.child === other.child ||
        (a.child.id === other.child.id && a.child.title === other.child.title)
      );
    }
    case "divider":
      return a.count === (b as Extract<Row, { kind: "divider" }>).count;
    case "merge": {
      const other = b as Extract<Row, { kind: "merge" }>;
      return (
        a.merge === other.merge ||
        (a.merge.id === other.merge.id &&
          a.merge.sourceId === other.merge.sourceId &&
          a.merge.targetId === other.merge.targetId &&
          a.merge.summary === other.merge.summary &&
          a.merge.messageIds === other.merge.messageIds &&
          a.merge.createdAt === other.merge.createdAt)
      );
    }
    case "run": {
      const other = b as Extract<Row, { kind: "run" }>;
      return a.run === other.run;
    }
    case "note": {
      const other = b as Extract<Row, { kind: "note" }>;
      return (
        a.note === other.note ||
        (a.note.id === other.note.id &&
          a.note.kind === other.note.kind &&
          a.note.message === other.note.message &&
          a.note.at === other.note.at)
      );
    }
  }
}

/**
 * Immutable list snapshot over cached history rows plus the short streaming
 * tail. `List` reads only rendered rows through `at()` and patches the tail
 * span through `spliceFrom()` instead of receiving a rebuilt row array.
 */
export class RowSource implements ReadonlyListSource<Row> {
  private readonly history: readonly Row[];
  private readonly tail: readonly Row[];
  readonly length: number;
  readonly at: (index: number) => Row;
  readonly spliceFrom: (
    previous: readonly Row[] | ReadonlyListSource<Row>,
  ) => readonly [number, number, number] | undefined;
  readonly findIndex: (predicate: (row: Row, index: number) => boolean) => number;
  private firstRow: Row | null = null;
  private lastRow: Row | null = null;
  private onlyRow: Row | null = null;

  constructor(history: readonly Row[], tail: readonly Row[]) {
    this.history = history;
    this.tail = tail;
    this.length = history.length + tail.length;
    this.at = (index) => this.rowAt(index);
    this.spliceFrom = (previous) => this.changedSpan(previous);
    this.findIndex = (predicate) => {
      for (let index = 0; index < this.length; index += 1) {
        if (predicate(this.rowAt(index), index)) return index;
      }
      return -1;
    };
  }

  private rowAt(index: number): Row {
    if (index < 0 || index >= this.length) {
      throw new RangeError(`row index ${index} out of range 0..${this.length}`);
    }
    const raw =
      index < this.history.length
        ? this.history[index]
        : this.tail[index - this.history.length];
    const first = index === 0;
    const last = index === this.length - 1;
    if (raw.first === first && raw.last === last) return raw;
    if (this.length === 1) {
      return (this.onlyRow ??= { ...raw, first: true, last: true });
    }
    if (first) {
      return (this.firstRow ??= { ...raw, first: true, last: false });
    }
    return (this.lastRow ??= { ...raw, first: false, last: true });
  }

  private changedSpan(
    previous: readonly Row[] | ReadonlyListSource<Row>,
  ): readonly [number, number, number] | undefined {
    if (!previous) return undefined;
    const oldLength = previous.length;
    if (oldLength === 0) return undefined;
    if (previous instanceof RowSource && previous.history === this.history) {
      const historyLength = this.history.length;
      const previousTail = previous.tail;
      const nextTail = this.tail;
      if (previousTail === nextTail) return [0, 0, 0];
      // The last history row only changes its `last` flag when tail emptiness
      // flips, so include that boundary row in the patched span.
      if (historyLength > 0 && (previousTail.length > 0) !== (nextTail.length > 0)) {
        const at = historyLength - 1;
        return [at, oldLength - at, this.length - at];
      }
      let prefix = 0;
      while (
        prefix < previousTail.length &&
        prefix < nextTail.length &&
        sameRow(previous.rowAt(historyLength + prefix), this.rowAt(historyLength + prefix))
      ) {
        prefix += 1;
      }
      if (prefix === previousTail.length && prefix === nextTail.length) return [0, 0, 0];
      let suffix = 0;
      while (
        suffix < previousTail.length - prefix &&
        suffix < nextTail.length - prefix &&
        sameRow(
          previous.rowAt(historyLength + previousTail.length - 1 - suffix),
          this.rowAt(historyLength + nextTail.length - 1 - suffix),
        )
      ) {
        suffix += 1;
      }
      return [
        historyLength + prefix,
        previousTail.length - prefix - suffix,
        nextTail.length - prefix - suffix,
      ];
    }
    const previousAt = (index: number): Row => {
      if (previous instanceof RowSource) return previous.rowAt(index);
      if (typeof (previous as ReadonlyListSource<Row>).at === "function") {
        return (previous as ReadonlyListSource<Row>).at(index);
      }
      return (previous as readonly Row[])[index];
    };
    let prefix = 0;
    while (
      prefix < oldLength &&
      prefix < this.length &&
      sameRow(previousAt(prefix), this.rowAt(prefix))
    ) {
      prefix += 1;
    }
    if (prefix === oldLength && prefix === this.length) return [0, 0, 0];
    let suffix = 0;
    while (
      suffix < oldLength - prefix &&
      suffix < this.length - prefix &&
      sameRow(previousAt(oldLength - 1 - suffix), this.rowAt(this.length - 1 - suffix))
    ) {
      suffix += 1;
    }
    return [prefix, oldLength - prefix - suffix, this.length - prefix - suffix];
  }
}

/**
 * Builds the transcript row model: stable history and the streaming tail are
 * cached independently, so a run delta only rebuilds the short tail and the
 * combined snapshot reports a tail-sized splice to `List`.
 */
export function conversationRows(store: FoveaStore): Accessor<RowSource> {
  // Only the identity of active runs can affect history (to hide a persisted
  // duplicate while a reattached run is live). Joining keeps the computed
  // value stable across text deltas so history stays cached.
  const activeRunIds = computed(() => {
    const conversationId = store.conversationId();
    return conversationId
      ? store
          .runsFor(conversationId)
          .map((run) => run.id)
          .join("\n")
      : "";
  });
  const history = computed(() => buildHistoryRows(store));
  const tail = computed(() => buildTailRows(store));
  let cachedBase: HistoryBase | null = null;
  let cachedActive = "";
  let cachedHistory: readonly Row[] = EMPTY_ROWS;
  return computed(() => {
    const base = history();
    const active = activeRunIds();
    if (base !== cachedBase || active !== cachedActive) {
      cachedHistory = applyActiveRuns(base, active);
      cachedBase = base;
      cachedActive = active;
    }
    return new RowSource(cachedHistory, tail());
  });
}
