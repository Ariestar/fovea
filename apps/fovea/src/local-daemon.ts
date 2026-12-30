import process from "process";
import { t } from "nsh/i18n";

export interface LocalDaemonHandle {
  url: string;
  token: string;
  child: unknown;
}

export interface LocalHandshake {
  url: string;
  token: string;
}

const logs: string[] = [];
let lastError: string | null = null;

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
      return { url: raw.url, token: raw.token };
    }
  } catch {
    // Non-JSON lines are ignored.
  }
  return null;
}

/**
 * Starts the app-owned local daemon and reads its ephemeral connection
 * handshake from stdout. The token stays in memory; no disk or env file.
 */
export async function startLocalDaemon(): Promise<LocalDaemonHandle | null> {
  const runtime = process as any;
  if (!runtime || typeof runtime.spawn !== "function") return null;
  if (!["windows", "macos", "linux"].includes(String(runtime.platform))) return null;
  let child: any;
  lastError = null;
  try {
    child = runtime.spawn("fovead", ["--local"], { lines: true });
  } catch (error) {
    lastError = t("daemon.error.spawn", { error: String(error) });
    return null;
  }
  try {
    child.on("stderr", (line: string) => {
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
      if (!value) {
        try {
          child.kill?.();
        } catch {
          // Already exited.
        }
      }
      resolve(value);
    };
    timer = setTimeout(() => {
      lastError = lastError ?? t("daemon.handshakeTimeout");
      finish(null);
    }, 8000) as unknown as ReturnType<typeof setTimeout>;
    child.on("stdout", (line: string) => {
      const handshake = parseLocalHandshake(line);
      if (handshake) finish({ ...handshake, child });
    });
    child.on("exit", (info?: { code?: number | null }) => {
      if (!settled) {
        lastError = lastError ?? t("daemon.exitedEarly", { code: info?.code ?? "?" });
        finish(null);
      }
    });
  });
}
