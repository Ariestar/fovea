import process from "process";
import { t } from "nsh/i18n";

export interface LocalDaemonChild {
  on?(event: string, handler: (info?: any) => void): unknown;
  kill?(): void;
}

export interface LocalDaemonHandle {
  url: string;
  token: string;
  child: LocalDaemonChild;
  /** Daemon outlives this app; explicit Quit must not stop it. */
  persistent?: boolean;
  /** True when this child is the serving daemon rather than a handshake helper. */
  serve?: boolean;
}

export interface LocalHandshake {
  url: string;
  token: string;
  persistent: boolean;
  serve: boolean;
}

const logs: string[] = [];
let lastError: string | null = null;
const stopping = new WeakMap<LocalDaemonHandle, Promise<void>>();

/** Recent local daemon diagnostics; never contains the in-memory token. */
export function localDaemonLogs(): string[] {
  return logs.slice();
}

export function lastLocalDaemonError(): string | null {
  return lastError;
}

/** Parses the one-line stdout handshake from `fovead --local`. */
export function parseLocalHandshake(line: string): LocalHandshake | null {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (
      raw.type === "local" &&
      typeof raw.url === "string" &&
      raw.url.startsWith("ws://127.0.0.1:") &&
      raw.url.endsWith("/ws") &&
      typeof raw.token === "string" &&
      raw.token.length >= 32
    ) {
      return {
        url: raw.url,
        token: raw.token,
        persistent: raw.persistent === true,
        serve: raw.serve === true,
      };
    }
  } catch {
    // Non-JSON lines are ignored.
  }
  return null;
}

/** Kills an owned child process without waiting for it. */
export function killLocalDaemonChild(child: LocalDaemonChild | null | undefined): void {
  if (!child || typeof child.kill !== "function") return;
  try {
    child.kill();
  } catch {
    // Already exited.
  }
}

/**
 * Stops an owned local daemon. Idempotent: repeated calls share one attempt
 * and `kill` runs at most once. Resolves when the child exits or after
 * `waitMs`, so an explicit exit can avoid leaving the daemon behind.
 */
export function stopLocalDaemon(
  handle: LocalDaemonHandle | null | undefined,
  waitMs = 750,
): Promise<void> {
  if (!handle || handle.persistent) return Promise.resolve();
  const existing = stopping.get(handle);
  if (existing) return existing;
  let settle!: () => void;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  stopping.set(handle, done);
  const child = handle.child;
  if (!child || typeof child.kill !== "function") {
    settle();
    return done;
  }
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    settle();
  };
  let listensForExit = typeof child.on === "function";
  if (listensForExit) {
    try {
      child.on?.("exit", () => finish());
    } catch {
      listensForExit = false;
    }
  }
  if (listensForExit) {
    timer = setTimeout(finish, waitMs) as unknown as ReturnType<typeof setTimeout>;
  }
  try {
    child.kill();
  } catch {
    // Already exited.
    finish();
    return done;
  }
  if (!listensForExit) finish();
  return done;
}

/**
 * Starts the app-owned local daemon and reads its ephemeral connection
 * handshake from stdout. The token stays in memory; no disk or env file.
 * `onSpawn` reports the child as soon as it starts, before the handshake
 * settles, so an explicit exit can stop a daemon that is still starting.
 */
export async function startLocalDaemon(
  onSpawn?: (child: LocalDaemonChild) => void,
): Promise<LocalDaemonHandle | null> {
  const runtime = process as any;
  if (!runtime || typeof runtime.spawn !== "function") return null;
  if (!["windows", "macos", "linux"].includes(String(runtime.platform))) return null;
  let child: LocalDaemonChild;
  lastError = null;
  try {
    child = runtime.spawn("fovead", ["--local", "--persistent"], { lines: true }) as LocalDaemonChild;
  } catch (error) {
    lastError = t("daemon.error.spawn", { error: String(error) });
    return null;
  }
  onSpawn?.(child);
  try {
    child.on?.("stderr", (line: string) => {
      if (line.length > 400) return;
      logs.push(line);
      if (logs.length > 100) logs.shift();
      if (line.trim().length > 0) lastError = line.trim();
    });
  } catch {
    // Older hosts may not expose a stderr stream with lines mode.
  }
  return await new Promise<LocalDaemonHandle | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: LocalDaemonHandle | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (!value) killLocalDaemonChild(child);
      resolve(value);
    };
    timer = setTimeout(() => {
      lastError = lastError ?? t("daemon.handshakeTimeout");
      finish(null);
    }, 8000) as unknown as ReturnType<typeof setTimeout>;
    child.on?.("stdout", (line: string) => {
      const handshake = parseLocalHandshake(line);
      if (handshake) {
        if (handshake.serve) finish({ ...handshake, child });
        else {
          const inert: LocalDaemonChild = { on: () => inert, kill: () => {} };
          finish({ ...handshake, child: inert });
        }
      }
    });
    child.on?.("exit", (info?: { code?: number | null }) => {
      if (!settled) {
        lastError = lastError ?? t("daemon.exitedEarly", { code: info?.code ?? "?" });
        finish(null);
      }
    });
  });
}
