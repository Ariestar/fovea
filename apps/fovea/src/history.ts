import { toMessage, toPersistedRun } from "./model";
import type { ChatMessage, PersistedRun } from "./model";

/** Cursor state for one conversation's message or run history. */
export interface HistoryCursorState {
  /** Cursor for the next older page; null when no older page exists. */
  before: string | null;
  hasMore: boolean;
  loading: boolean;
}

/** Normalized `messages.list` / `runs.list` response. Legacy daemons return an array. */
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseHistoryPage(raw: unknown): RawHistoryPage {
  if (Array.isArray(raw)) {
    return { items: raw, before: null, hasMore: false };
  }
  const record = asRecord(raw);
  if (!record || !Array.isArray(record.items)) {
    return { items: [], before: null, hasMore: false };
  }
  const before = asString(record.before);
  return {
    items: record.items,
    before,
    hasMore: record.hasMore === true && before !== null,
  };
}

function parseMessageContentRef(
  value: unknown,
  fallbackId: string,
): MessageContentRef | null {
  const record = asRecord(value);
  if (!record || record.kind !== "message") return null;
  const totalChars = asCount(record.totalChars);
  const chunkChars = asCount(record.chunkChars);
  if (totalChars === null || chunkChars === null || chunkChars === 0) return null;
  return {
    kind: "message",
    messageId: asString(record.messageId) ?? fallbackId,
    totalChars,
    chunkChars,
  };
}

export function parseMessageItem(value: unknown): ParsedMessageItem | null {
  const message = toMessage(value);
  if (!message) return null;
  const contentRef = parseMessageContentRef(asRecord(asRecord(value)?.contentRef), message.id);
  return { message, contentRef };
}

function parseRunContentRef(value: unknown, fallbackId: string): RunContentRef | null {
  const record = asRecord(value);
  if (!record || record.kind !== "run") return null;
  const totalChars = asCount(record.totalChars);
  const chunkChars = asCount(record.chunkChars);
  if (totalChars === null || chunkChars === null || chunkChars === 0) return null;
  return {
    kind: "run",
    runId: asString(record.runId) ?? fallbackId,
    totalChars,
    chunkChars,
  };
}

export function parseRunItem(value: unknown): ParsedRunItem | null {
  const run = toPersistedRun(value);
  if (!run) return null;
  const contentRef = parseRunContentRef(asRecord(asRecord(value)?.contentRef), run.id);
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
