ALTER TABLE mail_instance ADD COLUMN lifecycle_version INTEGER NOT NULL DEFAULT 1;

-- Every stop/restart invalidates identity probes started in the prior lifecycle.
CREATE TRIGGER mail_instance_lifecycle_changed AFTER UPDATE OF status ON mail_instance
WHEN NEW.status <> OLD.status
BEGIN
  UPDATE mail_instance SET lifecycle_version = OLD.lifecycle_version + 1
    WHERE instance_id = NEW.instance_id;
END;

CREATE TABLE legacy_import_lease (
  instance_id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
