-- Incremental run output buffer.
--
-- Streaming deltas and throttled tool/plan snapshots are appended here so the
-- hot path stays O(delta) instead of rewriting the full `runs` row. Chunks are
-- folded back into the `runs` snapshot by periodic checkpoints, terminal
-- settles, and startup recovery, and are never exported on their own.
CREATE TABLE IF NOT EXISTS run_chunks (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('text', 'tools', 'plan')),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
);
