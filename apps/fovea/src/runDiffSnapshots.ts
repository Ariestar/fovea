import { Storage } from "nsh";

export interface RunDiffSnapshot {
  rev: string;
  params: Record<string, unknown>;
}

const KEY = "fovea.runDiffSnapshots.v1";
let cache: Record<string, RunDiffSnapshot> = {};
let loaded: Promise<Record<string, RunDiffSnapshot>> | null = null;

function load(): Promise<Record<string, RunDiffSnapshot>> {
  if (!loaded) {
    loaded = Storage.getItem(KEY)
      .then((raw) => {
        if (raw) {
          try {
            const parsed: unknown = JSON.parse(raw);
            if (parsed && typeof parsed === "object") cache = parsed as Record<string, RunDiffSnapshot>;
          } catch {
            cache = {};
          }
        }
        return cache;
      })
      .catch(() => cache);
  }
  return loaded;
}

export async function loadRunDiffSnapshots(): Promise<Record<string, RunDiffSnapshot>> {
  return { ...(await load()) };
}

export async function getRunDiffSnapshot(runId: string): Promise<RunDiffSnapshot | null> {
  const all = await load();
  return all[runId] ?? null;
}

export function rememberRunDiffSnapshot(runId: string, snapshot: RunDiffSnapshot): void {
  cache = { ...cache, [runId]: snapshot };
  void Storage.setItem(KEY, JSON.stringify(cache)).catch(() => undefined);
}
