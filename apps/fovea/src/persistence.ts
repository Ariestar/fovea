import { selectedStyles, type StyleSelection } from "./theme";
import { Storage } from "nsh";
import type { ReadingPosition, StashItem } from "./model";

export type ThemeMode = "system" | "light" | "dark";

export interface UiPrefs {
  url: string;
  theme: ThemeMode;
  styles: StyleSelection;
  lastHomeId: string | null;
  lastConversationByHome: Record<string, string>;
  seenCounts: Record<string, number>;
  readingPositions: Record<string, ReadingPosition>;
  /** Legacy per-Home choice; kept so old storage parses and acts as a fallback. */
  agentByHome: Record<string, string | null>;
  /** The Agent chosen for each conversation (and branch draft) key. */
  agentByConversation: Record<string, string>;
  drafts: Record<string, string>;
  stash: StashItem[];
  /** Conversation keys (`homeId:conversationId`) the user deferred to Snoozed. */
  snoozed: string[];
}

const KEY = "fovea.ui.v1";
const MAX_STASH = 100;

export function defaultPrefs(): UiPrefs {
  return {
    url: "",
    theme: "system",
    styles: selectedStyles(),
    lastHomeId: null,
    lastConversationByHome: {},
    seenCounts: {},
    readingPositions: {},
    agentByHome: {},
    agentByConversation: {},
    drafts: {},
    stash: [],
    snoozed: [],
  };
}

function record<T>(value: unknown): Record<string, T> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};
}

function numbers(value: unknown): Record<string, number> {
  const raw = record<unknown>(value);
  const result: Record<string, number> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) result[key] = item;
  }
  return result;
}

function positions(value: unknown): Record<string, ReadingPosition> {
  const raw = record<unknown>(value);
  const result: Record<string, ReadingPosition> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.index === "number" && typeof candidate.offset === "number") {
      result[key] = { index: candidate.index, offset: candidate.offset };
    }
  }
  return result;
}

function stash(value: unknown): StashItem[] {
  if (!Array.isArray(value)) return [];
  const items: StashItem[] = [];
  for (const item of value.slice(0, MAX_STASH)) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.id !== "string" || typeof candidate.text !== "string") continue;
    items.push({
      id: candidate.id,
      text: candidate.text,
      at: typeof candidate.at === "number" ? candidate.at : 0,
      source: typeof candidate.source === "string" ? candidate.source : "本机",
    });
  }
  return items;
}

export function parsePrefs(text: string | null | undefined): UiPrefs {
  const fallback = defaultPrefs();
  if (!text) return fallback;
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return fallback;
    raw = parsed as Record<string, unknown>;
  } catch {
    return fallback;
  }
  const theme =
    raw.theme === "light" || raw.theme === "dark" || raw.theme === "system"
      ? raw.theme
      : fallback.theme;
  const agents = record<string | null>(raw.agentByHome);
  const agentByHome: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(agents)) {
    if (value === null || typeof value === "string") agentByHome[key] = value;
  }
  const agentByConversation: Record<string, string> = {};
  for (const [key, value] of Object.entries(record<unknown>(raw.agentByConversation))) {
    if (typeof value === "string" && value.length > 0) agentByConversation[key] = value;
  }
  const drafts: Record<string, string> = {};
  for (const [key, value] of Object.entries(record<unknown>(raw.drafts))) {
    if (typeof value === "string" && value.length > 0) drafts[key] = value;
  }
  const lastConversationByHome: Record<string, string> = {};
  for (const [key, value] of Object.entries(record<unknown>(raw.lastConversationByHome))) {
    if (typeof value === "string") lastConversationByHome[key] = value;
  }
  return {
    url: typeof raw.url === "string" ? raw.url : "",
    theme,
    styles: selectedStyles(record<string>(raw.styles)),
    lastHomeId: typeof raw.lastHomeId === "string" ? raw.lastHomeId : null,
    lastConversationByHome,
    seenCounts: numbers(raw.seenCounts),
    readingPositions: positions(raw.readingPositions),
    agentByHome,
    agentByConversation,
    drafts,
    stash: stash(raw.stash),
    snoozed: Array.isArray(raw.snoozed) ? raw.snoozed.filter((item): item is string => typeof item === "string") : [],
  };
}

export function serializePrefs(prefs: UiPrefs): string {
  // Connection credentials (url/token) live in memory only, never on disk.
  return JSON.stringify({ ...prefs, url: "", stash: prefs.stash.slice(0, MAX_STASH) });
}

export async function loadPrefs(): Promise<UiPrefs> {
  try {
    return parsePrefs(await Storage.getItem(KEY));
  } catch {
    return defaultPrefs();
  }
}

let saveTimer: number | undefined;
let queued: UiPrefs | null = null;

/** Writes coalesce: a burst of typing or scrolling writes once, soon after. */
export function savePrefs(prefs: UiPrefs): void {
  queued = prefs;
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const next = queued;
    queued = null;
    if (!next) return;
    void Storage.setItem(KEY, serializePrefs(next)).catch(() => {
      // Storage is a convenience here; a full or blocked store must not break the app.
    });
  }, 250) as unknown as number;
}

/** Tests and teardown: write now instead of on the next tick. */
export async function flushPrefs(prefs: UiPrefs): Promise<void> {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  queued = null;
  try {
    await Storage.setItem(KEY, serializePrefs(prefs));
  } catch {
    // See savePrefs.
  }
}

export function stashItem(id: string, text: string, source: string): StashItem {
  return { id, text, at: Date.now(), source };
}
