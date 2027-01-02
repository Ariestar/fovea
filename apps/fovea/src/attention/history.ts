import type {
  AttentionEntry,
  AttentionHistoryAction,
  AttentionHistoryBucket,
  AttentionHistoryData,
} from "./types";

export function emptyAttentionHistory(): AttentionHistoryData {
  return { version: 1, buckets: {} };
}

/** Stable learning bucket; changes in result identity do not reset preferences. */
export function historyBucketKey(workspaceId: string, entry: Pick<AttentionEntry, "kind" | "sourceKind" | "reason">): string {
  return `${workspaceId}:${entry.kind}:${entry.sourceKind}:${entry.reason}`;
}

export function recordAttentionAction(
  history: AttentionHistoryData,
  bucketKey: string,
  action: AttentionHistoryAction,
  elapsedSeconds?: number,
): AttentionHistoryData {
  const current = history.buckets[bucketKey] ?? { handled: 0, deferred: 0, seconds: 0, samples: 0 };
  const next: AttentionHistoryBucket = {
    handled: current.handled + (action === "defer" ? 0 : 1),
    deferred: current.deferred + (action === "defer" ? 1 : 0),
    seconds: current.seconds,
    samples: current.samples,
  };
  if (action !== "defer" && typeof elapsedSeconds === "number" && Number.isFinite(elapsedSeconds) && elapsedSeconds > 0) {
    next.seconds += Math.min(600, Math.max(1, elapsedSeconds));
    next.samples += 1;
  }
  const buckets = { ...history.buckets, [bucketKey]: next };
  const keys = Object.keys(buckets);
  if (keys.length > 128) {
    for (const key of keys.slice(0, keys.length - 128)) delete buckets[key];
  }
  return { version: 1, buckets };
}

/** Online average cost estimate, bounded so one outlier cannot dominate. */
export function attentionCostSeconds(
  history: AttentionHistoryData | undefined,
  bucketKey: string,
  fallback: number,
): number {
  const bucket = history?.buckets[bucketKey];
  if (!bucket || bucket.samples === 0) return fallback;
  const average = bucket.seconds / bucket.samples;
  return Math.min(300, Math.max(5, Math.round(average)));
}

/** Bounded personal preference: often-deferred kinds lose a little priority. */
export function attentionPreferenceFactor(
  history: AttentionHistoryData | undefined,
  bucketKey: string,
): number {
  const bucket = history?.buckets[bucketKey];
  if (!bucket) return 1;
  const total = bucket.handled + bucket.deferred;
  if (total < 2) return 1;
  const rate = (bucket.handled - bucket.deferred * 0.8) / total;
  return Math.min(1.15, Math.max(0.8, 1 + rate * 0.15));
}
