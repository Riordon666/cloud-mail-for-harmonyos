-- Webhook bodies are never stored. A key grants only a coalesced wake-up of
-- already-consented polling sources, not access to a mailbox or push recipient.
CREATE TABLE push_webhook_config (
  instance_id TEXT PRIMARY KEY REFERENCES mail_instance(instance_id) ON DELETE CASCADE,
  api_base_url TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('ACTIVE','DISABLED')),
  created_by INTEGER NOT NULL REFERENCES platform_user(platform_user_id),
  updated_by INTEGER NOT NULL REFERENCES platform_user(platform_user_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE push_webhook_rate (
  instance_id TEXT PRIMARY KEY REFERENCES push_webhook_config(instance_id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL
);

CREATE TABLE push_webhook_wake (
  instance_id TEXT PRIMARY KEY REFERENCES push_webhook_config(instance_id) ON DELETE CASCADE,
  wake_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  requested_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_webhook_wake_due ON push_webhook_wake(next_attempt_at,lease_until);

-- Revoke only webhook-started in-flight polling leases. Ordinary consented
-- cron polling remains authorized, but a revoked/rotated webhook wave cannot
-- enqueue the result of a fetch already in flight under the previous key.
CREATE TRIGGER push_webhook_configuration_changed AFTER UPDATE ON push_webhook_config
WHEN NEW.token_hash IS NOT OLD.token_hash OR NEW.status<>'ACTIVE' OR NEW.api_base_url<>OLD.api_base_url
BEGIN
  UPDATE push_poll_source SET lease_id=NULL,lease_until=0
    WHERE instance_id=OLD.instance_id AND lease_id LIKE 'wake:%';
  DELETE FROM push_webhook_wake WHERE instance_id=OLD.instance_id;
END;
CREATE TRIGGER push_webhook_configuration_deleted AFTER DELETE ON push_webhook_config
BEGIN
  UPDATE push_poll_source SET lease_id=NULL,lease_until=0
    WHERE instance_id=OLD.instance_id AND lease_id LIKE 'wake:%';
END;

-- An old service endpoint or a disabled/re-enabled instance must never inherit
-- a valid webhook credential; the administrator must explicitly rotate it.
CREATE TRIGGER push_webhook_instance_changed AFTER UPDATE ON mail_instance
WHEN NEW.status<>'ACTIVE' OR NEW.api_base_url<>OLD.api_base_url
BEGIN
  UPDATE push_webhook_config SET status='DISABLED',token_hash=NULL WHERE instance_id=OLD.instance_id;
  DELETE FROM push_webhook_wake WHERE instance_id=OLD.instance_id;
END;
