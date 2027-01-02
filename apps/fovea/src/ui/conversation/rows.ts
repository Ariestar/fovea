import { animateLayout } from "../motion";
import { computed, signal } from "nsh";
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

type ExecutionEvent = "agent" | "plan" | "tool" | "permission" | "diff" | "result";

export const activityKey = (runId: string) => `activity:${runId}`;
export type ActivityRunLike = {
  status: string;
  tools: readonly Pick<Run["tools"][number], "status">[];
  plan: readonly Pick<NonNullable<Run["plan"]>[number], "status">[] | null;
  permissions?: readonly unknown[];
};

function isFailedStatus(status?: string): boolean {
  const value = (status ?? "").toLowerCase();
  return value === "failed" || value === "error" || value === "interrupted";
}

export function runHasFailure(run: ActivityRunLike): boolean {
  if (isFailedStatus(run.status)) return true;
  if (run.tools.some((tool) => isFailedStatus(tool.status))) return true;
  return (run.plan ?? []).some((entry) => isFailedStatus(entry.status));
}

export function runHasPendingPermission(run: ActivityRunLike): boolean {
  return (run.permissions?.length ?? 0) > 0;
}

export function activityExpanded(
  state: Readonly<Record<string, boolean>>,
  runId: string,
  live: boolean,
  run: ActivityRunLike,
): boolean {
  const explicit = state[activityKey(runId)];
  if (explicit !== undefined) return explicit;
  if (runHasPendingPermission(run) || runHasFailure(run)) return true;
  return live && run.tools.length <= 1;
}
interface LiveShape {
  branch: string;
  id: string;
  tools: string[];
  permissions: string[];
  plan: boolean;
  result: boolean;
}

export interface ForkMarker {
  id: string;
  title: string;
  open: boolean;
  state: "idle" | "running" | "pending";
}

export type RowDraft =
  | {
      kind: "message";
      key: string;
      message: ChatMessage;
      index: number;
      markers?: ForkMarker[];
      dim: boolean;
      run?: PersistedRun;
    }
  | { kind: "history"; key: string; run: PersistedRun; dim: boolean; includeMeta?: boolean }
  | { kind: "fork"; key: string; child: ConversationInfo; dim: boolean; expanded: boolean; markers?: ForkMarker[]; anchor: string | null }
  | { kind: "execution"; key: string; branch: string; runId: string; event: ExecutionEvent; item: string; persisted?: PersistedRun; dim: boolean; nested?: boolean }
  | { kind: "divider"; key: string; count: number; dim: boolean }
  | { kind: "merge"; key: string; merge: ConversationMerge; dim: boolean }
  | { kind: "run"; key: string; run: Run; dim: boolean; answerOnly?: boolean }
  | { kind: "activity"; key: string; runId: string; branch: string; run: Run | PersistedRun; live: boolean; dim: boolean }
  | { kind: "note"; key: string; note: RunNote; dim: boolean };

export interface Track {
  lane: number;
  from: number | null;
  through: number[];
  continues: boolean;
  pitch: number;
  span: number;
  nested?: boolean;
  nestStart?: boolean;
  nestEnd?: boolean;
  nestRejoin?: boolean;
  rejoin?: boolean;
}

export type Row = RowDraft & { first: boolean; last: boolean; track?: Track };

function runHasSteps(run: Pick<PersistedRun | Run, "tools" | "plan">): boolean {
  return run.tools.length > 0 || (run.plan?.length ?? 0) > 0;
}

function activityRow(run: PersistedRun | Run, live: boolean, branch: string, dim: boolean): RowDraft {
  return { kind: "activity", key: `activity-${run.id}`, runId: run.id, branch, run, live, dim };
}

function appendRunSteps(
  out: RowDraft[],
  run: Pick<PersistedRun | Run, "id" | "tools" | "plan">,
  persisted: PersistedRun | undefined,
  branch: string,
  dim: boolean,
): void {
  if (run.plan?.length) {
    out.push({ kind: "execution", key: `step-${run.id}-plan`, runId: run.id, branch, event: "plan", item: "", persisted, dim, nested: true });
  }
  for (const tool of run.tools) {
    out.push({ kind: "execution", key: `step-${run.id}-tool-${tool.callId}`, runId: run.id, branch, event: "tool", item: tool.callId, persisted, dim, nested: true });
  }
}

/** Reserve a branch lane until its last visible fork or recorded merge. */
function layoutTracks(rows: RowDraft[]): Row[] {
  const lastUse = new Map<string, number>();
  const returns = new Set<number>();
  rows.forEach((row, index) => {
    if (row.kind === "fork" && row.child.parentId) lastUse.set(row.child.parentId, index);
    if (row.kind === "execution" && row.nested !== true) lastUse.set(row.branch, index);
    if (row.kind === "merge") lastUse.set(row.merge.sourceId, index);
    const next: RowDraft | undefined = rows[index + 1];
    const nested = row.kind === "execution" && row.nested === true;
    const nextNested = next !== undefined && next.kind === "execution" && next.nested === true;
    if (nested && next && !nextNested &&
        (next.kind === "message" || next.kind === "history" || (next.kind === "run" && next.answerOnly === true))) {
      returns.add(index + 1);
    }
  });
  const open = new Map<string, number>();
  let maxLane = 0;
  const familyWidths = new Map<string, number>();
  const result: Row[] = rows.map((row, index) => {
    const base = { ...row, first: false, last: false };
    const nested = row.kind === "execution" && row.nested === true;
    const rejoin = returns.has(index);
    if (!open.size && row.kind !== "fork" && !nested && !rejoin) return base;
    if (nested) {
      const previous: RowDraft | undefined = rows[index - 1];
      const next: RowDraft | undefined = rows[index + 1];
      const nestStart = previous === undefined || !(previous.kind === "execution" && previous.nested === true);
      const nestEnd = next === undefined || !(next.kind === "execution" && next.nested === true);
      return {
        ...base,
        track: {
          lane: 0, from: null, through: [...open.values()], continues: false, pitch: 20, span: 0,
          nested: true, nestStart: nestStart || undefined, nestEnd: nestEnd || undefined,
          nestRejoin: nestEnd && returns.has(index + 1) || undefined,
        },
      };
    }
    const source = row.kind === "fork" ? row.child.parentId : row.kind === "merge" ? row.merge.sourceId : null;
    const from = source ? open.get(source) : undefined;
    if (source && lastUse.get(source) === index) open.delete(source);
    const execution = row.kind === "execution" && row.nested !== true;
    const current = execution ? open.get(row.branch) : undefined;
    if (execution && lastUse.get(row.branch) === index) open.delete(row.branch);
    const through = [...open.values()];
    let lane = current ?? 0;
    let continues = execution && open.has(row.branch);
    if (row.kind === "fork") {
      lane = (from ?? 0) + 1;
      const occupied = new Set(through);
      while (occupied.has(lane)) lane++;
      maxLane = Math.max(maxLane, lane);
      if (row.anchor !== null) familyWidths.set(row.anchor, Math.max(familyWidths.get(row.anchor) ?? 0, lane));
      continues = lastUse.has(row.child.id);
      if (continues) open.set(row.child.id, lane);
    }
    return { ...base, track: { lane, from: from ?? null, through, continues, pitch: 20, span: 0, rejoin: rejoin || undefined } };
  });
  // Keep every segment on the same axis across recycled cells and narrow panes.
  if (maxLane) {
    const pitch = Math.min(20, 60 / maxLane);
    for (const row of result) {
      if (!row.track) continue;
      row.track.pitch = pitch;
      const track = row.track;
      const family = row.kind === "fork" && row.anchor !== null ? familyWidths.get(row.anchor)! : 0;
      track.span = Math.max(family, track.lane, track.from ?? 0, ...track.through) * pitch;
    }
  }
  return result;
}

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
  const home = store.workspaceId();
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
  const descendants = new Map<string, ConversationInfo[]>();
  for (const child of store.conversations()) {
    if (!child.parentId || child.id === conversationId) continue;
    if (child.parentId !== conversationId) {
      const children = descendants.get(child.parentId) ?? [];
      children.push(child);
      descendants.set(child.parentId, children);
      continue;
    }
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
  const pushForks = (children: ConversationInfo[] | undefined, dim: boolean, anchor: string | null) => {
    if (!children) return;
    const pending = children.slice().reverse();
    while (pending.length) {
      const child = pending.pop()!;
      push({ kind: "fork", key: `fork-${child.id}`, child, dim, expanded: false, anchor: child.parentId === conversationId ? anchor : `fork-${child.parentId}` });
      const nested = descendants.get(child.id);
      if (nested) {
        for (let i = nested.length - 1; i >= 0; i--) pending.push(nested[i]);
      }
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
    pushForks(forksByMessage.get(message.id), dim, message.id);
    if (message.role === "user") {
      for (const orphan of orphansByUser.get(message.id) ?? []) {
        push({ kind: "history", key: `history-${orphan.id}`, run: orphan, dim });
      }
    }
  });
  if (dividerAt === messages.length && dividerAt >= 0) {
    push({ kind: "divider", key: `divider-${dividerAt}`, count: 0, dim: false });
  }
  pushForks(trailingForks, false, null);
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
    if ((row.kind === "activity" || (row.kind === "execution" && row.nested === true)) && active.has(row.runId)) continue;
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
function buildTailRows(store: FoveaStore, expandedTools: Accessor<Readonly<Record<string, boolean>>>): readonly Row[] {
  const home = store.workspaceId();
  const conversationId = store.conversationId();
  if (!home || !conversationId) return EMPTY_ROWS;
  const key = conversationKey(home, conversationId);
  const result: RowDraft[] = [];
  for (const run of store.runsFor(conversationId)) {
    if (runHasSteps(run) && activityExpanded(expandedTools(), run.id, true, run)) {
      result.push(activityRow(run, true, conversationId, false));
      appendRunSteps(result, run, undefined, conversationId, false);
      if (run.text.length > 0 || run.thoughts.length > 0 || store.runDiffReady()[run.id]) {
        result.push({ kind: "run", key: `run-${run.id}`, run, dim: false, answerOnly: true });
      }
    } else {
      result.push({ kind: "run", key: `run-${run.id}`, run, dim: false });
    }
  }
  for (const note of store.notes()[key] ?? []) {
    result.push({ kind: "note", key: note.id, note, dim: false });
  }
  if (result.length === 0) return EMPTY_ROWS;
  return layoutTracks(result);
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
  if ((a.kind === "fork" || a.kind === "message") && (b.kind === "fork" || b.kind === "message")) {
    if (a.markers?.length !== b.markers?.length || a.markers?.some((marker, i) => {
      const other = b.markers![i];
      return marker.id !== other.id || marker.title !== other.title || marker.open !== other.open || marker.state !== other.state;
    })) return false;
  }
  const x = a.track;
  const y = b.track;
  if (x !== y && (!x || !y || x.lane !== y.lane || x.from !== y.from ||
      x.continues !== y.continues || x.pitch !== y.pitch || x.span !== y.span || x.through.length !== y.through.length ||
      x.nested !== y.nested || x.nestStart !== y.nestStart || x.nestEnd !== y.nestEnd ||
      x.nestRejoin !== y.nestRejoin || x.rejoin !== y.rejoin ||
      x.through.some((lane, index) => lane !== y.through[index]))) return false;
  switch (a.kind) {
    case "message": {
      const other = b as Extract<Row, { kind: "message" }>;
      return sameMessage(a.message, other.message) && samePersistedRun(a.run, other.run);
    }
    case "history": {
      const other = b as Extract<Row, { kind: "history" }>;
      return a.includeMeta === other.includeMeta && samePersistedRun(a.run, other.run);
    }
    case "fork": {
      const other = b as Extract<Row, { kind: "fork" }>;
      return a.expanded === other.expanded && a.anchor === other.anchor && (
        a.child === other.child ||
        (a.child.id === other.child.id && a.child.title === other.child.title)
      );
    }
    case "execution": {
      const other = b as Extract<Row, { kind: "execution" }>;
      return a.branch === other.branch && a.runId === other.runId && a.event === other.event &&
        a.item === other.item && a.nested === other.nested && a.persisted === other.persisted;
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
      return a.answerOnly === other.answerOnly && a.run === other.run;
    }
    case "activity": {
      const other = b as Extract<Row, { kind: "activity" }>;
      if (a.live !== other.live || a.runId !== other.runId || a.branch !== other.branch) return false;
      return a.live ? a.run === other.run
        : samePersistedRun(a.run as PersistedRun, other.run as PersistedRun);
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
export function conversationRows(store: FoveaStore, expanded: Accessor<ReadonlySet<string>> = () => new Set(), revealed: Accessor<ReadonlySet<string>> = () => new Set(), expandedTools: Accessor<Readonly<Record<string, boolean>>> = () => ({})): Accessor<RowSource> {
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
  // Only membership changes splice execution rows. Visible cells read live data by run ID.
  const baseHistory = computed(() => buildHistoryRows(store));
  const branches = computed(() => new Set(baseHistory().rows.flatMap((row) => row.kind === "fork" ? [row.child.id] : [])));
  const branchIds = computed(() => JSON.stringify(Object.values(store.runs())
    .filter((run) => run.workspaceId === store.workspaceId() && branches().has(run.conversationId))
    .map((run): LiveShape => ({ branch: run.conversationId, id: run.id,
      tools: run.tools.map((tool) => tool.callId), permissions: run.permissions.map((prompt) => prompt.requestId),
      plan: !!run.plan?.length, result: !!run.text }))));
  const history = computed(() => {
    const base = baseHistory();
    const live = new Map<string, LiveShape[]>();
    for (const shape of JSON.parse(branchIds()) as LiveShape[]) {
      const runs = live.get(shape.branch) ?? [];
      runs.push(shape);
      live.set(shape.branch, runs);
    }
    const markersByAnchor = new Map<string, ForkMarker[]>();
    const open = revealed();
    // A descendant can signal attention, but never opens a sibling or inserts a hidden row.
    for (let i = base.rows.length - 1; i >= 0; i--) {
      const row = base.rows[i];
      if (row.kind !== "fork" || row.anchor === null) continue;
      const { id, title } = row.child;
      const runs = live.get(id);
      const nested = markersByAnchor.get(row.key);
      const pending = runs?.some((run) => run.permissions.length) || nested?.some((item) => item.state === "pending");
      const running = runs?.length || nested?.some((item) => item.state === "running");
      const markers = markersByAnchor.get(row.anchor) ?? [];
      markers.push({ id, title, open: open.has(id), state: pending ? "pending" : running ? "running" : "idle" });
      markersByAnchor.set(row.anchor, markers);
    }
    const result: RowDraft[] = [];
    const visibleParents = new Set<string>();
    for (const row of base.rows) {
      const markers = markersByAnchor.get(row.key)?.reverse();
      if (row.kind !== "fork") {
        if (markers) visibleParents.add(row.key);
        const branch = store.conversationId();
        if (branch && row.kind === "message" && row.run && runHasSteps(row.run) &&
            activityExpanded(expandedTools(), row.run.id, false, row.run)) {
          result.push(activityRow(row.run, false, branch, row.dim));
          appendRunSteps(result, row.run, row.run, branch, row.dim);
          result.push({ ...row, run: undefined, ...(markers ? { markers } : {}) });
          continue;
        }
        if (branch && row.kind === "history" && runHasSteps(row.run) &&
            activityExpanded(expandedTools(), row.run.id, false, row.run)) {
          result.push(activityRow(row.run, false, branch, row.dim));
          appendRunSteps(result, row.run, row.run, branch, row.dim);
          result.push({ ...row, includeMeta: false });
          continue;
        }
        result.push(row.kind === "message" && markers ? { ...row, markers } : row);
        continue;
      }
      if (row.anchor !== null && (!open.has(row.child.id) || !visibleParents.has(row.anchor))) continue;
      if (markers) visibleParents.add(row.key);
      const { child, dim } = row;
      const showHistory = expanded().has(child.id);
      result.push({ ...row, markers, expanded: showHistory });
      const activeRuns = live.get(child.id) ?? [];
      const appendRun = (run: PersistedRun | LiveShape) => {
        const saved = "conversationId" in run ? run : undefined;
        const append = (event: ExecutionEvent, item = "") => result.push({
          kind: "execution", key: `execution-${run.id}:${event}:${item}`, event, item,
          branch: child.id, runId: run.id, persisted: saved, dim: !!saved && dim,
        });
        append("agent");
        if (Array.isArray(run.plan) ? run.plan.length : run.plan) append("plan");
        for (const tool of run.tools) append("tool", typeof tool === "string" ? tool : tool.callId);
        if ("permissions" in run) {
          for (const request of run.permissions) append("permission", request);
        }
        if (store.runDiffReady()[run.id]) append("diff");
        if ("result" in run ? run.result : run.text || run.error) append("result");
      };
      if (showHistory) {
        for (const run of store.persistedRunsFor(child.id)) {
          if (run.conversationId !== child.id || activeRuns.some((active) => active.id === run.id)) continue;
          appendRun(run);
        }
      }
      for (const active of activeRuns) appendRun(active);
    }
    return { rows: layoutTracks(result), persistedIds: base.persistedIds };
  });
  const tail = computed(() => buildTailRows(store, expandedTools));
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

export function transcriptBranches(store: FoveaStore, expandedTools: Accessor<Readonly<Record<string, boolean>>> = () => ({})) {
  const expandedBranches = signal<ReadonlySet<string>>(new Set());
  const selections = new Map<string, ReadonlySet<string>>();
  const revealed = signal<ReadonlySet<string>>(new Set());
  const rows = conversationRows(store, expandedBranches, revealed, expandedTools);
  const toggleForks = (key: string) => {
    const next = new Set(revealed());
    if (!next.delete(key)) next.add(key);
    animateLayout("fast");
    revealed.set(next);
    const owner = store.key();
    if (!owner) return;
    if (next.size) selections.set(owner, next);
    else selections.delete(owner);
  };
  const restoreForks = (key: string | null) => {
    revealed.set(key && selections.has(key) ? selections.get(key)! : new Set());
    expandedBranches.set(new Set());
  };
  const toggleBranch = (id: string) => {
    const home = store.workspaceId();
    if (!home) return;
    const next = new Set(expandedBranches());
    const opening = !next.delete(id);
    if (opening) next.add(id);
    animateLayout("fast");
    expandedBranches.set(next);
    if (opening && store.connection() === "online") void store.loadRuns(home, id);
  };
  return { rows, toggleBranch, toggleForks, restoreForks };
}
