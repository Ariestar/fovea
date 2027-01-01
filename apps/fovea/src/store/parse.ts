import {
  toAgent,
  toHome,
  toProject,
  toConversation,
} from "../model";
import type {
  AgentInfo,
  Conversation,
  HomeInfo,
  PermissionPrompt,
  ProjectInfo,
  Run,
} from "../model";
import type { DetectedAgent, AgentProbe, AgentIntegrations } from "./types";
import { asNonEmptyString, asRecord } from "../validation";

export function parseHomes(raw: unknown): HomeInfo[] {
  return Array.isArray(raw)
    ? raw.map(toHome).filter((home): home is HomeInfo => home !== null)
    : [];
}

export function parseAgents(raw: unknown, homeId: string): AgentInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(toAgent)
    .filter((agent): agent is AgentInfo => agent !== null && agent.homeId === homeId);
}

export function parseProjects(raw: unknown): ProjectInfo[] {
  return Array.isArray(raw)
    ? raw.map(toProject).filter((project): project is ProjectInfo => project !== null)
    : [];
}

export function parseConversations(raw: unknown): Conversation[] {
  return Array.isArray(raw)
    ? raw
        .map(toConversation)
        .filter((conversation): conversation is Conversation => conversation !== null)
    : [];
}

export function dropAnsweredPermissions(prompts: PermissionPrompt[]): PermissionPrompt[] {
  return prompts.some((prompt) => prompt.busy)
    ? prompts.filter((prompt) => !prompt.busy)
    : prompts;
}
export function draftSlotKey(
  homeId: string,
  parentId: string,
  contextIds: readonly string[],
): string {
  if (contextIds.length === 0) return `${homeId}:~draft:${parentId}`;
  return `${homeId}:~draft:${parentId}:${contextIds.map((id) => encodeURIComponent(id)).join(",")}`;
}
export function parseDetectedAgents(raw: unknown): DetectedAgent[] {
  if (!Array.isArray(raw)) return [];
  const found: DetectedAgent[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    if (!record) throw new Error("Invalid detected agent");
    const id = asNonEmptyString(record.id);
    const name = asNonEmptyString(record.name);
    const executable = asNonEmptyString(record.executable);
    const rawArgs = record.args ?? [];
    if (!id || !name || !executable || !Array.isArray(rawArgs) ||
        rawArgs.some((arg) => typeof arg !== "string")) {
      throw new Error("Invalid detected agent");
    }
    found.push({ id, name, executable, args: rawArgs as string[] });
  }
  return found;
}

export function toAgentProbe(raw: unknown, agentId: string): AgentProbe {
  const record = asRecord(raw);
  if (!record || record.agentId !== agentId) throw new Error("Invalid agent probe");
  const executable = asNonEmptyString(record.executable);
  if (!executable || typeof record.exists !== "boolean" || typeof record.ok !== "boolean") {
    throw new Error("Invalid agent probe");
  }
  for (const key of ["version", "detail"]) {
    if (record[key] !== null && typeof record[key] !== "string") throw new Error("Invalid agent probe");
  }
  return {
    agentId,
    executable,
    exists: record.exists,
    ok: record.ok,
    version: record.version as string | null,
    detail: record.detail as string | null,
  };
}

export function toAgentIntegrations(raw: unknown, agentId: string): AgentIntegrations {
  const record = asRecord(raw);
  if (!record || record.agentId !== agentId) throw new Error("Integration response agent mismatch");
  const names = (value: unknown) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error("Invalid integration names");
    return value as string[];
  };
  const catalog = (field: string) => {
    const items = record[field];
    if (items === undefined) return [];
    if (!Array.isArray(items)) throw new Error("Invalid agent catalog");
    return items.map((item) => {
      if (!item || typeof item.name !== "string") throw new Error("Invalid catalog item");
      return item as Record<string, unknown> & { name: string };
    });
  };
  return {
    agentId,
    commands: catalog("commands").map((item) => ({ name: item.name.replace(/^\//, ""), description: typeof item.description === "string" ? item.description : "" })),
    models: catalog("models").flatMap(({ name, value }) => typeof value === "string" ? [{ name, value }] : []),
    modes: catalog("modes").flatMap(({ name, id, description }) => typeof id === "string" ? [{ name, id, description: typeof description === "string" ? description : "" }] : []),
    adapter: typeof record.adapter === "string" && record.adapter.length > 0 ? record.adapter : null,
    mcpServers: names(record.mcpServers),
    skills: names(record.skills),
    detail: null,
  };
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function titleOfRun(run: Run): string {
  const line = run.userText.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 24 ? `${line.slice(0, 23)}…` : line || run.agentName;
}
