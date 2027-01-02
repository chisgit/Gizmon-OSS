CREATE TABLE IF NOT EXISTS hosted_claude_workers (
  owner TEXT PRIMARY KEY NOT NULL,
  key_hash TEXT UNIQUE NOT NULL,
  seen_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS hosted_claude_runs (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','complete','failed','interrupted')),
  prompt TEXT NOT NULL,
  reply TEXT NOT NULL DEFAULT '',
  failure TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner,id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS hosted_claude_one_open
ON hosted_claude_runs(owner) WHERE state IN ('queued','running');
