import { signal } from "nsh";
import type { PromptRequest } from "../protocol";
import type { QueuedPrompt, QueuedPromptTarget } from "../store/types";

export function buildPromptRequest(
  id: string,
  target: QueuedPromptTarget,
  text: string,
): PromptRequest {
  return {
    type: "prompt",
    id,
    homeId: target.homeId,
    conversationId: target.conversationId,
    agentId: target.agentId,
    text,
    ...(target.permissionMode !== null
      ? { permissionMode: target.permissionMode }
      : {}),
    ...(target.model !== null ? { model: target.model } : {}),
    ...(target.config.length > 0
      ? { config: target.config.map((value) => ({ ...value })) }
      : {}),
    ...(target.mode !== null ? { mode: target.mode } : {}),
    ...(target.workspaceGeneration !== null
      ? { workspaceGeneration: target.workspaceGeneration }
      : {}),
  };
}

function configSignature(
  config: readonly { id: string; value: string }[],
): string {
  return config.map((item) => `${item.id}=${item.value}`).join(",");
}

/** Names the first frozen target field that drifted, or null when unchanged. */
export function diffPromptTarget(
  frozen: QueuedPromptTarget,
  current: QueuedPromptTarget,
): string | null {
  const fields = [
    "homeId",
    "conversationId",
    "agentId",
    "permissionMode",
    "model",
    "mode",
    "workspaceGeneration",
    "projectId",
    "worktreePath",
    "worktreeBranch",
  ] as const;
  for (const field of fields) {
    if ((frozen[field] ?? null) !== (current[field] ?? null)) return field;
  }
  if (configSignature(frozen.config) !== configSignature(current.config)) {
    return "config";
  }
  return null;
}

export function createQueuedPrompt(
  id: string,
  text: string,
  target: QueuedPromptTarget,
): QueuedPrompt {
  return {
    id,
    text,
    target: { ...target, config: target.config.map((value) => ({ ...value })) },
    paused: false,
    pausedReason: null,
  };
}

/** Conversation queues owned by the execution runtime, independent of UI focus. */
export class PromptQueueRuntime {
  readonly queued = signal<Record<string, QueuedPrompt[]>>({});

  items(key: string): QueuedPrompt[] {
    return this.queued()[key] ?? [];
  }

  all(): { key: string; item: QueuedPrompt }[] {
    const entries: { key: string; item: QueuedPrompt }[] = [];
    for (const [key, items] of Object.entries(this.queued())) {
      for (const item of items) entries.push({ key, item });
    }
    return entries;
  }

  find(id: string): { key: string; item: QueuedPrompt } | null {
    for (const [key, items] of Object.entries(this.queued())) {
      const item = items.find((entry) => entry.id === id);
      if (item) return { key, item };
    }
    return null;
  }

  enqueue(key: string, item: QueuedPrompt): void {
    this.queued.update((all) => ({
      ...all,
      [key]: [...(all[key] ?? []), item],
    }));
  }

  prepend(key: string, item: QueuedPrompt): void {
    this.queued.update((all) => ({
      ...all,
      [key]: [item, ...(all[key] ?? [])],
    }));
  }

  first(key: string): QueuedPrompt | null {
    return this.queued()[key]?.[0] ?? null;
  }

  remove(id: string): { key: string; item: QueuedPrompt } | null {
    const found = this.find(id);
    if (!found) return null;
    this.queued.update((all) => {
      const updated: Record<string, QueuedPrompt[]> = {};
      for (const [key, items] of Object.entries(all)) {
        const rest = items.filter((item) => item.id !== id);
        if (rest.length > 0) updated[key] = rest;
      }
      return updated;
    });
    return found;
  }

  pause(id: string, reason: string): void {
    this.queued.update((all) => {
      let changed = false;
      const updated: Record<string, QueuedPrompt[]> = {};
      for (const [key, items] of Object.entries(all)) {
        updated[key] = items.map((item) => {
          if (item.id !== id || item.paused) return item;
          changed = true;
          return { ...item, paused: true, pausedReason: reason };
        });
      }
      return changed ? updated : all;
    });
  }
}
