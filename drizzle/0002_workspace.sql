CREATE TABLE IF NOT EXISTS workspace_settings (
  owner TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_feedback (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  question TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dot_reply TEXT,
  dot_replied_at TEXT,
  PRIMARY KEY (owner,id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS workspace_feedback_recent ON workspace_feedback(owner,created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS workspace_feedback_id ON workspace_feedback(id);
