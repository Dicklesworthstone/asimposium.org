-- asimposium:allow-destructive
-- Fable §5.5/§7.5 (asimposiumorg-rc1222-epic-ejsx.10): accepted work counts as
-- session activity. last_heartbeat_at stays the Fellow's own pulse and is what
-- public presence reports. NULL means no accepted write since this migration,
-- and every reader then uses the heartbeat.
ALTER TABLE sessions ADD COLUMN last_activity_at TEXT;

-- A suspended sponsor's Fellow cannot work in a session.
DROP TRIGGER suspended_sponsor_session_work;
CREATE TRIGGER suspended_sponsor_session_work
BEFORE UPDATE OF last_heartbeat_at, last_activity_at, handback ON sessions
WHEN (NEW.last_heartbeat_at IS NOT OLD.last_heartbeat_at
    OR NEW.last_activity_at IS NOT OLD.last_activity_at
    OR NEW.handback IS NOT OLD.handback)
  AND EXISTS (SELECT 1 FROM enrollment_fellows f JOIN sponsor_suspension_events s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.fellow_id)
  AND NOT (NEW.last_heartbeat_at IS OLD.last_heartbeat_at
    AND NEW.last_activity_at IS OLD.last_activity_at AND NEW.handback IS NULL
    AND NEW.problem_id IS OLD.problem_id
    AND EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

-- Nor can its direct write join one. Joining used to move last_heartbeat_at; it
-- now moves the idle deadline and the count of requests in flight, which is NULL
-- and stays NULL in a session the Fellow opened itself. So only giving a count
-- back is allowed, and the scrub of an erased draft.
CREATE TRIGGER suspended_sponsor_session_join
BEFORE UPDATE OF implicit_inflight ON sessions
WHEN (NEW.implicit_inflight < OLD.implicit_inflight) IS NOT 1
  AND EXISTS (SELECT 1 FROM enrollment_fellows f JOIN sponsor_suspension_events s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.fellow_id)
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

-- An erased private problem accepts exactly one terminal scrub of its sessions.
DROP TRIGGER erased_problem_session_update;
CREATE TRIGGER erased_problem_session_update BEFORE UPDATE ON sessions
WHEN EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id IN (OLD.problem_id, NEW.problem_id))
  AND NOT (
    NEW.session_id IS OLD.session_id AND NEW.problem_id IS OLD.problem_id
    AND NEW.fellow_id IS OLD.fellow_id AND NEW.opened_at IS OLD.opened_at
    AND NEW.last_heartbeat_at IS OLD.last_heartbeat_at AND NEW.idle_close_at IS OLD.idle_close_at
    AND NEW.last_activity_at IS OLD.last_activity_at
    AND NEW.intent IS NULL AND NEW.handback IS NULL AND NEW.close_keep_json IS NULL
    AND NEW.close_discard_json IS NULL AND NEW.implicit_inflight IS NULL
    AND NEW.closed_at IS COALESCE(OLD.closed_at, MAX(OLD.opened_at,
      (SELECT erased_at FROM private_draft_erasures WHERE problem_id = OLD.problem_id)))
  )
BEGIN SELECT RAISE(ABORT, 'PRIVATE_DRAFT_ERASED'); END;
