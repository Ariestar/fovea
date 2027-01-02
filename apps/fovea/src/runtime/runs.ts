import { signal } from "nsh";
import type { PermissionPrompt, PlanEntry, Run, ToolCall } from "../model";
import { mergeToolCall, toPermissionSnapshots, toPlanEntries, toToolCalls, upsertPermissionPrompt } from "../model";
import type { RunEvent } from "../protocol";
import { dropAnsweredPermissions } from "../store/parse";
import { asNonEmptyString, asString } from "../validation";

export type RunEventOutcome =
  | { kind: "updated"; run: Run }
  | {
      kind: "commands";
      run: Run;
      commands: { name: string; description: string; inputHint?: string }[];
    }
  | {
      kind: "config";
      run: Run;
      event: Extract<RunEvent, { type: "config" }>;
    }
  | {
      kind: "permission";
      run: Run;
      prompt: { requestId: string; title: string };
    }
  | { kind: "finished"; run: Run; error: string | null };

export interface PermissionDecision {
  runId: string;
  requestId: string;
  optionId: string | null;
}

/** Parses one `runs.active` snapshot into a live Run. */
export function parseActiveRun(
  record: unknown,
  input: {
    workspaceId: string;
    agentName(agentId: string): string;
    now: number;
  },
): { run: Run; seq: number } | null {
  if (!record || typeof record !== "object") return null;
  const raw = record as Record<string, unknown>;
  const id = asNonEmptyString(raw.id);
  const conversationId = asNonEmptyString(raw.conversationId);
  const agentId = asNonEmptyString(raw.agentId);
  const seq = typeof raw.seq === "number" && Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : null;
  const text = asString(raw.text);
  if (!id || !conversationId || !agentId || seq === null || text === null) return null;
  const tools = toToolCalls(raw.tools);
  const plan = raw.plan === null ? null : toPlanEntries(raw.plan);
  const permissions = toPermissionSnapshots(raw.permissions);
  if (!tools || (raw.plan !== null && plan === null) || !permissions) return null;
  return {
    seq,
    run: {
      id,
      workspaceId: input.workspaceId,
      conversationId,
      agentId,
      agentName: input.agentName(agentId),
      userText: "",
      text,
      status: "streaming",
      startedAt: input.now,
      tools,
      plan,
      thoughts: "",
      permissions,
    },
  };
}

/** Active runs indexed by run id; multiple runs may belong to one conversation. */
export class RunRuntime {
  readonly runs = signal<Record<string, Run>>({});

  all(): Run[] {
    return Object.values(this.runs());
  }

  get(runId: string): Run | null {
    return this.runs()[runId] ?? null;
  }

  forConversation(workspaceId: string, conversationId: string): Run[] {
    return this.all().filter(
      (run) => run.workspaceId === workspaceId && run.conversationId === conversationId,
    );
  }

  hasConversation(workspaceId: string, conversationId: string): boolean {
    return this.all().some(
      (run) => run.workspaceId === workspaceId && run.conversationId === conversationId,
    );
  }

  put(run: Run): void {
    this.runs.update((all) => ({ ...all, [run.id]: run }));
  }

  remove(runId: string): Run | null {
    const existing = this.runs()[runId] ?? null;
    if (!existing) return null;
    this.runs.update((all) => {
      if (!(runId in all)) return all;
      const next = { ...all };
      delete next[runId];
      return next;
    });
    return existing;
  }

  clear(): Run[] {
    const removed = this.all();
    if (removed.length > 0) this.runs.set({});
    return removed;
  }

  applyEvent(event: RunEvent): RunEventOutcome | null {
    const existing = this.runs()[event.id] ?? null;
    if (!existing) return null;
    switch (event.type) {
      case "commands":
        return {
          kind: "commands",
          run: existing,
          commands: event.commands.map((command) => ({
            name: command.name,
            description: command.description,
            ...(command.inputHint ? { inputHint: command.inputHint } : {}),
          })),
        };
      case "config":
        return { kind: "config", run: existing, event };
      case "thought": {
        const run = { ...existing, thoughts: existing.thoughts + event.text };
        this.replace(run);
        return { kind: "updated", run };
      }
      case "delta": {
        const run = {
          ...existing,
          text: existing.text + event.text,
          permissions: dropAnsweredPermissions(existing.permissions),
        };
        this.replace(run);
        return { kind: "updated", run };
      }
      case "done":
        this.remove(event.id);
        return { kind: "finished", run: existing, error: null };
      case "error":
        this.remove(event.id);
        return { kind: "finished", run: existing, error: event.message };
      case "tool": {
        const update: ToolCall = {
          callId: event.callId,
          title: event.title,
          ...(event.kind !== undefined ? { kind: event.kind } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
          ...(event.details !== undefined ? { details: event.details } : {}),
        };
        const run = {
          ...existing,
          tools: mergeToolCall(existing.tools, update),
          permissions: dropAnsweredPermissions(existing.permissions),
        };
        this.replace(run);
        return { kind: "updated", run };
      }
      case "plan": {
        const entries: PlanEntry[] = event.entries.map((entry) => ({
          content: entry.content,
          ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
          ...(entry.status !== undefined ? { status: entry.status } : {}),
        }));
        const run = {
          ...existing,
          plan: entries,
          permissions: dropAnsweredPermissions(existing.permissions),
        };
        this.replace(run);
        return { kind: "updated", run };
      }
      case "permission": {
        const incoming = {
          requestId: event.requestId,
          title: event.title,
          ...(event.kind ? { kind: event.kind } : {}),
          ...(event.details ? { details: event.details } : {}),
          ...(event.diffs && event.diffs.length > 0 ? { diffs: event.diffs } : {}),
          ...(event.locations && event.locations.length > 0
            ? { locations: event.locations }
            : {}),
          options: event.options.map((option) => ({
            optionId: option.optionId,
            name: option.name,
            kind: option.kind,
          })),
        };
        const run = {
          ...existing,
          permissions: upsertPermissionPrompt(
            dropAnsweredPermissions(existing.permissions),
            incoming,
          ),
        };
        this.replace(run);
        return {
          kind: "permission",
          run,
          prompt: { requestId: event.requestId, title: event.title },
        };
      }
    }
  }

  markCancelling(runId: string): boolean {
    const existing = this.runs()[runId];
    if (!existing || existing.status === "cancelling") return false;
    this.replace({ ...existing, status: "cancelling" });
    return true;
  }

  decidePermission(
    runId: string,
    requestId: string,
    optionId: string | null,
  ): PermissionDecision | null {
    const run = this.runs()[runId];
    if (!run || run.status === "cancelling") return null;
    const prompt = run.permissions.find((item) => item.requestId === requestId);
    if (!prompt || prompt.busy) return null;
    if (optionId !== null && !prompt.options.some((option) => option.optionId === optionId)) {
      return null;
    }
    const permissions: PermissionPrompt[] = run.permissions.map((item) =>
      item.requestId === requestId
        ? { ...item, busy: true, pendingOptionId: optionId, error: null }
        : item,
    );
    this.replace({ ...run, permissions });
    return { runId, requestId, optionId };
  }

  failPermission(runId: string, requestId: string, message: string): void {
    const run = this.runs()[runId];
    if (!run) return;
    const permissions = run.permissions.map((item) =>
      item.requestId === requestId && item.busy
        ? { ...item, busy: false, pendingOptionId: null, error: message }
        : item,
    );
    this.replace({ ...run, permissions });
  }

  private replace(run: Run): void {
    this.runs.update((all) => {
      const current = all[run.id];
      if (!current) return all;
      return { ...all, [run.id]: run };
    });
  }
}
