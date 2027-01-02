CREATE TABLE IF NOT EXISTS attention_horizon (
    workspace_id TEXT PRIMARY KEY,
    return_at TEXT NOT NULL,
    reserve_seconds INTEGER NOT NULL CHECK (reserve_seconds BETWEEN 0 AND 86400),
    intent TEXT,
    created_at TEXT NOT NULL
);
