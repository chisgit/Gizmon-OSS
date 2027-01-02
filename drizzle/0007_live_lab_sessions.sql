CREATE TABLE IF NOT EXISTS live_lab_sessions (
  owner TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner, thread_id)
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS live_lab_apply_session_memo AFTER UPDATE OF result ON live_lab
WHEN OLD.state='running' AND NEW.state IN ('complete','failed') AND NEW.owner IS NOT NULL AND json_valid(NEW.result)
BEGIN
  DELETE FROM live_lab_sessions WHERE owner=NEW.owner
    AND thread_id=json_extract(NEW.result,'$.memo.threadId')
    AND provider_id=json_extract(NEW.result,'$.memo.discard')
    AND updated_at<=NEW.updated_at;
  INSERT INTO live_lab_sessions(owner,thread_id,fingerprint,provider_id,updated_at)
    SELECT NEW.owner,json_extract(NEW.result,'$.memo.threadId'),json_extract(NEW.result,'$.memo.fingerprint'),
           json_extract(NEW.result,'$.memo.providerId'),NEW.updated_at
    WHERE NEW.state='complete' AND json_type(NEW.result,'$.memo.providerId')='text'
    ON CONFLICT(owner,thread_id) DO UPDATE SET fingerprint=excluded.fingerprint,provider_id=excluded.provider_id,updated_at=excluded.updated_at
    WHERE excluded.updated_at>=live_lab_sessions.updated_at;
END;
