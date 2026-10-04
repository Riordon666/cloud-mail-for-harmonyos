-- Explicitly consented, per-login external-instance polling. Mailbox credentials
-- are AES-GCM ciphertext only; the separate encryption key is a Worker secret.
CREATE TABLE push_poll_source (
  app_profile_id TEXT PRIMARY KEY REFERENCES push_device(app_profile_id) ON DELETE CASCADE,
  binding_id INTEGER NOT NULL REFERENCES instance_binding(binding_id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES mail_instance(instance_id) ON DELETE CASCADE,
  platform_user_id INTEGER NOT NULL REFERENCES platform_user(platform_user_id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  local_user_key TEXT NOT NULL,
  local_email TEXT NOT NULL,
  base_url TEXT NOT NULL,
  encrypted_token TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  source_version TEXT NOT NULL,
  cursor_email_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ACTIVE','AUTH_REQUIRED')),
  expires_at INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_wake_key TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX push_poll_due ON push_poll_source(status,next_poll_at,lease_until);
CREATE INDEX push_poll_binding ON push_poll_source(binding_id);
CREATE INDEX push_poll_instance ON push_poll_source(instance_id);
CREATE INDEX push_poll_owner ON push_poll_source(platform_user_id);

-- Persist only identifiers/timestamps to make fallback receipt times stable
-- across lost acknowledgements, retries and multiple devices of the same owner.
CREATE TABLE push_poll_seen (
  instance_id TEXT NOT NULL,
  local_user_key TEXT NOT NULL,
  email_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(instance_id,local_user_key,email_id)
);
CREATE INDEX push_poll_seen_expiry ON push_poll_seen(expires_at);
CREATE TABLE push_poll_tick (singleton INTEGER PRIMARY KEY CHECK(singleton=1), minute INTEGER NOT NULL);

CREATE TRIGGER push_poll_device_changed AFTER UPDATE ON push_device
WHEN NEW.status<>'ACTIVE' OR NEW.binding_id<>OLD.binding_id
  OR NEW.platform_user_id<>OLD.platform_user_id OR NEW.device_id<>OLD.device_id
  OR NEW.local_user_key<>OLD.local_user_key OR NEW.local_email<>OLD.local_email
BEGIN DELETE FROM push_poll_source WHERE app_profile_id=OLD.app_profile_id; END;

CREATE TRIGGER push_poll_binding_changed AFTER UPDATE ON instance_binding
WHEN NEW.status<>'ACTIVE' OR NEW.instance_id<>OLD.instance_id
  OR NEW.platform_user_id<>OLD.platform_user_id OR NEW.local_user_key<>OLD.local_user_key
  OR lower(NEW.local_email)<>lower(OLD.local_email)
BEGIN DELETE FROM push_poll_source WHERE binding_id=OLD.binding_id; END;

CREATE TRIGGER push_poll_instance_changed AFTER UPDATE ON mail_instance
WHEN NEW.status<>'ACTIVE' OR NEW.api_base_url<>OLD.api_base_url
BEGIN DELETE FROM push_poll_source WHERE instance_id=OLD.instance_id; END;

CREATE TRIGGER push_poll_user_disabled AFTER UPDATE OF status ON platform_user
WHEN NEW.status<>'ACTIVE'
BEGIN DELETE FROM push_poll_source WHERE platform_user_id=OLD.platform_user_id; END;
