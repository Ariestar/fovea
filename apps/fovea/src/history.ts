import { toMessage, toPersistedRun } from "./model";
import type { ChatMessage, PersistedRun } from "./model";
import { asCount, asNonEmptyString, asRecord } from "./validation";

/** Cursor state for one conversation's message or run history. */
export interface HistoryCursorState {
  /** Cursor for the next older page; null when no older page exists. */
  before: string | null;
  hasMore: boolean;
  loading: boolean;
}

/** Normalized `messages.list` / `runs.list` response. */
export interface RawHistoryPage {
  items: unknown[];
  before: string | null;
  hasMore: boolean;
}

export interface MessageContentRef {
  kind: "message";
  messageId: string;
  totalChars: number;
  chunkChars: number;
}

export interface RunContentRef {
  kind: "run";
  runId: string;
  totalChars: number;
  chunkChars: number;
}

export interface TextChunkResponse {
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
}

export interface ParsedMessageItem {
  message: ChatMessage;
  contentRef: MessageContentRef | null;
}

export interface ParsedRunItem {
  run: PersistedRun;
  contentRef: RunContentRef | null;
}

export function parseHistoryPage(raw: unknown): RawHistoryPage {
  const record = asRecord(raw);
  if (!record || !Array.isArray(record.items)) {
    throw new Error("Invalid history page: items must be an array");
  }
  if (record.before !== null && typeof record.before !== "string") {
    throw new Error("Invalid history page: before must be a string or null");
  }
  if (typeof record.hasMore !== "boolean") {
    throw new Error("Invalid history page: hasMore must be a boolean");
  }
  if (record.hasMore && record.before === null) {
    throw new Error("Invalid history page: hasMore requires before");
  }
  return {
    items: record.items,
    before: record.before,
    hasMore: record.hasMore,
  };
}

function parseMessageContentRef(value: unknown): MessageContentRef | null {
  const record = asRecord(value);
  if (!record || record.kind !== "message") return null;
  const messageId = asNonEmptyString(record.messageId);
  const totalChars = asCount(record.totalChars);
  const chunkChars = asCount(record.chunkChars);
  if (!messageId || totalChars === null || chunkChars === null || chunkChars === 0) return null;
  return {
    kind: "message",
    messageId,
    totalChars,
    chunkChars,
  };
}

export function parseMessageItem(value: unknown): ParsedMessageItem | null {
  const message = toMessage(value);
  if (!message) return null;
  const contentRef = parseMessageContentRef(asRecord(asRecord(value)?.contentRef));
  return { message, contentRef };
}

function parseRunContentRef(value: unknown): RunContentRef | null {
  const record = asRecord(value);
  if (!record || record.kind !== "run") return null;
  const runId = asNonEmptyString(record.runId);
  const totalChars = asCount(record.totalChars);
  const chunkChars = asCount(record.chunkChars);
  if (!runId || totalChars === null || chunkChars === null || chunkChars === 0) return null;
  return {
    kind: "run",
    runId,
    totalChars,
    chunkChars,
  };
}

export function parseRunItem(value: unknown): ParsedRunItem | null {
  const run = toPersistedRun(value);
  if (!run) return null;
  const contentRef = parseRunContentRef(asRecord(asRecord(value)?.contentRef));
  return { run, contentRef };
}

export function parseTextChunk(raw: unknown): TextChunkResponse | null {
  const record = asRecord(raw);
  if (!record || typeof record.text !== "string") return null;
  const offset = asCount(record.offset);
  const totalChars = asCount(record.totalChars);
  if (offset === null || totalChars === null) return null;
  let nextOffset: number | null = null;
  if (record.nextOffset !== null && record.nextOffset !== undefined) {
    const parsed = asCount(record.nextOffset);
    if (parsed === null || parsed <= offset) return null;
    nextOffset = parsed;
  }
  return { text: record.text, offset, nextOffset, totalChars };
}

export function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

/** Prepends an older page, dropping any boundary entries already loaded. */
export function prependOlder<T extends { id: string }>(
  older: readonly T[],
  current: readonly T[],
): T[] {
  const seen = new Set(current.map((item) => item.id));
  const prefix: T[] = [];
  for (const item of older) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    prefix.push(item);
  }
  return [...prefix, ...current];
}

/**
 * Merges a freshly loaded newest page into already loaded history. When the
 * newest page overlaps the loaded tail, the older prefix is preserved;
 * otherwise the latest page replaces stale history (never leaves a silent gap).
 */
export function mergeLatestById<T extends { id: string }>(
  existing: readonly T[],
  latest: readonly T[],
): { items: T[]; preservedOlder: boolean } {
  if (existing.length === 0) return { items: [...latest], preservedOlder: false };
  if (latest.length === 0) return { items: [], preservedOlder: false };
  const latestIds = new Set(latest.map((item) => item.id));
  let firstOverlap = -1;
  for (let index = 0; index < existing.length; index += 1) {
    if (latestIds.has(existing[index].id)) {
      firstOverlap = index;
      break;
    }
  }
  if (firstOverlap <= 0) return { items: [...latest], preservedOlder: false };
  const prefix = existing.slice(0, firstOverlap);
  return { items: dedupeById([...prefix, ...latest]), preservedOlder: true };
}
