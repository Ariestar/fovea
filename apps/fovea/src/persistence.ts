import { readingWidth, validReadingWidth, selectedStyles, type ChatWidth, type StyleSelection } from "./theme";
import { Storage } from "nsh";
import type { ReadingPosition, StashItem } from "./model";
import type { AttentionHistoryData } from "./attention/types";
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
  lastConversationByWorkspace: Record<string, string>;
  seenCounts: Record<string, number>;
  readingPositions: Record<string, ReadingPosition>;
  /** The Agent chosen for each conversation (and branch draft) key. */
  defaultAgentByWorkspace: Record<string, string>;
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
  /** Conversation keys (`workspaceId:conversationId`) the user deferred to Snoozed. */
  snoozed: string[];
  /** Auto-detected Agent discovery keys the user explicitly removed. */
  dismissedAgents: string[];
  /** Reading column width on the conversation transcript. */
  chatWidth: ChatWidth;
  /** Attention identities deferred by the user until an epoch timestamp. */
  attentionDeferred: Record<string, number>;
  /** Delivered results already read or dismissed by the user. */
  attentionRead: string[];
  /** Bounded local outcome history used to estimate attention cost and preference. */
  attentionHistory: AttentionHistoryData;
  /** Seconds of human attention allotted to one returned batch. */
  attentionBudgetSeconds: number;
  /** Follow selected conversation evidence unless the workspace is pinned. */
  pinnedPanes: string[];
  starredModels: {workspaceId: string; agentId: string; value: string; name: string}[];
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

/** State of a brand-new profile that has never written preferences. */
export function initialPrefs(): UiPrefs {
  return {
    url: "",
    theme: "system",
    styles: selectedStyles(),
    lastConversationByWorkspace: {},
    seenCounts: {},
    readingPositions: {},
    defaultAgentByWorkspace: {},
    agentByConversation: {},
    drafts: {},
    agentConfigByConversation: {},
    agentModeByConversation: {},
    returnNotes: {},
    agentCapabilities: {},
    stash: [],
    snoozed: [],
    dismissedAgents: [],
    chatWidth: readingWidth.initial,
    attentionDeferred: {},
    attentionRead: [],
    attentionHistory: { version: 1, buckets: {} },
    attentionBudgetSeconds: 120,
    pinnedPanes: [],
    starredModels: [],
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

function invalid(field: string): never {
  throw new Error(`Invalid stored preferences: ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(field);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  if (value !== null && typeof value !== "string") invalid(field);
  return value;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(field);
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalid(field);
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((item, index) => stringValue(item, `${field}[${index}]`));
}

function stringRecord(value: unknown, field: string): Record<string, string> {
  const raw = record(value, field);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) {
    result[key] = stringValue(item, `${field}.${key}`);
  }
  return result;
}

function numbers(value: unknown, field: string): Record<string, number> {
  const raw = record(value, field);
  const result: Record<string, number> = {};
  for (const [key, item] of Object.entries(raw)) {
    const count = finiteNumber(item, `${field}.${key}`);
    if (count < 0) invalid(`${field}.${key}`);
    result[key] = count;
  }
  return result;
}

function positions(value: unknown, field: string): Record<string, ReadingPosition> {
  const raw = record(value, field);
  const result: Record<string, ReadingPosition> = {};
  for (const [key, item] of Object.entries(raw)) {
    const candidate = record(item, `${field}.${key}`);
    const index = finiteNumber(candidate.index, `${field}.${key}.index`);
    const offset = finiteNumber(candidate.offset, `${field}.${key}.offset`);
    const rowKey = candidate.rowKey === undefined
      ? undefined
      : stringValue(candidate.rowKey, `${field}.${key}.rowKey`);
    result[key] = rowKey === undefined ? { index, offset } : { index, offset, rowKey };
  }
  return result;
}

function configSelections(value: unknown, field: string): Record<string, Record<string, string>> {
  const raw = record(value, field);
  const result: Record<string, Record<string, string>> = {};
  for (const [key, item] of Object.entries(raw)) {
    const selected = stringRecord(item, `${field}.${key}`);
    if (Object.keys(selected).length > 0) result[key] = selected;
  }
  return result;
}

function capabilityChoices(value: unknown, field: string): CapabilityChoice[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((item, index) => {
    const entry = record(item, `${field}[${index}]`);
    return {
      value: stringValue(entry.value, `${field}[${index}].value`),
      name: stringValue(entry.name, `${field}[${index}].name`),
    };
  });
}

function capabilities(value: unknown, field: string): Record<string, AgentCapabilityCache> {
  const raw = record(value, field);
  const result: Record<string, AgentCapabilityCache> = {};
  for (const [key, item] of Object.entries(raw)) {
    const entry = record(item, `${field}.${key}`);
    if (!Array.isArray(entry.options)) invalid(`${field}.${key}.options`);
    if (!Array.isArray(entry.modes)) invalid(`${field}.${key}.modes`);
    if (!Array.isArray(entry.commands)) invalid(`${field}.${key}.commands`);
    result[key] = {
      current: nullableString(entry.current, `${field}.${key}.current`),
      models: capabilityChoices(entry.models, `${field}.${key}.models`),
      options: entry.options.map((option, index) => {
        const optionField = `${field}.${key}.options[${index}]`;
        const parsed = record(option, optionField);
        return {
          id: stringValue(parsed.id, `${optionField}.id`),
          name: stringValue(parsed.name, `${optionField}.name`),
          current: nullableString(parsed.current, `${optionField}.current`),
          values: capabilityChoices(parsed.values, `${optionField}.values`),
        };
      }),
      mode: nullableString(entry.mode, `${field}.${key}.mode`),
      modes: entry.modes.map((mode, index) => {
        const modeField = `${field}.${key}.modes[${index}]`;
        const parsed = record(mode, modeField);
        return {
          id: stringValue(parsed.id, `${modeField}.id`),
          name: stringValue(parsed.name, `${modeField}.name`),
          description: stringValue(parsed.description, `${modeField}.description`),
        };
      }),
      commands: entry.commands.map((command, index) => {
        const commandField = `${field}.${key}.commands[${index}]`;
        const parsed = record(command, commandField);
        return {
          name: stringValue(parsed.name, `${commandField}.name`),
          description: stringValue(parsed.description, `${commandField}.description`),
          ...(parsed.inputHint === undefined
            ? {}
            : { inputHint: stringValue(parsed.inputHint, `${commandField}.inputHint`) }),
        };
      }),
    };
  }
  return result;
}

function stash(value: unknown, field: string): StashItem[] {
  if (!Array.isArray(value)) invalid(field);
  if (value.length > MAX_STASH) invalid(field);
  return value.map((item, index) => {
    const itemField = `${field}[${index}]`;
    const candidate = record(item, itemField);
    return {
      id: stringValue(candidate.id, `${itemField}.id`),
      text: stringValue(candidate.text, `${itemField}.text`),
      at: finiteNumber(candidate.at, `${itemField}.at`),
      source: stringValue(candidate.source, `${itemField}.source`),
    };
  });
}

function themeValue(value: unknown): ThemeMode {
  if (value === "light" || value === "dark" || value === "system") return value;
  invalid("theme");
}

function chatWidthValue(value: unknown): ChatWidth {
  if (validReadingWidth(value)) return value;
  // Convert saved presets to their original point widths before the next save.
  if (value === "comfortable") return 800;
  if (value === "wide") return 1040;
  if (value === "full") return 1400;
  invalid("chatWidth");
}

function stylesValue(value: unknown): StyleSelection {
  const raw = record(value, "styles");
  return selectedStyles({
    light: stringValue(raw.light, "styles.light"),
    dark: stringValue(raw.dark, "styles.dark"),
  });
}

function attentionHistoryValue(value: unknown): AttentionHistoryData {
  const raw = record(value, "attentionHistory");
  if (raw.version !== 1) invalid("attentionHistory.version");
  const bucketRecords = record(raw.buckets, "attentionHistory.buckets");
  const buckets: AttentionHistoryData["buckets"] = {};
  for (const [key, value] of Object.entries(bucketRecords)) {
    const bucket = record(value, `attentionHistory.buckets.${key}`);
    const handled = dimension(bucket.handled, "attentionHistory.handled", 0, 100_000);
    const deferred = dimension(bucket.deferred, "attentionHistory.deferred", 0, 100_000);
    const seconds = finiteNumber(bucket.seconds, "attentionHistory.seconds");
    const samples = dimension(bucket.samples, "attentionHistory.samples", 0, 100_000);
    if (!key || seconds < 0 || samples < 0) invalid("attentionHistory.bucket");
    buckets[key] = { handled, deferred, seconds, samples };
  }
  return { version: 1, buckets };
}

function dimension(value: unknown, field: string, min: number, max: number): number {
  const parsed = finiteNumber(value, field);
  if (parsed < min || parsed > max) invalid(field);
  return Math.round(parsed);
}

/** Reads persisted preferences strictly. Missing or malformed data is an error, never a substitute profile. */
export function parsePrefs(text: string): UiPrefs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid stored preferences JSON: ${String(error)}`);
  }
  const raw = record(parsed, "root");
  const starredModels: UiPrefs["starredModels"] = [];
  if (raw.starredModels !== undefined) {
    if (!Array.isArray(raw.starredModels)) invalid("starredModels");
    for (const item of raw.starredModels) {
      const star = record(item, "starredModels");
      starredModels.push({workspaceId: stringValue(star.workspaceId,"workspaceId"), agentId: stringValue(star.agentId,"agentId"),
        value: stringValue(star.value,"value"), name: stringValue(star.name,"name")});
    }
  }
  const layouts = normalizeDockLayouts(raw.workspaceLayouts);
  if (!Array.isArray(raw.workspaceLayouts) || raw.workspaceLayouts.length === 0 || layouts.length !== raw.workspaceLayouts.length) {
    invalid("workspaceLayouts");
  }
  const activeWorkspaceLayoutId = stringValue(raw.activeWorkspaceLayoutId, "activeWorkspaceLayoutId");
  if (!layouts.some((layout) => layout.id === activeWorkspaceLayoutId)) {
    invalid("activeWorkspaceLayoutId");
  }
  if (raw.gitDiffLayout !== "unified" && raw.gitDiffLayout !== "split") invalid("gitDiffLayout");
  return {
    url: stringValue(raw.url, "url"),
    theme: themeValue(raw.theme),
    styles: stylesValue(raw.styles),
    lastConversationByWorkspace: stringRecord(raw.lastConversationByWorkspace === undefined ? raw.lastConversationByHome : raw.lastConversationByWorkspace, "lastConversationByWorkspace"),
    seenCounts: numbers(raw.seenCounts, "seenCounts"),
    readingPositions: positions(raw.readingPositions, "readingPositions"),
    defaultAgentByWorkspace: raw.defaultAgentByWorkspace === undefined ? {} : stringRecord(raw.defaultAgentByWorkspace, "defaultAgentByWorkspace"),
    agentByConversation: stringRecord(raw.agentByConversation, "agentByConversation"),
    drafts: stringRecord(raw.drafts, "drafts"),
    agentConfigByConversation: configSelections(raw.agentConfigByConversation, "agentConfigByConversation"),
    agentModeByConversation: stringRecord(raw.agentModeByConversation, "agentModeByConversation"),
    returnNotes: stringRecord(raw.returnNotes, "returnNotes"),
    agentCapabilities: capabilities(raw.agentCapabilities, "agentCapabilities"),
    stash: stash(raw.stash, "stash"),
    snoozed: stringArray(raw.snoozed, "snoozed"),
    dismissedAgents: stringArray(raw.dismissedAgents, "dismissedAgents"),
    chatWidth: chatWidthValue(raw.chatWidth),
    attentionDeferred: raw.attentionDeferred === undefined ? {} : numbers(raw.attentionDeferred, "attentionDeferred"),
    attentionRead: raw.attentionRead === undefined ? [] : stringArray(raw.attentionRead, "attentionRead"),
    attentionHistory: raw.attentionHistory === undefined
      ? { version: 1, buckets: {} }
      : attentionHistoryValue(raw.attentionHistory),
    attentionBudgetSeconds: raw.attentionBudgetSeconds === undefined
      ? 120
      : dimension(raw.attentionBudgetSeconds, "attentionBudgetSeconds", 30, 600),
    starredModels,
    pinnedPanes: raw.pinnedPanes === undefined
      ? (raw.rightFollow === false ? [`${activeWorkspaceLayoutId}:dock-main`] : [])
      : stringArray(raw.pinnedPanes, "pinnedPanes"),
    showComposerContext: booleanValue(raw.showComposerContext, "showComposerContext"),
    notificationsEnabled: booleanValue(raw.notificationsEnabled, "notificationsEnabled"),
    sidebarWidth: dimension(raw.sidebarWidth, "sidebarWidth", 200, 340),
    rightWidth: dimension(raw.rightWidth, "rightWidth", 300, 560),
    workspaceTreeHeight: dimension(raw.workspaceTreeHeight, "workspaceTreeHeight", 120, 460),
    gitDiffLayout: raw.gitDiffLayout,
    gitIgnoreWhitespace: booleanValue(raw.gitIgnoreWhitespace, "gitIgnoreWhitespace"),
    workspaceLayouts: layouts,
    activeWorkspaceLayoutId,
  };
}

export function serializePrefs(prefs: UiPrefs): string {
  // Connection credentials (url/token) live in memory only, never on disk.
  return JSON.stringify({ ...prefs, url: "", stash: prefs.stash.slice(0, MAX_STASH) });
}

export async function loadPrefs(): Promise<UiPrefs> {
  const stored = await Storage.getItem(KEY);
  return stored === null ? initialPrefs() : parsePrefs(stored);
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
  await Storage.setItem(KEY, serializePrefs(prefs));
}

export function stashItem(id: string, text: string, source: string): StashItem {
  return { id, text, at: Date.now(), source };
}
