import { batch, signal } from "nsh";
import type { AgentCapabilityCache } from "../persistence";
import type { AgentCommand, AgentModelConfig } from "../store/types";
import type { WorkspaceScope } from "./scope";

/** Session-declared capabilities are isolated by Home, conversation, Agent and scope. */
export interface CapabilityScope extends WorkspaceScope {
  homeId: string;
  conversationId: string | null;
  agentId: string;
}

export function capabilityScopeKey(scope: CapabilityScope): string {
  return [
    "session",
    scope.homeId,
    scope.conversationId ?? "",
    scope.agentId,
    scope.projectId ?? "",
    scope.worktreePath ?? "",
    scope.worktreeBranch ?? "",
    scope.workspaceGeneration === null ? "" : String(scope.workspaceGeneration),
  ]
    .map((part) => encodeURIComponent(part))
    .join("::");
}

function keyParts(key: string): string[] | null {
  const parts = key.split("::");
  if (parts.length !== 8 || parts[0] !== "session") return null;
  return parts.map((part, index) => (index === 0 ? part : decodeURIComponent(part)));
}

export function capabilityKeyTargetsAgent(
  key: string,
  homeId: string,
  agentId: string,
): boolean {
  const parts = keyParts(key);
  return parts !== null && parts[1] === homeId && parts[3] === agentId;
}

export function capabilityKeyTargetsSession(
  key: string,
  homeId: string,
  conversationId: string,
  agentId?: string,
): boolean {
  const parts = keyParts(key);
  return (
    parts !== null &&
    parts[1] === homeId &&
    parts[2] === conversationId &&
    (agentId === undefined || parts[3] === agentId)
  );
}

function configFromCache(cache: AgentCapabilityCache): AgentModelConfig | null {
  if (
    cache.current === null &&
    cache.mode === null &&
    cache.models.length === 0 &&
    cache.options.length === 0 &&
    cache.modes.length === 0
  ) {
    return null;
  }
  return {
    current: cache.current,
    models: cache.models.map((choice) => ({ value: choice.value, name: choice.name })),
    options: cache.options.map((option) => ({
      id: option.id,
      name: option.name,
      current: option.current,
      values: option.values.map((choice) => ({
        value: choice.value,
        name: choice.name,
      })),
    })),
    mode: cache.mode,
    modes: cache.modes.map((mode) => ({
      id: mode.id,
      name: mode.name,
      description: mode.description,
    })),
  };
}

/** Owns ACP capabilities advertised by each concrete session/scope. */
export class CapabilityRuntime {
  readonly configs = signal<Record<string, AgentModelConfig>>({});
  readonly commands = signal<Record<string, AgentCommand[]>>({});

  constructor(cache: Record<string, AgentCapabilityCache> = {}) {
    const configs: Record<string, AgentModelConfig> = {};
    const commands: Record<string, AgentCommand[]> = {};
    for (const [key, entry] of Object.entries(cache)) {
      const config = configFromCache(entry);
      if (config) configs[key] = config;
      if (entry.commands.length > 0) {
        commands[key] = entry.commands.map((command) => ({
          name: command.name,
          description: command.description,
        }));
      }
    }
    this.configs.set(configs);
    this.commands.set(commands);
  }

  configFor(key: string | null): AgentModelConfig | null {
    return key ? this.configs()[key] ?? null : null;
  }

  commandsFor(key: string | null): AgentCommand[] {
    return key ? this.commands()[key] ?? [] : [];
  }

  setConfig(key: string, config: AgentModelConfig): void {
    this.configs.update((all) => ({ ...all, [key]: config }));
  }

  setCommands(key: string, commands: AgentCommand[]): void {
    this.commands.update((all) => ({
      ...all,
      [key]: commands.map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.inputHint ? { inputHint: command.inputHint } : {}),
      })),
    }));
  }

  /** Draft fallback: most recently written declaration for this Home/Agent. */
  latestConfigForAgent(homeId: string, agentId: string): AgentModelConfig | null {
    const configs = this.configs();
    const keys = Object.keys(configs).filter((key) =>
      capabilityKeyTargetsAgent(key, homeId, agentId),
    );
    const key = keys[keys.length - 1];
    return key ? configs[key] ?? null : null;
  }

  latestCommandsForAgent(homeId: string, agentId: string): AgentCommand[] {
    const commands = this.commands();
    const keys = Object.keys(commands).filter((key) =>
      capabilityKeyTargetsAgent(key, homeId, agentId),
    );
    const key = keys[keys.length - 1];
    return key ? commands[key] ?? [] : [];
  }

  deleteAgent(homeId: string, agentId: string): void {
    this.deleteWhere((key) => capabilityKeyTargetsAgent(key, homeId, agentId));
  }

  deleteSession(homeId: string, conversationId: string, agentId: string): void {
    this.deleteWhere((key) =>
      capabilityKeyTargetsSession(key, homeId, conversationId, agentId),
    );
  }

  private deleteWhere(match: (key: string) => boolean): void {
    const nextConfigs: Record<string, AgentModelConfig> = {};
    for (const [key, config] of Object.entries(this.configs())) {
      if (!match(key)) nextConfigs[key] = config;
    }
    const nextCommands: Record<string, AgentCommand[]> = {};
    for (const [key, commands] of Object.entries(this.commands())) {
      if (!match(key)) nextCommands[key] = commands;
    }
    batch(() => {
      this.configs.set(nextConfigs);
      this.commands.set(nextCommands);
    });
  }

  toCache(): Record<string, AgentCapabilityCache> {
    const cache: Record<string, AgentCapabilityCache> = {};
    const configs = this.configs();
    const commands = this.commands();
    const keys = new Set([...Object.keys(configs), ...Object.keys(commands)]);
    for (const key of keys) {
      const config = configs[key];
      const list = commands[key] ?? [];
      if (!config && list.length === 0) continue;
      cache[key] = {
        current: config?.current ?? null,
        models: (config?.models ?? []).map((choice) => ({
          value: choice.value,
          name: choice.name,
        })),
        options: (config?.options ?? []).map((option) => ({
          id: option.id,
          name: option.name,
          current: option.current,
          values: option.values.map((choice) => ({
            value: choice.value,
            name: choice.name,
          })),
        })),
        mode: config?.mode ?? null,
        modes: (config?.modes ?? []).map((mode) => ({
          id: mode.id,
          name: mode.name,
          description: mode.description,
        })),
        commands: list.map((command) => ({
          name: command.name,
          description: command.description,
          ...(command.inputHint ? { inputHint: command.inputHint } : {}),
        })),
      };
    }
    return cache;
  }
}
