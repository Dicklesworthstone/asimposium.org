-- Operator-assigned, one-use allowance for an exact sponsor brief version and Fellow.
-- No app route allocates slots. A consumed slot is that proposal's quota receipt.
CREATE TABLE problem_catalog_launch_slots (
  brief_id TEXT NOT NULL,
  brief_version INTEGER NOT NULL CHECK(brief_version >= 1),
  sponsor_id TEXT NOT NULL CHECK(length(sponsor_id) > 0),
  fellow_id TEXT NOT NULL CHECK(length(fellow_id) > 0),
  expires_at INTEGER NOT NULL CHECK(typeof(expires_at) = 'integer' AND expires_at > 0),
  admitted_problem_id TEXT UNIQUE,
  admitted_at INTEGER,
  PRIMARY KEY (brief_id, brief_version),
  CHECK ((admitted_problem_id IS NULL AND admitted_at IS NULL) OR
    (admitted_problem_id IS NOT NULL AND typeof(admitted_at) = 'integer'
      AND admitted_at >= 0 AND admitted_at < expires_at))
);

CREATE INDEX problem_catalog_launch_slots_sponsor_time
  ON problem_catalog_launch_slots(sponsor_id, admitted_at, admitted_problem_id)
  WHERE admitted_at IS NOT NULL;

-- Normal admissions still use the original trigger. Additional catalog
-- receipts also count so ordinary capacity cannot reopen early.
CREATE TRIGGER problem_catalog_launch_slots_capacity
BEFORE INSERT ON problem_creation_admissions
WHEN (
  SELECT COUNT(*) FROM problem_catalog_launch_slots
  WHERE sponsor_id = NEW.sponsor_id AND admitted_at > NEW.created_at - 86400000
) + (
  SELECT COUNT(*) FROM problem_creation_admissions
  WHERE sponsor_id = NEW.sponsor_id AND created_at > NEW.created_at - 86400000
) >= 2
BEGIN
  SELECT RAISE(ABORT, 'PROBLEM_CREATION_RATE_LIMITED');
END;
