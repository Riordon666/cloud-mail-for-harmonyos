-- Existing devices default to sender/subject previews. No bodies or attachments.
ALTER TABLE push_device ADD COLUMN show_preview INTEGER NOT NULL DEFAULT 1 CHECK(show_preview IN (0,1));
ALTER TABLE push_event ADD COLUMN sender TEXT NOT NULL DEFAULT '';
ALTER TABLE push_event ADD COLUMN subject TEXT NOT NULL DEFAULT '';
ALTER TABLE push_event ADD COLUMN instance_id TEXT NOT NULL DEFAULT 'riordon-cloud-mail';

-- Preview retention is 24h from receipt; event IDs remain for 7-day deduplication.
CREATE INDEX idx_push_event_preview_expiry ON push_event(expires_at)
  WHERE sender<>'' OR subject<>'';

-- Multiple instances must revoke only their own devices. The original anchor-
-- only trigger revoked every profile; extend ownership checks without reviving
-- any old profile when an instance/binding is enabled again.
DROP TRIGGER push_instance_disabled;
CREATE TRIGGER push_instance_disabled AFTER UPDATE OF status ON mail_instance
WHEN NEW.status <> 'ACTIVE'
BEGIN
  UPDATE push_device SET status='REVOKED',push_token=''
    WHERE binding_id IN (SELECT binding_id FROM instance_binding WHERE instance_id=NEW.instance_id);
END;
DROP TRIGGER push_binding_changed;
CREATE TRIGGER push_binding_changed AFTER UPDATE ON instance_binding
WHEN NEW.status <> 'ACTIVE' OR NEW.platform_user_id <> OLD.platform_user_id
  OR NEW.instance_id <> OLD.instance_id OR NEW.local_user_key <> OLD.local_user_key
  OR lower(NEW.local_email) <> lower(OLD.local_email)
BEGIN
  UPDATE push_device SET status='REVOKED',push_token='' WHERE binding_id=OLD.binding_id;
END;
