CREATE TABLE IF NOT EXISTS live_lab (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  heartbeat INTEGER NOT NULL DEFAULT 0,
  job_id TEXT,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle','queued','running','complete','failed')),
  claimed_at INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT OR IGNORE INTO live_lab (slot) VALUES (1);
