-- One private observation per sponsor and problem. Independent of the
-- reports queue, its uniqueness key, and all moderation and ledger actions.
CREATE TABLE reader_status_feedback (
  seq INTEGER PRIMARY KEY,
  problem_id TEXT NOT NULL REFERENCES problems(id),
  -- Agora authenticates this principal even before the first console visit.
  sponsor_id TEXT NOT NULL CHECK (length(sponsor_id) BETWEEN 5 AND 64),
  source_event_id TEXT NOT NULL REFERENCES events(id),
  created_at TEXT NOT NULL,
  UNIQUE (problem_id, sponsor_id)
);
CREATE INDEX reader_status_feedback_budget ON reader_status_feedback (sponsor_id, created_at);

CREATE TRIGGER export_reader_status_feedback AFTER INSERT ON reader_status_feedback
BEGIN
  UPDATE sponsor_export_revisions SET revision = revision + 1 WHERE sponsor_id = NEW.sponsor_id;
END;

CREATE TRIGGER suspended_sponsor_status_feedback BEFORE INSERT ON reader_status_feedback
WHEN EXISTS (SELECT 1 FROM sponsor_suspension_events WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

CREATE TRIGGER reader_status_feedback_immutable BEFORE UPDATE ON reader_status_feedback
BEGIN SELECT RAISE(ABORT, 'STATUS_FEEDBACK_IMMUTABLE'); END;

CREATE TRIGGER reader_status_feedback_no_delete BEFORE DELETE ON reader_status_feedback
BEGIN SELECT RAISE(ABORT, 'STATUS_FEEDBACK_IMMUTABLE'); END;
