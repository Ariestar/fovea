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

export function parseHomes(raw: unknown): HomeInfo[] {
  return Array.isArray(raw)
    ? raw.map(toHome).filter((home): home is HomeInfo => home !== null)
    : [];
}

export function parseAgents(raw: unknown, homeId: string): AgentInfo[] {
  return Array.isArray(raw)
    ? raw
        .map(toAgent)
        .filter((agent): agent is AgentInfo => agent !== null)
        .filter((agent) => !agent.homeId || agent.homeId === homeId)
    : [];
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
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id === "string" &&
      record.id.length > 0 &&
      typeof record.name === "string" &&
      typeof record.executable === "string" &&
      record.executable.length > 0
    ) {
      const args = Array.isArray(record.args)
        ? record.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      found.push({
        id: record.id,
        name: record.name,
        executable: record.executable,
        args,
      });
    }
  }
  return found;
}

export function toAgentProbe(raw: unknown, agentId: string): AgentProbe {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  return {
    agentId: text(record.agentId) ?? agentId,
    executable: text(record.executable) ?? "",
    exists: record.exists === true,
    ok: record.ok === true,
    version: text(record.version),
    detail: text(record.detail),
  };
}

export function toAgentIntegrations(raw: unknown, agentId: string): AgentIntegrations {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (record.agentId !== agentId) throw new Error("Integration response agent mismatch");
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
