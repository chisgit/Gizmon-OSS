CREATE TABLE IF NOT EXISTS gizmon_pair_sessions (
  invite_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
