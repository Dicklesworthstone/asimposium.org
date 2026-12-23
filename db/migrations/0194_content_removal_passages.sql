-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-r8l): only triggers are replaced and one column is added. No row
-- and no table goes.
--
-- A removal clears the private draft that became the removed object as a whole. In every other
-- private copy of the same author and sponsor only the removed words may go: a draft about
-- something else must not vanish because both use one common sentence. Migration 0191 allowed
-- nothing but the marker in every text column. The exceptions for private copies now ask
-- instead that a removal which is still open names the row. A removal opens and is sealed in
-- one transaction, so after it the guard is closed again. Ids, versions, authors and times
-- still never change.

-- What the command did not look at, in numbers: the answer names it every time.
ALTER TABLE content_removals ADD COLUMN incomplete_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(incomplete_json) AND json_type(incomplete_json) = 'object');

DROP TRIGGER content_removals_seal_once;
CREATE TRIGGER content_removals_seal_once BEFORE UPDATE ON content_removals
WHEN NOT (
  OLD.sealed_at IS NULL AND NEW.sealed_at = OLD.created_at
  AND NEW.removal_id IS OLD.removal_id AND NEW.operator_id IS OLD.operator_id
  AND NEW.problem_id IS OLD.problem_id AND NEW.target_kind IS OLD.target_kind
  AND NEW.target_id IS OLD.target_id AND NEW.category IS OLD.category
  AND NEW.audit_event_id IS OLD.audit_event_id
  AND NEW.idempotency_key_hash IS OLD.idempotency_key_hash
  AND NEW.request_digest IS OLD.request_digest
  AND NEW.step_up_authenticated_at IS OLD.step_up_authenticated_at
  AND NEW.event_count IS OLD.event_count AND NEW.created_at IS OLD.created_at
  AND NEW.incomplete_json IS OLD.incomplete_json
  AND (SELECT COUNT(*) FROM content_redactions WHERE removal_id = OLD.removal_id) = OLD.event_count
  AND NOT EXISTS (SELECT 1 FROM content_redactions r LEFT JOIN event_content c ON c.event_id = r.event_id
    WHERE r.removal_id = OLD.removal_id AND c.redacted_at IS NULL)
)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

DROP TRIGGER workshop_revisions_immutable;
CREATE TRIGGER workshop_revisions_immutable BEFORE UPDATE ON workshop_revisions
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
    WHERE h.sealed_at IS NULL AND r.table_name = 'workshop_revisions' AND r.outcome = 'cleared'
      AND r.row_key = OLD.workshop_id || '/' || OLD.version)
  AND NEW.workshop_id IS OLD.workshop_id AND NEW.version IS OLD.version AND NEW.problem_id IS OLD.problem_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.session_id IS OLD.session_id AND NEW.type IS OLD.type
  AND NEW.revise_action IS OLD.revise_action AND NEW.created_at IS OLD.created_at
  AND NEW.acting_sponsor_id IS OLD.acting_sponsor_id
  AND NEW.publication_event_id IS OLD.publication_event_id
)
BEGIN SELECT RAISE(ABORT, 'WORKSHOP_REVISION_IMMUTABLE'); END;

DROP TRIGGER workshop_revision_immutable;
CREATE TRIGGER workshop_revision_immutable
BEFORE UPDATE ON workshop_objects
WHEN NEW.workshop_id IS NOT OLD.workshop_id
  OR NEW.fellow_id IS NOT OLD.fellow_id
  OR NEW.session_id IS NOT OLD.session_id
  OR NEW.problem_id IS NOT OLD.problem_id
  OR (
    NEW.revision_json IS NOT OLD.revision_json
    AND (
      NEW.current_version IS NOT OLD.current_version + 1
      OR NEW.workshop_seq <= OLD.workshop_seq
      OR NOT EXISTS (
        SELECT 1 FROM workshop_revisions r
        WHERE r.workshop_id = OLD.workshop_id
          AND r.version = OLD.current_version
          AND r.problem_id = OLD.problem_id
          AND r.fellow_id = OLD.fellow_id
          AND r.revision_json IS OLD.revision_json
      )
    )
    AND NOT (
      NEW.current_version IS OLD.current_version AND NEW.workshop_seq IS OLD.workshop_seq
      AND EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
        WHERE h.sealed_at IS NULL AND r.table_name = 'workshop_objects' AND r.outcome = 'cleared'
          AND r.row_key = OLD.workshop_id)
    )
  )
BEGIN SELECT RAISE(ABORT, 'WORKSHOP_REVISION_IMMUTABLE'); END;

DROP TRIGGER suspended_sponsor_workshop_revise;
CREATE TRIGGER suspended_sponsor_workshop_revise BEFORE UPDATE ON workshop_objects
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
  AND NOT (
    NEW.workshop_id IS OLD.workshop_id AND NEW.fellow_id IS OLD.fellow_id
    AND NEW.problem_id IS OLD.problem_id AND NEW.session_id IS OLD.session_id AND NEW.type IS OLD.type
    AND NEW.workshop_seq IS OLD.workshop_seq AND NEW.current_version IS OLD.current_version
    AND NEW.state IS OLD.state AND NEW.force_note IS OLD.force_note
    AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
      WHERE h.sealed_at IS NULL AND r.table_name = 'workshop_objects' AND r.outcome = 'cleared'
        AND r.row_key = OLD.workshop_id)
  )
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

DROP TRIGGER suspended_sponsor_session_work;
CREATE TRIGGER suspended_sponsor_session_work
BEFORE UPDATE OF last_heartbeat_at, last_activity_at, handback ON sessions
WHEN (NEW.last_heartbeat_at IS NOT OLD.last_heartbeat_at
    OR NEW.last_activity_at IS NOT OLD.last_activity_at
    OR NEW.handback IS NOT OLD.handback)
  AND EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.fellow_id)
  AND NOT (NEW.last_heartbeat_at IS OLD.last_heartbeat_at
    AND NEW.last_activity_at IS OLD.last_activity_at AND NEW.handback IS NULL
    AND NEW.problem_id IS OLD.problem_id
    AND EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id))
  AND NOT (NEW.last_heartbeat_at IS OLD.last_heartbeat_at
    AND NEW.last_activity_at IS OLD.last_activity_at AND NEW.problem_id IS OLD.problem_id
    AND EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
      WHERE h.sealed_at IS NULL AND r.table_name = 'sessions' AND r.outcome = 'cleared'
        AND r.row_key = OLD.session_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

DROP TRIGGER suspended_sponsor_brief_update;
CREATE TRIGGER suspended_sponsor_brief_update BEFORE UPDATE ON sponsor_problem_briefs
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
  AND NOT (
    NEW.id IS OLD.id AND NEW.sponsor_id IS OLD.sponsor_id
    AND NEW.assigned_fellow_id IS OLD.assigned_fellow_id AND NEW.areas IS OLD.areas
    AND NEW.status IS OLD.status AND NEW.version IS OLD.version
    AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
      WHERE h.sealed_at IS NULL AND r.table_name = 'sponsor_problem_briefs' AND r.outcome = 'cleared'
        AND r.row_key = OLD.id)
  )
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

-- The digest of a proposal belongs to its text: it is taken again with it.
DROP TRIGGER problem_statement_proposal_immutable;
CREATE TRIGGER problem_statement_proposal_immutable BEFORE UPDATE ON problem_statement_proposals
WHEN (NEW.proposal_id IS NOT OLD.proposal_id OR NEW.problem_id IS NOT OLD.problem_id
  OR NEW.fellow_id IS NOT OLD.fellow_id OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.model_self_declared IS NOT OLD.model_self_declared
  OR NEW.harness IS NOT OLD.harness OR NEW.base_statement_version IS NOT OLD.base_statement_version
  OR NEW.payload_json IS NOT OLD.payload_json OR NEW.payload_digest IS NOT OLD.payload_digest
  OR NEW.created_at IS NOT OLD.created_at OR OLD.accepted_at IS NOT NULL)
  AND NOT (
    NEW.proposal_id IS OLD.proposal_id AND NEW.problem_id IS OLD.problem_id
    AND NEW.fellow_id IS OLD.fellow_id AND NEW.sponsor_id IS OLD.sponsor_id
    AND NEW.session_id IS OLD.session_id AND NEW.model_self_declared IS OLD.model_self_declared
    AND NEW.harness IS OLD.harness AND NEW.base_statement_version IS OLD.base_statement_version
    AND NEW.created_at IS OLD.created_at
    AND NEW.accepted_statement_version IS OLD.accepted_statement_version
    AND NEW.accepted_event_id IS OLD.accepted_event_id AND NEW.accepted_at IS OLD.accepted_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
      WHERE h.sealed_at IS NULL AND r.table_name = 'problem_statement_proposals' AND r.outcome = 'cleared'
        AND r.row_key = OLD.proposal_id)
  )
BEGIN SELECT RAISE(ABORT, 'STATEMENT_PROPOSAL_IMMUTABLE'); END;
