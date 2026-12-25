-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-cm5): lossless row-copying rebuild of sponsor_suspension_events
-- (copy to a side table, DROP, CREATE under the same name, INSERT the rows back, restore
-- every trigger), so that a suspension can name its second reason.
-- Fable §9.1: three strikes, or one egregious case, suspend a sponsor. A strike is an
-- operator's reviewed decision about one text of a Fellow that a person had rejected.
--
-- As in 0190, the checks of the tables that refer to this one are deferred to the commit,
-- and no table is renamed, so no other trigger or view has to be dropped.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE sponsor_strikes (
  strike_id TEXT PRIMARY KEY CHECK (length(strike_id) = 29 AND substr(strike_id, 1, 3) = 'SX-'
    AND substr(strike_id, 4) NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  sponsor_id TEXT NOT NULL REFERENCES sponsors(sponsor_id),
  operator_id TEXT NOT NULL CHECK (length(operator_id) BETWEEN 5 AND 64),
  -- One case is one strike at most, whatever becomes of it.
  reviewed_case_id TEXT NOT NULL UNIQUE REFERENCES screening_cases(case_id),
  -- Which strike it was when it was recorded, counting only those that stood then.
  number INTEGER NOT NULL CHECK (typeof(number) = 'integer' AND number BETWEEN 1 AND 3),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 1000),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 1 AND 9007199254740991),
  step_up_authenticated_at INTEGER NOT NULL CHECK (typeof(step_up_authenticated_at) = 'integer'
    AND created_at / 1000 - step_up_authenticated_at BETWEEN 0 AND 900),
  idempotency_key_hash TEXT NOT NULL CHECK (length(idempotency_key_hash) = 64 AND idempotency_key_hash NOT GLOB '*[^a-f0-9]*'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'),
  UNIQUE (operator_id, sponsor_id, idempotency_key_hash)
);
CREATE INDEX sponsor_strikes_newest ON sponsor_strikes (sponsor_id, created_at DESC);

CREATE TABLE sponsor_suspension_events_before_strikes AS SELECT * FROM sponsor_suspension_events;
DROP TABLE sponsor_suspension_events;
CREATE TABLE sponsor_suspension_events (
  event_id TEXT PRIMARY KEY CHECK (length(event_id) = 29 AND substr(event_id, 1, 3) = 'SS-'
    AND substr(event_id, 4) NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  sponsor_id TEXT NOT NULL REFERENCES sponsors(sponsor_id),
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
  action TEXT NOT NULL DEFAULT 'suspended' CHECK (action IN ('suspended', 'reinstated')),
  operator_id TEXT NOT NULL CHECK (length(operator_id) BETWEEN 5 AND 64),
  reviewed_case_id TEXT NOT NULL REFERENCES screening_cases(case_id),
  -- A reinstatement names the one suspension it ends.
  reverses_event_id TEXT UNIQUE REFERENCES sponsor_suspension_events(event_id),
  basis TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 1000),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 1 AND 9007199254740991),
  step_up_authenticated_at INTEGER NOT NULL CHECK (typeof(step_up_authenticated_at) = 'integer'
    AND created_at / 1000 - step_up_authenticated_at BETWEEN 0 AND 900),
  idempotency_key_hash TEXT NOT NULL CHECK (length(idempotency_key_hash) = 64 AND idempotency_key_hash NOT GLOB '*[^a-f0-9]*'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'),
  paused_fellows INTEGER NOT NULL CHECK (typeof(paused_fellows) = 'integer' AND paused_fellows >= 0),
  revoked_credentials INTEGER NOT NULL CHECK (typeof(revoked_credentials) = 'integer' AND revoked_credentials >= 0),
  cancelled_enrollments INTEGER NOT NULL CHECK (typeof(cancelled_enrollments) = 'integer' AND cancelled_enrollments >= 0),
  cancelled_transfers INTEGER NOT NULL CHECK (typeof(cancelled_transfers) = 'integer' AND cancelled_transfers >= 0),
  UNIQUE (sponsor_id, revision),
  UNIQUE (operator_id, sponsor_id, idempotency_key_hash),
  CHECK (
    (action = 'suspended' AND revision % 2 = 1 AND reverses_event_id IS NULL
      AND basis IN ('egregious-reviewed-case', 'three-strikes'))
    OR (action = 'reinstated' AND revision % 2 = 0 AND reverses_event_id IS NOT NULL
      AND basis IN ('won-appeal', 'stated-error', 'account-recovered')
      AND paused_fellows = 0 AND revoked_credentials = 0
      AND cancelled_enrollments = 0 AND cancelled_transfers = 0)
  )
);
INSERT INTO sponsor_suspension_events (event_id, sponsor_id, revision, action, operator_id,
  reviewed_case_id, reverses_event_id, basis, reason, created_at, step_up_authenticated_at,
  idempotency_key_hash, request_digest, paused_fellows, revoked_credentials,
  cancelled_enrollments, cancelled_transfers)
SELECT event_id, sponsor_id, revision, action, operator_id, reviewed_case_id, reverses_event_id,
  basis, reason, created_at, step_up_authenticated_at, idempotency_key_hash, request_digest,
  paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers
FROM sponsor_suspension_events_before_strikes;
DROP TABLE sponsor_suspension_events_before_strikes;

-- The strikes that count. A won appeal takes its own strike away and leaves the others. A
-- suspension that ended for another reason, an operator's error or a recovered account,
-- starts the count again.
CREATE VIEW standing_sponsor_strikes AS
SELECT k.strike_id, k.sponsor_id, k.reviewed_case_id, k.created_at FROM sponsor_strikes k
WHERE NOT EXISTS (SELECT 1 FROM screening_case_appeals a
    WHERE a.case_id = k.reviewed_case_id AND a.state = 'released')
  AND NOT EXISTS (SELECT 1 FROM sponsor_suspension_events e
    WHERE e.sponsor_id = k.sponsor_id AND e.action = 'reinstated' AND e.basis <> 'won-appeal'
      AND e.created_at >= k.created_at);

CREATE TRIGGER sponsor_suspension_revision_guard
BEFORE INSERT ON sponsor_suspension_events
WHEN EXISTS (SELECT 1 FROM sponsor_suspension_events WHERE event_id = NEW.event_id)
  OR NEW.revision <> (SELECT COALESCE(MAX(revision), 0) + 1 FROM sponsor_suspension_events
    WHERE sponsor_id = NEW.sponsor_id)
  OR NEW.created_at <= (SELECT MAX(created_at) FROM sponsor_suspension_events
    WHERE sponsor_id = NEW.sponsor_id)
  OR NOT EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = NEW.sponsor_id AND tombstoned_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_NOT_CURRENT');
END;
-- A suspension rests on a rejected case that still stands: no won appeal, no reinstatement
-- that ended a suspension with it, and no strike that has stopped counting. A suspension for
-- three strikes also needs the three.
CREATE TRIGGER sponsor_suspension_current_guard
BEFORE INSERT ON sponsor_suspension_events
WHEN NEW.action = 'suspended' AND (
  NOT EXISTS (SELECT 1 FROM screening_cases WHERE case_id = NEW.reviewed_case_id
    AND sponsor_id = NEW.sponsor_id AND state = 'rejected' AND decided_by IS NOT NULL
    AND decided_at <= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'))
  OR EXISTS (SELECT 1 FROM screening_case_appeals
    WHERE case_id = NEW.reviewed_case_id AND state = 'released')
  OR EXISTS (SELECT 1 FROM sponsor_suspension_events
    WHERE reviewed_case_id = NEW.reviewed_case_id AND action = 'reinstated')
  OR EXISTS (SELECT 1 FROM sponsor_strikes k WHERE k.reviewed_case_id = NEW.reviewed_case_id
    AND NOT EXISTS (SELECT 1 FROM standing_sponsor_strikes v WHERE v.strike_id = k.strike_id))
  OR (NEW.basis = 'three-strikes'
    AND (SELECT COUNT(*) FROM standing_sponsor_strikes WHERE sponsor_id = NEW.sponsor_id) < 3)
  OR NEW.paused_fellows <> (SELECT COUNT(*) FROM enrollment_fellows
    WHERE sponsor_id = NEW.sponsor_id AND status IN ('active', 'suspicious_review'))
  OR NEW.revoked_credentials <> (SELECT COUNT(*) FROM fellow_tokens
    WHERE sponsor_id = NEW.sponsor_id AND revoked_at IS NULL)
  OR NEW.cancelled_enrollments <> (SELECT COUNT(*) FROM enrollment_records e
    WHERE e.sponsor_id = NEW.sponsor_id AND e.invalidated = 0 AND e.secret_expires_at > NEW.created_at
      AND NOT EXISTS (SELECT 1 FROM enrollment_proposals p WHERE p.enrollment_id = e.enrollment_id AND p.status <> 'pending'))
  OR NEW.cancelled_transfers <> (SELECT COUNT(*) FROM sponsor_fellow_transfers
    WHERE (source_sponsor_id = NEW.sponsor_id OR target_sponsor_id = NEW.sponsor_id) AND status = 'pending')
)
BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_NOT_CURRENT');
END;
-- A reinstatement ends the suspension in force and rests on that suspension's case. An appeal
-- also decides a suspension for three strikes when it took one of the three away.
CREATE TRIGGER sponsor_reinstatement_current_guard
BEFORE INSERT ON sponsor_suspension_events
WHEN NEW.action = 'reinstated' AND (
  NEW.operator_id = NEW.sponsor_id
  OR NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id
    AND event_id = NEW.reverses_event_id AND reviewed_case_id = NEW.reviewed_case_id)
  OR (NEW.basis = 'won-appeal' AND NOT EXISTS (SELECT 1 FROM screening_case_appeals
      WHERE case_id = NEW.reviewed_case_id AND state = 'released')
    AND NOT EXISTS (SELECT 1 FROM suspended_sponsors s WHERE s.sponsor_id = NEW.sponsor_id
      AND s.basis = 'three-strikes'
      AND (SELECT COUNT(*) FROM standing_sponsor_strikes v WHERE v.sponsor_id = s.sponsor_id) < 3))
)
BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_REINSTATEMENT_NOT_CURRENT');
END;
CREATE TRIGGER sponsor_suspension_immutable_update BEFORE UPDATE ON sponsor_suspension_events BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_IMMUTABLE');
END;
CREATE TRIGGER sponsor_suspension_immutable_delete BEFORE DELETE ON sponsor_suspension_events BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_IMMUTABLE');
END;
CREATE TRIGGER export_sponsor_suspension AFTER INSERT ON sponsor_suspension_events BEGIN
  UPDATE sponsor_export_revisions SET revision = revision + 1 WHERE sponsor_id = NEW.sponsor_id;
END;
CREATE TRIGGER herald_workshop_sponsor_suspension AFTER INSERT ON sponsor_suspension_events
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id IN (SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = NEW.sponsor_id);
END;
-- The suspension and all its consequences stay one statement (0109, 0125).
CREATE TRIGGER sponsor_suspension_apply AFTER INSERT ON sponsor_suspension_events
WHEN NEW.action = 'suspended'
BEGIN
  INSERT INTO operator_audit
    (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
  VALUES ('OA-' || substr(NEW.event_id, 4), (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit),
    NEW.operator_id, 'sponsor.suspended', NEW.sponsor_id, NEW.reason, NULL, NEW.request_digest,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'));
  INSERT INTO moderation_log (entry_id, seq, action, category, subject, problem_id, created_at)
  VALUES ('ML-' || substr(NEW.event_id, 4), (SELECT COALESCE(MAX(seq), 0) + 1 FROM moderation_log),
    'sponsor-suspended', 'reviewed-account-action', 'sponsor', NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'));
  UPDATE enrollment_fellows SET status = 'paused', suspension_event_id = NEW.event_id,
    status_changed_at = MAX(NEW.created_at, COALESCE(status_changed_at, created_at))
    WHERE sponsor_id = NEW.sponsor_id AND status IN ('active', 'suspicious_review');
  UPDATE fellow_tokens SET revocation_suspension_event_id = NEW.event_id,
    revoked_at = MAX(NEW.created_at, issued_at, COALESCE(last_used_at, issued_at))
    WHERE sponsor_id = NEW.sponsor_id AND revoked_at IS NULL;
  UPDATE enrollment_records SET invalidated = 1 WHERE sponsor_id = NEW.sponsor_id AND invalidated = 0;
  UPDATE enrollment_proposals SET status = 'denied' WHERE status = 'pending'
    AND enrollment_id IN (SELECT enrollment_id FROM enrollment_records WHERE sponsor_id = NEW.sponsor_id);
  UPDATE sponsor_fellow_transfers SET status = 'cancelled', resolved_at = MAX(NEW.created_at, created_at)
    WHERE status = 'pending' AND (source_sponsor_id = NEW.sponsor_id OR target_sponsor_id = NEW.sponsor_id);
  UPDATE fellow_rebinds SET status = 'superseded'
    WHERE sponsor_id = NEW.sponsor_id AND status IN ('awaiting-claim', 'awaiting-approval', 'approved');
END;
-- A reinstatement gives the sponsor their standing back and nothing else. Fellows
-- stay paused, revoked tokens stay revoked, and cancelled links stay cancelled: the
-- sponsor resumes each Fellow and issues a new token.
CREATE TRIGGER sponsor_reinstatement_apply AFTER INSERT ON sponsor_suspension_events
WHEN NEW.action = 'reinstated'
BEGIN
  INSERT INTO operator_audit
    (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
  VALUES ('OA-' || substr(NEW.event_id, 4), (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit),
    NEW.operator_id, 'sponsor.reinstated', NEW.sponsor_id, NEW.reason,
    (SELECT request_digest FROM sponsor_suspension_events WHERE event_id = NEW.reverses_event_id),
    NEW.request_digest, strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'));
  INSERT INTO moderation_log (entry_id, seq, action, category, subject, problem_id, created_at)
  VALUES ('ML-' || substr(NEW.event_id, 4), (SELECT COALESCE(MAX(seq), 0) + 1 FROM moderation_log),
    'sponsor-reinstated', 'reviewed-account-action', 'sponsor', NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'));
END;

-- A strike rests on the same kind of case as a suspension, once, for a sponsor in good
-- standing. Nobody records one against their own account.
CREATE TRIGGER sponsor_strike_current_guard
BEFORE INSERT ON sponsor_strikes
WHEN NEW.operator_id = NEW.sponsor_id
  OR NEW.number <> 1 + (SELECT COUNT(*) FROM standing_sponsor_strikes WHERE sponsor_id = NEW.sponsor_id)
  OR NOT EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = NEW.sponsor_id AND tombstoned_at IS NULL)
  OR EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
  OR NEW.created_at <= (SELECT MAX(created_at) FROM sponsor_suspension_events
    WHERE sponsor_id = NEW.sponsor_id)
  OR NOT EXISTS (SELECT 1 FROM screening_cases WHERE case_id = NEW.reviewed_case_id
    AND sponsor_id = NEW.sponsor_id AND state = 'rejected' AND decided_by IS NOT NULL
    AND decided_at <= strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch'))
  OR EXISTS (SELECT 1 FROM screening_case_appeals
    WHERE case_id = NEW.reviewed_case_id AND state = 'released')
  OR EXISTS (SELECT 1 FROM sponsor_suspension_events WHERE reviewed_case_id = NEW.reviewed_case_id)
BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_STRIKE_NOT_CURRENT');
END;
CREATE TRIGGER sponsor_strike_immutable_update BEFORE UPDATE ON sponsor_strikes BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_STRIKE_IMMUTABLE');
END;
CREATE TRIGGER sponsor_strike_immutable_delete BEFORE DELETE ON sponsor_strikes BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_STRIKE_IMMUTABLE');
END;
-- The third strike that counts suspends the sponsor in the statement that records it, so three
-- can never stand without a suspension. One decision leaves one entry in the operator audit:
-- the suspension's own for the third strike, and this one for the others.
CREATE TRIGGER sponsor_strike_apply AFTER INSERT ON sponsor_strikes BEGIN
  INSERT INTO operator_audit
    (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
  SELECT 'OA-' || substr(NEW.strike_id, 4), (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit),
    NEW.operator_id, 'sponsor.strike', NEW.sponsor_id, NEW.reason, NULL, NEW.request_digest,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at / 1000.0, 'unixepoch')
  WHERE NEW.number < 3;
  UPDATE sponsor_export_revisions SET revision = revision + 1 WHERE sponsor_id = NEW.sponsor_id;
  INSERT INTO sponsor_suspension_events (event_id, sponsor_id, revision, action, operator_id,
    reviewed_case_id, basis, reason, created_at, step_up_authenticated_at, idempotency_key_hash,
    request_digest, paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers)
  SELECT 'SS-' || substr(NEW.strike_id, 4), NEW.sponsor_id,
    (SELECT COALESCE(MAX(revision), 0) + 1 FROM sponsor_suspension_events WHERE sponsor_id = NEW.sponsor_id),
    'suspended', NEW.operator_id, NEW.reviewed_case_id, 'three-strikes', NEW.reason, NEW.created_at,
    NEW.step_up_authenticated_at, NEW.idempotency_key_hash, NEW.request_digest,
    (SELECT COUNT(*) FROM enrollment_fellows WHERE sponsor_id = NEW.sponsor_id
      AND status IN ('active', 'suspicious_review')),
    (SELECT COUNT(*) FROM fellow_tokens WHERE sponsor_id = NEW.sponsor_id AND revoked_at IS NULL),
    (SELECT COUNT(*) FROM enrollment_records e WHERE e.sponsor_id = NEW.sponsor_id AND e.invalidated = 0
      AND e.secret_expires_at > NEW.created_at AND NOT EXISTS (SELECT 1 FROM enrollment_proposals p
        WHERE p.enrollment_id = e.enrollment_id AND p.status <> 'pending')),
    (SELECT COUNT(*) FROM sponsor_fellow_transfers WHERE status = 'pending'
      AND (source_sponsor_id = NEW.sponsor_id OR target_sponsor_id = NEW.sponsor_id))
  WHERE NEW.number = 3;
END;
