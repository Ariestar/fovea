import { batch, signal } from "nsh";
import { t } from "nsh/i18n";
import { frameId, type FoveaClient } from "../client";
import type { TerminalEvent, TerminalExitEvent } from "../protocol";
import { MAX_TERMINAL_OUTPUT, TERMINAL_TRIM_CHARS, type TerminalSession } from "../store/types";
import type { ConnectionState } from "../connection";
import { messageOf } from "../store/parse";

type TabSession = TerminalSession & { tabTitle?: string };

interface TerminalContext {
  client(): FoveaClient | null;
  workspaceId(): string | null;
  agentId(): string | null;
  target(agentId: string): Record<string, unknown>;
  scope(): string | null;
  onNotice(message: string): void;
}

/** PTY sessions, input batching and reconnect attach, independent of current view focus. */
export class TerminalRuntime {
  readonly terminals = signal<Record<string, TabSession>>({});
  readonly activeTerminal = signal<string | null>(null);
  private readonly terminalQueues = new Map<string, { pending: string; busy: boolean }>();

  constructor(private readonly context: TerminalContext) {}

  scope(): string | null {
    const id = this.context.agentId();
    return id ? JSON.stringify(this.context.target(id)) : null;
  }

  async reattach(): Promise<void> {
    const client = this.context.client();
    if (!client) return;
    const pending = Object.values(this.terminals()).filter(
      (terminal) => terminal.status === "reconnecting",
    );
    await Promise.all(
      pending.map(async (terminal) => {
        try {
          const raw = await client.rpc<unknown>("terminal.attach", {
            workspaceId: terminal.workspaceId,
            agentId: terminal.agentId,
            id: terminal.id,
          });
          if (client !== this.context.client()) return;
          const record =
            raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
          const data = record && typeof record.data === "string" ? record.data : null;
          const start =
            record && typeof record.start === "number" && Number.isSafeInteger(record.start)
              ? record.start
              : null;
          if (data === null || start === null) throw new Error("terminal attach response invalid");
          this.updateTerminal(terminal.id, (current) => ({
            ...current,
            output: data,
            outputStart: start,
            status: "running",
            error: null,
          }));
          void this.flushTerminalInput(terminal.id);
        } catch (error) {
          if (client !== this.context.client()) return;
          this.terminalQueues.delete(terminal.id);
          this.updateTerminal(terminal.id, (current) => ({
            ...current,
            status: "error",
            error: t("store.terminalEnded", { message: messageOf(error) }),
          }));
        }
      }),
    );
  }
  connectionChanged(state: ConnectionState): void {
    const sessions = Object.values(this.terminals());
    if (sessions.length === 0) return;
    if (state === "connecting") {
      this.terminals.update((all) => Object.fromEntries(Object.entries(all).map(([id, terminal]) => [
        id, terminal.status === "running" || terminal.status === "starting" ? { ...terminal, status: "reconnecting" as const } : terminal,
      ])));
    } else if (state === "offline" || state === "error") {
      this.terminalQueues.clear();
      batch(() => {
        this.terminals.set({});
        this.activeTerminal.set(null);
      });
    } else if (state === "online" && sessions.some((terminal) => terminal.status === "reconnecting")) {
      void this.reattach();
    }
  }

  sessionsFor(workspaceId: string, agentId: string, scopeKey: string): TabSession[] {
    return Object.values(this.terminals()).filter((terminal) =>
      terminal.workspaceId === workspaceId && terminal.agentId === agentId && terminal.scopeKey === scopeKey,
    );
  }

  renameTerminal(id: string, title: string): void {
    const tabTitle = title.trim();
    if (tabTitle) this.updateTerminal(id, (session) => ({ ...session, tabTitle }));
  }

  moveTerminal(id: string, targetId: string): void {
    const all = this.terminals();
    const source = all[id];
    if (!source || id === targetId) return;
    const list = this.sessionsFor(source.workspaceId, source.agentId, source.scopeKey);
    const target = list.findIndex((session) => session.id === targetId);
    if (target < 0) return;
    // Record insertion order drives sessionsFor. Keep other workspaces in their slots.
    const ids = new Set(list.map((session) => session.id));
    list.splice(list.indexOf(source), 1);
    list.splice(target, 0, source);
    let index = 0;
    this.terminals.set(Object.fromEntries(Object.values(all).map((session) => {
      const next = ids.has(session.id) ? list[index++] : session;
      return [next.id, next];
    })));
  }

  selectTerminal(id: string): void {
    if (this.terminals()[id]) this.activeTerminal.set(id);
  }
  async start(workspaceId: string, agentId: string, mode: "shell" | "agent" = "shell"): Promise<string | null> {
    const client = this.context.client();
    if (!client || workspaceId !== this.context.workspaceId() || agentId !== this.context.agentId()) return null;
    const id = frameId("term");
    const target = this.context.target(agentId);
    const scopeKey = JSON.stringify(target);
    const titles = new Set(this.sessionsFor(workspaceId, agentId, scopeKey).map((item) => item.tabTitle));
    let number = 1;
    while (titles.has(`Shell ${number}`)) number++;
    const session: TerminalSession & { tabTitle: string } = {
      tabTitle: `Shell ${number}`,
      id,
      workspaceId,
      agentId,
      scopeKey,
      output: "",
      outputStart: 0,
      status: "starting",
      exitCode: null,
      error: null,
    };
    batch(() => {
      this.terminals.update((all) => ({ ...all, [id]: session }));
      this.activeTerminal.set(id);
    });
    try {
      await client.rpc("terminal.start", {
        ...target,
        workspaceId,
        agentId,
        terminalId: id,
        ...(mode === "agent" ? { interactive: true } : {}),
        cols: 80,
        rows: 24,
      });
      if (client !== this.context.client()) return id;
      this.updateTerminal(id, (terminal) =>
        terminal.status === "starting" ? { ...terminal, status: "running" } : terminal,
      );
      if (this.terminals()[id]?.status === "running") void this.flushTerminalInput(id);
    } catch (error) {
      this.updateTerminal(id, (terminal) => ({
        ...terminal,
        status: "error",
        error: messageOf(error),
      }));
    }
    return id;
  }
  terminalInput(id: string, data: string): void {
    const terminal = this.terminals()[id];
    if (
      !terminal ||
      terminal.scopeKey !== this.context.scope() ||
      !this.context.client() ||
      terminal.status === "exited" ||
      terminal.status === "error"
    ) {
      return;
    }
    const queue = this.terminalQueues.get(id) ?? { pending: "", busy: false };
    queue.pending += data;
    this.terminalQueues.set(id, queue);
    void this.flushTerminalInput(id);
  }
  private async flushTerminalInput(id: string): Promise<void> {
    const queue = this.terminalQueues.get(id);
    const client = this.context.client();
    const terminal = this.terminals()[id];
    if (!queue || queue.busy || !client || !terminal) return;
    if (terminal.status !== "running") return;
    if (queue.pending.length === 0) {
      this.terminalQueues.delete(id);
      return;
    }
    let end = Math.min(16_384, queue.pending.length);
    // Never split a surrogate pair between two RPC chunks.
    if (end < queue.pending.length && end > 0) {
      const code = queue.pending.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const chunk = queue.pending.slice(0, end);
    queue.pending = queue.pending.slice(end);
    queue.busy = true;
    try {
      await client.rpc("terminal.write", {
        workspaceId: terminal.workspaceId,
        agentId: terminal.agentId,
        id,
        data: chunk,
      });
    } catch (error) {
      queue.busy = false;
      queue.pending = "";
      this.terminalQueues.delete(id);
      this.updateTerminal(id, (current) => ({ ...current, error: messageOf(error) }));
      return;
    }
    queue.busy = false;
    if (this.terminalQueues.get(id) === queue) {
      if (queue.pending.length > 0 && this.context.client() === client) {
        void this.flushTerminalInput(id);
      } else if (queue.pending.length === 0) {
        this.terminalQueues.delete(id);
      }
    }
  }
  resizeTerminal(id: string, cols: number, rows: number): void {
    const client = this.context.client();
    const terminal = this.terminals()[id];
    if (!client || !terminal || cols < 1 || rows < 1 || cols > 500 || rows > 500) return;
    void client
      .rpc("terminal.resize", {
        workspaceId: terminal.workspaceId,
        agentId: terminal.agentId,
        id,
        cols,
        rows,
      })
      .catch((error: unknown) => {
        this.updateTerminal(id, (current) => ({ ...current, error: messageOf(error) }));
      });
  }
  closeTerminal(id: string): void {
    const terminal = this.terminals()[id];
    if (!terminal) return;
    const list = this.sessionsFor(terminal.workspaceId, terminal.agentId, terminal.scopeKey);
    const index = list.indexOf(terminal);
    const neighbor = list[index + 1] ?? list[index - 1];
    this.terminalQueues.delete(id);
    batch(() => {
      this.terminals.update((all) => {
        const next = { ...all };
        delete next[id];
        return next;
      });
      if (this.activeTerminal() === id) this.activeTerminal.set(neighbor?.id ?? null);
    });
    const client = this.context.client();
    if (!client) return;
    // The shell may already have exited on the daemon; closing locally is final.
    void client
      .rpc("terminal.close", {
        workspaceId: terminal.workspaceId,
        agentId: terminal.agentId,
        id,
      })
      .catch(() => {
        // Closing a disconnected terminal is best-effort; the local session is already gone.
      });
  }
  private updateTerminal(
    id: string,
    update: (terminal: TerminalSession) => TerminalSession,
  ): void {
    const current = this.terminals()[id];
    if (!current) return;
    const next = update(current);
    if (next === current) return;
    this.terminals.update((all) => ({ ...all, [id]: next }));
  }
  handleEvent(event: TerminalEvent | TerminalExitEvent): void {
    if (event.type === "terminal") {
      this.updateTerminal(event.id, (terminal) => {
        let output = terminal.output + event.data;
        let outputStart = terminal.outputStart;
        if (output.length > MAX_TERMINAL_OUTPUT) {
          output = output.slice(TERMINAL_TRIM_CHARS);
          outputStart += TERMINAL_TRIM_CHARS;
        }
        return { ...terminal, output, outputStart };
      });
      return;
    }
    this.updateTerminal(event.id, (terminal) => ({
      ...terminal,
      status: event.error ? "error" : "exited",
      exitCode: event.exitCode,
      error: event.error ?? terminal.error,
    }));
  }
}
