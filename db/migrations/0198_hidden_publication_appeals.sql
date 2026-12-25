-- ejsx.93: a sponsor is told when a publication of theirs is hidden, and can ask
-- once for a review by another operator.

-- One hiding lasts from the control that hid a publication until the next one
-- that shows it again. A later decision that keeps it hidden belongs to the same
-- hiding, so the first control gives it a stable id. Versions of one target are
-- consecutive. The accountable sponsor is the one named on the publication, and
-- for a problem its owner.
CREATE VIEW publication_hidings AS
SELECT h.control_id AS hiding_id, h.problem_id, h.target_kind, h.target_ref,
  h.version AS first_version, h.created_at AS hidden_at, h.actor AS hidden_by,
  shown.created_at AS shown_at,
  latest.control_id AS latest_control_id, latest.reason_category AS category, latest.reason,
  -- The operator who decided it. Reports and a problem's own sponsor are not one.
  CASE WHEN latest.source = 'operator' AND latest.actor_kind IS NOT 'sponsor'
    THEN latest.actor END AS operator_id,
  CASE WHEN h.target_kind = 'problem'
    THEN (SELECT p.sponsor_id FROM problems p WHERE p.id = h.problem_id)
    ELSE created.actor_sponsor_id END AS sponsor_id,
  created.actor_fellow_id AS fellow_id
FROM (
  SELECT first.*, (SELECT MIN(later.version) FROM content_controls later
      WHERE later.problem_id = first.problem_id AND later.target_ref = first.target_ref
        AND later.version > first.version AND later.visibility = 'visible') AS shown_version,
    (SELECT MAX(newest.version) FROM content_controls newest
      WHERE newest.problem_id = first.problem_id AND newest.target_ref = first.target_ref) AS newest_version
  FROM content_controls first
  WHERE first.visibility = 'hidden' AND NOT EXISTS (SELECT 1 FROM content_controls before
    WHERE before.problem_id = first.problem_id AND before.target_ref = first.target_ref
      AND before.version = first.version - 1 AND before.visibility = 'hidden')
) h
JOIN content_controls latest ON latest.problem_id = h.problem_id AND latest.target_ref = h.target_ref
  AND latest.version = COALESCE(h.shown_version - 1, h.newest_version)
LEFT JOIN content_controls shown ON shown.problem_id = h.problem_id AND shown.target_ref = h.target_ref
  AND shown.version = h.shown_version
LEFT JOIN events created ON h.target_kind <> 'problem' AND created.id = (
  SELECT e.id FROM events e WHERE e.problem_id = h.problem_id AND e.object_id = h.target_ref
    AND e.object_kind = h.target_kind ORDER BY e.seq LIMIT 1);

-- The same record as sponsor_screening_case_appeals keeps for a held text.
CREATE TABLE hidden_publication_appeals (
  appeal_id TEXT PRIMARY KEY CHECK (appeal_id GLOB 'AP-*'),
  case_id TEXT NOT NULL UNIQUE REFERENCES content_controls(control_id),
  sponsor_id TEXT NOT NULL REFERENCES sponsors(sponsor_id),
  statement TEXT NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  submitted_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'released', 'upheld')),
  decided_at TEXT,
  decided_by TEXT,
  decision_reason TEXT,
  decision_key_hash TEXT,
  decision_digest TEXT,
  audit_event_id TEXT UNIQUE,
  UNIQUE (sponsor_id, key_hash),
  CHECK (
    (state = 'pending' AND decided_at IS NULL AND decided_by IS NULL AND
      decision_reason IS NULL AND decision_key_hash IS NULL AND decision_digest IS NULL AND audit_event_id IS NULL)
    OR (state <> 'pending' AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND
      decision_reason IS NOT NULL AND length(decision_reason) BETWEEN 20 AND 1000 AND
      decision_key_hash IS NOT NULL AND length(decision_key_hash) = 64 AND
      decision_digest IS NOT NULL AND length(decision_digest) = 64 AND audit_event_id IS NOT NULL)
  )
);
CREATE INDEX hidden_publication_appeals_pending_idx
  ON hidden_publication_appeals (state, submitted_at, appeal_id);

-- Only the accountable sponsor asks, while it is hidden, and not about what it hid itself.
CREATE TRIGGER hidden_publication_appeal_authorized_insert
BEFORE INSERT ON hidden_publication_appeals
WHEN NEW.state <> 'pending' OR NOT EXISTS (
  SELECT 1 FROM publication_hidings h JOIN sponsors s ON s.sponsor_id = h.sponsor_id
   WHERE h.hiding_id = NEW.case_id AND h.shown_at IS NULL
     AND h.sponsor_id = NEW.sponsor_id AND h.hidden_by <> NEW.sponsor_id
     AND s.tombstoned_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'APPEAL_CASE_UNAVAILABLE'); END;

CREATE TRIGGER hidden_publication_appeal_immutable
BEFORE UPDATE ON hidden_publication_appeals
WHEN NEW.appeal_id IS NOT OLD.appeal_id
  OR NEW.case_id IS NOT OLD.case_id
  OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.request_digest IS NOT OLD.request_digest
  OR NEW.key_hash IS NOT OLD.key_hash
  OR NEW.submitted_at IS NOT OLD.submitted_at
  OR (NEW.statement IS NOT OLD.statement AND NOT (
    NEW.statement = '[erased]' AND EXISTS (
      SELECT 1 FROM sponsors s WHERE s.sponsor_id = OLD.sponsor_id AND s.tombstoned_at IS NOT NULL)
  ) AND NOT (
    NEW.statement = '[removed by the site operator]' AND NEW.state IS OLD.state
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'hidden_publication_appeals'
      AND outcome = 'cleared' AND row_key = OLD.appeal_id)
  ))
  OR (OLD.state <> 'pending' AND (
    NEW.state IS NOT OLD.state
    OR NEW.decided_at IS NOT OLD.decided_at
    OR NEW.decided_by IS NOT OLD.decided_by
    OR NEW.decision_reason IS NOT OLD.decision_reason
    OR NEW.decision_key_hash IS NOT OLD.decision_key_hash
    OR NEW.decision_digest IS NOT OLD.decision_digest
    OR NEW.audit_event_id IS NOT OLD.audit_event_id
  ))
BEGIN SELECT RAISE(ABORT, 'APPEAL_RECORD_IMMUTABLE'); END;

-- While it is hidden, an operator decides who had no part in hiding it and does
-- not stand behind the publication.
CREATE TRIGGER hidden_publication_appeal_decision_authorized
BEFORE UPDATE OF state ON hidden_publication_appeals
WHEN NEW.state <> OLD.state AND (
  NEW.state = 'pending' OR NEW.decided_by = NEW.sponsor_id
  OR NOT EXISTS (
    SELECT 1 FROM publication_hidings h JOIN sponsors s ON s.sponsor_id = NEW.sponsor_id
     WHERE h.hiding_id = NEW.case_id AND h.shown_at IS NULL AND s.tombstoned_at IS NULL)
  OR EXISTS (
    SELECT 1 FROM content_controls first JOIN content_controls c
      ON c.problem_id = first.problem_id AND c.target_ref = first.target_ref
     WHERE first.control_id = NEW.case_id AND c.version >= first.version AND c.actor = NEW.decided_by)
)
BEGIN SELECT RAISE(ABORT, 'APPEAL_REVIEW_AUTHORITY_CHANGED'); END;

CREATE TRIGGER hidden_publication_appeal_no_delete
BEFORE DELETE ON hidden_publication_appeals
BEGIN SELECT RAISE(ABORT, 'APPEAL_RECORD_IMMUTABLE'); END;

CREATE TRIGGER hidden_publication_appeal_account_erasure
AFTER UPDATE OF tombstoned_at ON sponsors
WHEN NEW.tombstoned_at IS NOT NULL
BEGIN
  UPDATE hidden_publication_appeals SET statement = '[erased]' WHERE sponsor_id = NEW.sponsor_id;
END;
