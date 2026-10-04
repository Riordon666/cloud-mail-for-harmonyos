-- Push is deliberately restricted to the operator-owned anchor instance.
-- Profiles are immutable login generations; revoked rows remain 90-day tombstones.
CREATE TABLE push_device (
  app_profile_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  platform_user_id INTEGER NOT NULL,
  binding_id INTEGER NOT NULL,
  local_user_key TEXT NOT NULL,
  local_email TEXT NOT NULL,
  push_token TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  revoke_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','REVOKED','INVALID','EXPIRED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX push_device_active_device ON push_device(device_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX push_device_active_token ON push_device(token_hash) WHERE status = 'ACTIVE';
CREATE INDEX push_device_owner ON push_device(platform_user_id, status);
CREATE INDEX push_device_expiry ON push_device(status, expires_at);
CREATE INDEX push_device_retention ON push_device(status, updated_at);

CREATE TABLE push_rate_limit (
  rate_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX push_rate_expiry ON push_rate_limit(expires_at);

CREATE TABLE push_event (
  event_id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  local_user_key TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  enqueued INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_event_retention ON push_event(created_at);

CREATE TABLE push_delivery (
  delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES push_event(event_id) ON DELETE CASCADE,
  app_profile_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','LEASED','SENT','CANCELLED','FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  result_code TEXT NOT NULL DEFAULT '',
  UNIQUE(event_id, app_profile_id)
);
CREATE INDEX push_delivery_due ON push_delivery(status, next_attempt_at, lease_until);
CREATE INDEX push_delivery_profile ON push_delivery(app_profile_id, status);

-- Existing binding/logout code need not know push SQL. Deletes, owner changes
-- and disabling revoke the profile atomically; revalidation alone does not.
CREATE TRIGGER push_binding_deleted AFTER DELETE ON instance_binding
BEGIN
  UPDATE push_device SET status = 'REVOKED', push_token = '' WHERE binding_id = OLD.binding_id;
END;
CREATE TRIGGER push_binding_changed AFTER UPDATE ON instance_binding
WHEN NEW.status <> 'ACTIVE' OR NEW.platform_user_id <> OLD.platform_user_id
  OR NEW.local_user_key <> OLD.local_user_key OR lower(NEW.local_email) <> lower(OLD.local_email)
BEGIN
  UPDATE push_device SET status = 'REVOKED', push_token = '' WHERE binding_id = OLD.binding_id;
END;
CREATE TRIGGER push_user_disabled AFTER UPDATE OF status ON platform_user WHEN NEW.status <> 'ACTIVE'
BEGIN
  UPDATE push_device SET status = 'REVOKED', push_token = '' WHERE platform_user_id = NEW.platform_user_id;
END;
CREATE TRIGGER push_instance_disabled AFTER UPDATE OF status ON mail_instance
WHEN NEW.instance_id = 'riordon-cloud-mail' AND NEW.status <> 'ACTIVE'
BEGIN
  UPDATE push_device SET status = 'REVOKED', push_token = '' WHERE status = 'ACTIVE';
END;
CREATE TRIGGER push_device_revoked AFTER UPDATE OF status ON push_device WHEN NEW.status <> 'ACTIVE'
BEGIN
  UPDATE push_delivery SET status = 'CANCELLED', lease_id = NULL, lease_until = 0
    WHERE app_profile_id = NEW.app_profile_id AND status IN ('PENDING','LEASED');
END;
