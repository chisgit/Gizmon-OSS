CREATE TABLE IF NOT EXISTS gizmon_claude_approval (
  workspace_id TEXT PRIMARY KEY,
  authorize_url TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
