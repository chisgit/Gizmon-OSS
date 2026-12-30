CREATE TABLE IF NOT EXISTS hosted_claude_instances (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
  started_at INTEGER NOT NULL,
  PRIMARY KEY(owner,id),
  UNIQUE(owner,key_hash,generation)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS hosted_claude_instance_active ON hosted_claude_instances(owner) WHERE active=1;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_claude_instance_changed AFTER INSERT ON hosted_claude_instances
BEGIN
  UPDATE hosted_claude_instances SET active=0 WHERE owner=NEW.owner AND active=1;
  UPDATE hosted_claude_runs SET state='interrupted',failure='worker_restarted',updated_at=NEW.started_at
    WHERE owner=NEW.owner AND state='running';
  UPDATE hosted_claude_instances SET active=1 WHERE owner=NEW.owner AND id=NEW.id;
  UPDATE hosted_claude_workers SET seen_at=NEW.started_at WHERE owner=NEW.owner AND key_hash=NEW.key_hash;
END;
