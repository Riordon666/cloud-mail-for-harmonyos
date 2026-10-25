-- Upgrade existing single-mailbox profiles in place; no credentials are copied.
ALTER TABLE push_device ADD COLUMN multi_mailbox INTEGER NOT NULL DEFAULT 0 CHECK(multi_mailbox IN (0,1));
ALTER TABLE push_device ADD COLUMN last_success_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE push_poll_source ADD COLUMN last_success_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE push_poll_source ADD COLUMN last_error_code TEXT NOT NULL DEFAULT '';
ALTER TABLE push_webhook_wake ADD COLUMN first_requested_at INTEGER NOT NULL DEFAULT 0;
UPDATE push_webhook_wake SET first_requested_at=requested_at;
-- A revoke may arrive before a timed-out registration commits. Store only the
-- exact scoped proof hash; a wrong proof cannot block the genuine registration.
CREATE TABLE push_registration_revocation (
  device_id TEXT NOT NULL,
  app_profile_id TEXT NOT NULL,
  revoke_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(device_id,app_profile_id,revoke_hash)
);
CREATE INDEX push_registration_revocation_expiry ON push_registration_revocation(expires_at);
DROP INDEX push_device_active_device;
DROP INDEX push_device_active_token;
CREATE UNIQUE INDEX push_device_active_binding ON push_device(device_id,binding_id) WHERE status='ACTIVE';
CREATE INDEX push_device_active_token_owner ON push_device(token_hash,device_id,platform_user_id) WHERE status='ACTIVE';
CREATE INDEX push_device_active_owner_device ON push_device(platform_user_id,device_id) WHERE status='ACTIVE';

-- Ownership and replacement happen in the INSERT transaction, not in a separate
-- preflight UPDATE that could retire a working profile when the new write fails.
CREATE TRIGGER push_device_insert_guard BEFORE INSERT ON push_device WHEN NEW.status='ACTIVE'
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM push_registration_revocation r WHERE r.device_id=NEW.device_id
    AND r.app_profile_id=NEW.app_profile_id AND r.revoke_hash=NEW.revoke_hash
    AND r.expires_at>CAST(strftime('%s','now') AS INTEGER)*1000)
    THEN RAISE(ABORT,'push_registration_revoked') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM push_device d WHERE d.status='ACTIVE' AND
    ((d.device_id=NEW.device_id AND d.platform_user_id<>NEW.platform_user_id) OR
      (d.token_hash=NEW.token_hash AND (d.device_id<>NEW.device_id OR d.platform_user_id<>NEW.platform_user_id))))
    THEN RAISE(ABORT,'push_owner_conflict') END;
  UPDATE push_device SET status='REVOKED',push_token='',updated_at=NEW.updated_at
    WHERE device_id=NEW.device_id AND platform_user_id=NEW.platform_user_id AND status='ACTIVE'
      AND app_profile_id<>NEW.app_profile_id AND
      (NEW.multi_mailbox=0 OR multi_mailbox=0 OR binding_id=NEW.binding_id)
      AND NOT EXISTS(SELECT 1 FROM push_device WHERE app_profile_id=NEW.app_profile_id);
  SELECT CASE WHEN (SELECT COUNT(*) FROM push_device WHERE device_id=NEW.device_id AND status='ACTIVE'
      AND app_profile_id<>NEW.app_profile_id)>=10 THEN RAISE(ABORT,'push_profile_limit') END;
  SELECT CASE WHEN (SELECT COUNT(DISTINCT device_id) FROM push_device
      WHERE platform_user_id=NEW.platform_user_id AND status='ACTIVE' AND device_id<>NEW.device_id)>=10
    THEN RAISE(ABORT,'push_device_limit') END;
END;
CREATE TRIGGER push_device_update_guard BEFORE UPDATE ON push_device WHEN NEW.status='ACTIVE'
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM push_registration_revocation r WHERE r.device_id=NEW.device_id
    AND r.app_profile_id=NEW.app_profile_id AND r.revoke_hash=NEW.revoke_hash
    AND r.expires_at>CAST(strftime('%s','now') AS INTEGER)*1000)
    THEN RAISE(ABORT,'push_registration_revoked') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM push_device d WHERE d.status='ACTIVE' AND d.app_profile_id<>NEW.app_profile_id AND
    ((d.device_id=NEW.device_id AND (d.platform_user_id<>NEW.platform_user_id OR NEW.multi_mailbox=0 OR d.multi_mailbox=0)) OR
      (d.token_hash=NEW.token_hash AND (d.device_id<>NEW.device_id OR d.platform_user_id<>NEW.platform_user_id))))
    THEN RAISE(ABORT,'push_owner_conflict') END;
END;

-- A Huawei token belongs to the application installation, not one mailbox.
-- Rotate sibling subscriptions atomically and invalidate every queued old-token
-- snapshot. Their mailbox credentials/consent and expiry are not extended.
CREATE TRIGGER push_device_token_inserted AFTER INSERT ON push_device WHEN NEW.status='ACTIVE'
BEGIN
  UPDATE push_device SET push_token=NEW.push_token,token_hash=NEW.token_hash,
    updated_at=MAX(updated_at+1,NEW.updated_at)
    WHERE device_id=NEW.device_id AND platform_user_id=NEW.platform_user_id AND status='ACTIVE'
      AND app_profile_id<>NEW.app_profile_id AND token_hash<>NEW.token_hash;
END;
CREATE TRIGGER push_device_token_updated AFTER UPDATE OF token_hash ON push_device
WHEN NEW.status='ACTIVE' AND NEW.token_hash<>OLD.token_hash
BEGIN
  UPDATE push_delivery SET status='CANCELLED',lease_id=NULL,lease_until=0
    WHERE app_profile_id=NEW.app_profile_id AND token_hash<>NEW.token_hash AND status IN ('PENDING','LEASED');
  UPDATE push_device SET push_token=NEW.push_token,token_hash=NEW.token_hash,
    updated_at=MAX(updated_at+1,NEW.updated_at)
    WHERE device_id=NEW.device_id AND platform_user_id=NEW.platform_user_id AND status='ACTIVE'
      AND app_profile_id<>NEW.app_profile_id AND token_hash<>NEW.token_hash;
END;
