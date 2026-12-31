import { selectedStyles, type ChatWidth, type StyleSelection } from "./theme";
import { Storage } from "nsh";
import type { ReadingPosition, StashItem } from "./model";
import { defaultDockLayouts, normalizeDockLayouts, type DockLayoutDocument } from "./runtime/dock";

export type ThemeMode = "system" | "light" | "dark";

export interface CapabilityChoice {
  value: string;
  name: string;
}

export interface CapabilityOption {
  id: string;
  name: string;
  current: string | null;
  values: CapabilityChoice[];
}

export interface CapabilityMode {
  id: string;
  name: string;
  description: string;
}

export interface AgentCapabilityCache {
  current: string | null;
  models: CapabilityChoice[];
  options: CapabilityOption[];
  mode: string | null;
  modes: CapabilityMode[];
  commands: { name: string; description: string; inputHint?: string }[];
}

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
  /** Chosen non-model Agent session config values by conversation key and option id. */
  agentConfigByConversation: Record<string, Record<string, string>>;
  /** Chosen ACP session mode by conversation key. */
  agentModeByConversation: Record<string, string>;
  /** Optional "look here first when you return" notes by conversation key. */
  returnNotes: Record<string, string>;
  /** Last ACP session capabilities per `home::agent`, so chips survive restarts. */
  agentCapabilities: Record<string, AgentCapabilityCache>;
  stash: StashItem[];
  /** Conversation keys (`homeId:conversationId`) the user deferred to Snoozed. */
  snoozed: string[];
  /** Auto-detected Agent discovery keys the user explicitly removed. */
  dismissedAgents: string[];
  /** Reading column width on the conversation transcript. */
  chatWidth: ChatWidth;
  /** Keep machine-only tasks visible under Attention in the sidebar. */
  showMachineActivity: boolean;
  /** Keep project/branch/context metadata under the composer after a thread starts. */
  showComposerContext: boolean;
  notificationsEnabled: boolean;
  /** Desktop sidebar width in pixels. */
  sidebarWidth: number;
  /** Desktop right inspector width in pixels. */
  rightWidth: number;
  /** Height of the workspace explorer pane above the editor, in pixels. */
  workspaceTreeHeight: number;
  gitDiffLayout: "unified" | "split";
  gitIgnoreWhitespace: boolean;
  /** User-editable companion workspace layouts. */
  workspaceLayouts: DockLayoutDocument[];
  activeWorkspaceLayoutId: string;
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
    agentConfigByConversation: {},
    agentModeByConversation: {},
    returnNotes: {},
    agentCapabilities: {},
    stash: [],
    snoozed: [],
    dismissedAgents: [],
    chatWidth: "comfortable",
    showMachineActivity: true,
    showComposerContext: true,
    notificationsEnabled: false,
    sidebarWidth: 236,
    rightWidth: 340,
    workspaceTreeHeight: 240,
    gitDiffLayout: "unified",
    gitIgnoreWhitespace: false,
    workspaceLayouts: defaultDockLayouts(),
    activeWorkspaceLayoutId: "default",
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
      result[key] = {
        index: candidate.index,
        offset: candidate.offset,
        ...(typeof candidate.rowKey === "string" ? { rowKey: candidate.rowKey } : {}),
      };
    }
  }
  return result;
}

function configSelections(value: unknown): Record<string, Record<string, string>> {
  const raw = record<unknown>(value);
  const result: Record<string, Record<string, string>> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const selected: Record<string, string> = {};
    for (const [id, choice] of Object.entries(item as Record<string, unknown>)) {
      if (typeof choice === "string" && choice.length > 0 && choice.length <= 256) {
        selected[id] = choice;
      }
    }
    if (Object.keys(selected).length > 0) result[key] = selected;
  }
  return result;
}

function capabilityChoices(value: unknown): CapabilityChoice[] {
  if (!Array.isArray(value)) return [];
  const choices: CapabilityChoice[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.value === "string" &&
      record.value.length > 0 &&
      typeof record.name === "string"
    ) {
      choices.push({ value: record.value, name: record.name || record.value });
    }
  }
  return choices;
}

function capabilities(value: unknown): Record<string, AgentCapabilityCache> {
  const raw = record<unknown>(value);
  const result: Record<string, AgentCapabilityCache> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const options: CapabilityOption[] = [];
    if (Array.isArray(candidate.options)) {
      for (const option of candidate.options) {
        if (!option || typeof option !== "object") continue;
        const entry = option as Record<string, unknown>;
        if (typeof entry.id !== "string" || entry.id.length === 0) continue;
        options.push({
          id: entry.id,
          name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
          current: typeof entry.current === "string" ? entry.current : null,
          values: capabilityChoices(entry.values),
        });
      }
    }
    const modes: CapabilityMode[] = [];
    if (Array.isArray(candidate.modes)) {
      for (const mode of candidate.modes) {
        if (!mode || typeof mode !== "object") continue;
        const entry = mode as Record<string, unknown>;
        if (typeof entry.id !== "string" || entry.id.length === 0) continue;
        modes.push({
          id: entry.id,
          name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
          description: typeof entry.description === "string" ? entry.description : "",
        });
      }
    }
    const commands: { name: string; description: string; inputHint?: string }[] = [];
    if (Array.isArray(candidate.commands)) {
      for (const command of candidate.commands) {
        if (!command || typeof command !== "object") continue;
        const entry = command as Record<string, unknown>;
        if (typeof entry.name !== "string" || entry.name.length === 0) continue;
        commands.push({
          name: entry.name,
          description: typeof entry.description === "string" ? entry.description : "",
          ...(typeof entry.inputHint === "string" && entry.inputHint ? { inputHint: entry.inputHint } : {}),
        });
      }
    }
    result[key] = {
      current: typeof candidate.current === "string" ? candidate.current : null,
      models: capabilityChoices(candidate.models),
      options,
      mode: typeof candidate.mode === "string" ? candidate.mode : null,
      modes,
      commands,
    };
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
  const agentModeByConversation: Record<string, string> = {};
  for (const [key, value] of Object.entries(record<unknown>(raw.agentModeByConversation))) {
    if (typeof value === "string" && value.length > 0 && value.length <= 128) {
      agentModeByConversation[key] = value;
    }
  }
  const returnNotes: Record<string, string> = {};
  for (const [key, value] of Object.entries(record<unknown>(raw.returnNotes))) {
    if (typeof value === "string" && value.trim().length > 0) {
      returnNotes[key] = value.trim().slice(0, 500);
    }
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
    agentConfigByConversation: configSelections(raw.agentConfigByConversation),
    agentModeByConversation,
    returnNotes,
    agentCapabilities: capabilities(raw.agentCapabilities),
    stash: stash(raw.stash),
    snoozed: Array.isArray(raw.snoozed) ? raw.snoozed.filter((item): item is string => typeof item === "string") : [],
    dismissedAgents: Array.isArray(raw.dismissedAgents)
      ? raw.dismissedAgents.filter((item): item is string => typeof item === "string")
      : [],
    chatWidth:
      raw.chatWidth === "wide" || raw.chatWidth === "full" ? raw.chatWidth : "comfortable",
    showMachineActivity: raw.showMachineActivity !== false,
    showComposerContext: raw.showComposerContext !== false,
    notificationsEnabled: raw.notificationsEnabled === true,
    sidebarWidth:
      typeof raw.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth)
        ? Math.min(340, Math.max(200, Math.round(raw.sidebarWidth)))
        : fallback.sidebarWidth,
    rightWidth:
      typeof raw.rightWidth === "number" && Number.isFinite(raw.rightWidth)
        ? Math.min(560, Math.max(300, Math.round(raw.rightWidth)))
        : fallback.rightWidth,
    workspaceTreeHeight:
      typeof raw.workspaceTreeHeight === "number" && Number.isFinite(raw.workspaceTreeHeight)
        ? Math.min(460, Math.max(120, Math.round(raw.workspaceTreeHeight)))
        : fallback.workspaceTreeHeight,
    gitDiffLayout: raw.gitDiffLayout === "split" ? "split" : "unified",
    gitIgnoreWhitespace: raw.gitIgnoreWhitespace === true,
    workspaceLayouts: normalizeDockLayouts(raw.workspaceLayouts),
    activeWorkspaceLayoutId: (() => {
      const layouts = normalizeDockLayouts(raw.workspaceLayouts);
      return layouts.some((layout) => layout.id === raw.activeWorkspaceLayoutId)
        ? String(raw.activeWorkspaceLayoutId)
        : layouts[0].id;
    })(),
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
let reportError: ((error: unknown) => void) | undefined;

/** Writes coalesce: a burst of typing or scrolling writes once, soon after. */
export function savePrefs(prefs: UiPrefs, onError?: (error: unknown) => void): void {
  queued = prefs;
  reportError = onError;
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const next = queued;
    const notify = reportError;
    queued = null;
    reportError = undefined;
    if (!next) return;
    void Storage.setItem(KEY, serializePrefs(next)).catch((error: unknown) => {
      notify?.(error);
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
