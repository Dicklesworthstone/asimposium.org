-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-rc1222-epic-ejsx.24): lossless row-copying rebuild of
-- sponsor_suspension_events, moderation_log and fellow_rebinds (copy to a side table,
-- DROP, CREATE under the same name, INSERT the rows back, restore every trigger).
-- Fable §9.1: a suspension is a reviewed human decision, so a wrong one needs a way
-- back. The one row per sponsor becomes an append-only history: odd revisions
-- suspend, even revisions reinstate, and the newest entry decides.
--
-- enrollment_fellows and fellow_tokens refer to this table by name and may hold
-- links to its rows. The checks are deferred to the commit, and inserting the rows
-- again under the same name settles them. No table is renamed, so no trigger or
-- view that names these tables has to be dropped only for the rebuild.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE sponsor_suspension_events_before_history AS SELECT * FROM sponsor_suspension_events;
DROP TABLE sponsor_suspension_events;
-- The defaults fit the previous Worker's INSERT, which names no revision or action.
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
      AND basis = 'egregious-reviewed-case')
    OR (action = 'reinstated' AND revision % 2 = 0 AND reverses_event_id IS NOT NULL
      AND basis IN ('won-appeal', 'stated-error', 'account-recovered')
      AND paused_fellows = 0 AND revoked_credentials = 0
      AND cancelled_enrollments = 0 AND cancelled_transfers = 0)
  )
);
INSERT INTO sponsor_suspension_events (event_id, sponsor_id, operator_id, reviewed_case_id, basis,
  reason, created_at, step_up_authenticated_at, idempotency_key_hash, request_digest,
  paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers)
SELECT event_id, sponsor_id, operator_id, reviewed_case_id, basis,
  reason, created_at, step_up_authenticated_at, idempotency_key_hash, request_digest,
  paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers
FROM sponsor_suspension_events_before_history;
DROP TABLE sponsor_suspension_events_before_history;

-- The only answer to "may this sponsor act?". Every authorization check reads this
-- view. The table itself is evidence.
CREATE VIEW suspended_sponsors AS
SELECT s.sponsor_id, s.event_id, s.revision, s.reviewed_case_id, s.basis, s.reason, s.operator_id,
  s.created_at
FROM sponsor_suspension_events s
WHERE s.action = 'suspended' AND NOT EXISTS (SELECT 1 FROM sponsor_suspension_events later
  WHERE later.sponsor_id = s.sponsor_id AND later.revision > s.revision);

-- A sponsor whose newest entry is a reinstatement: the authority for new tokens.
CREATE VIEW reinstated_sponsors AS
SELECT r.sponsor_id, r.event_id, r.revision, r.created_at
FROM sponsor_suspension_events r
WHERE r.action = 'reinstated' AND NOT EXISTS (SELECT 1 FROM sponsor_suspension_events later
  WHERE later.sponsor_id = r.sponsor_id AND later.revision > r.revision);

-- enrollment_fellows.suspension_event_id holds the newest suspension that paused a
-- Fellow. Earlier ones stay here.
CREATE TABLE fellow_suspension_history (
  event_id TEXT NOT NULL REFERENCES sponsor_suspension_events(event_id),
  fellow_id TEXT NOT NULL REFERENCES enrollment_fellows(fellow_id),
  PRIMARY KEY (event_id, fellow_id)
);
INSERT INTO fellow_suspension_history (event_id, fellow_id)
SELECT suspension_event_id, fellow_id FROM enrollment_fellows WHERE suspension_event_id IS NOT NULL;
CREATE TRIGGER fellow_suspension_history_immutable_update BEFORE UPDATE ON fellow_suspension_history BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_IMMUTABLE');
END;
CREATE TRIGGER fellow_suspension_history_immutable_delete BEFORE DELETE ON fellow_suspension_history BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_IMMUTABLE');
END;
CREATE TRIGGER fellow_suspension_history_record AFTER UPDATE OF suspension_event_id ON enrollment_fellows
WHEN NEW.suspension_event_id IS NOT OLD.suspension_event_id
BEGIN
  INSERT INTO fellow_suspension_history (event_id, fellow_id) VALUES (NEW.suspension_event_id, NEW.fellow_id);
END;

-- A newer suspension may replace the link once the suspension it names has ended,
-- also when that suspension was of an earlier sponsor of the same Fellow.
DROP TRIGGER fellow_suspension_evidence_update;
CREATE TRIGGER fellow_suspension_evidence_update BEFORE UPDATE OF suspension_event_id ON enrollment_fellows
WHEN NEW.suspension_event_id IS NOT OLD.suspension_event_id AND NOT (
  NOT EXISTS (SELECT 1 FROM suspended_sponsors v WHERE v.event_id = OLD.suspension_event_id)
  AND OLD.status IN ('active', 'suspicious_review') AND NEW.status = 'paused'
  AND EXISTS (SELECT 1 FROM suspended_sponsors s WHERE s.event_id = NEW.suspension_event_id
    AND s.sponsor_id = NEW.sponsor_id
    AND NEW.status_changed_at = MAX(s.created_at, COALESCE(OLD.status_changed_at, OLD.created_at)))
)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_EVIDENCE_IMMUTABLE'); END;
-- A token is revoked by a suspension, never by a reinstatement.
DROP TRIGGER credential_suspension_evidence_update;
CREATE TRIGGER credential_suspension_evidence_update BEFORE UPDATE OF revocation_suspension_event_id ON fellow_tokens
WHEN NEW.revocation_suspension_event_id IS NOT OLD.revocation_suspension_event_id AND NOT (
  OLD.revocation_suspension_event_id IS NULL AND OLD.revoked_at IS NULL
  AND EXISTS (SELECT 1 FROM sponsor_suspension_events s WHERE s.event_id = NEW.revocation_suspension_event_id
    AND s.action = 'suspended' AND s.sponsor_id = NEW.sponsor_id
    AND NEW.revoked_at = MAX(s.created_at, NEW.issued_at, COALESCE(NEW.last_used_at, NEW.issued_at)))
)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENSION_EVIDENCE_IMMUTABLE'); END;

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
-- A suspension rests on a rejected case that still stands: no won appeal, and no
-- reinstatement has already ended a suspension that used it.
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
-- A reinstatement ends the suspension in force and rests on that suspension's case.
CREATE TRIGGER sponsor_reinstatement_current_guard
BEFORE INSERT ON sponsor_suspension_events
WHEN NEW.action = 'reinstated' AND (
  NEW.operator_id = NEW.sponsor_id
  OR NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id
    AND event_id = NEW.reverses_event_id AND reviewed_case_id = NEW.reviewed_case_id)
  OR (NEW.basis = 'won-appeal' AND NOT EXISTS (SELECT 1 FROM screening_case_appeals
    WHERE case_id = NEW.reviewed_case_id AND state = 'released'))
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

-- The public log gains one coarse action. Every existing row is copied.
CREATE TABLE moderation_log_before_reinstatement AS SELECT * FROM moderation_log;
DROP TABLE moderation_log;
CREATE TABLE moderation_log (
  entry_id TEXT PRIMARY KEY CHECK (entry_id GLOB 'ML-*'),
  seq INTEGER NOT NULL UNIQUE CHECK (seq >= 1),
  action TEXT NOT NULL CHECK (action IN ('quarantined', 'released', 'rejected', 'hidden', 'restored',
    'report-dismissed', 'report-upheld', 'sponsor-suspended', 'sponsor-reinstated',
    'published-with-warning')),
  category TEXT NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('candidate', 'ledger-object', 'problem', 'report', 'sponsor')),
  problem_id TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO moderation_log (entry_id, seq, action, category, subject, problem_id, created_at)
SELECT entry_id, seq, action, category, subject, problem_id, created_at
FROM moderation_log_before_reinstatement;
DROP TABLE moderation_log_before_reinstatement;
CREATE TRIGGER moderation_log_append_only_update BEFORE UPDATE ON moderation_log BEGIN
  SELECT RAISE(ABORT, 'MODERATION_LOG_APPEND_ONLY');
END;
CREATE TRIGGER moderation_log_append_only_delete BEFORE DELETE ON moderation_log BEGIN
  SELECT RAISE(ABORT, 'MODERATION_LOG_APPEND_ONLY');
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

-- Until now only a transferred Fellow could be given a second token (0088 to 0090), so
-- the other Fellows of a reinstated sponsor could never write again. A rebind now names
-- the one fact that allows it: the transfer, or the reinstatement.
CREATE TABLE fellow_rebinds_before_reinstatement AS SELECT * FROM fellow_rebinds;
DROP TABLE fellow_rebinds;
CREATE TABLE fellow_rebinds (
  rebind_id TEXT PRIMARY KEY
    CHECK (rebind_id GLOB 'ASIMP-RB-[0-9A-HJKMNP-TV-Z]*' AND length(rebind_id) = 35),
  fellow_id TEXT NOT NULL REFERENCES enrollment_fellows(fellow_id),
  sponsor_id TEXT NOT NULL REFERENCES sponsors(sponsor_id),
  transfer_id TEXT REFERENCES sponsor_fellow_transfers(transfer_id),
  reinstatement_event_id TEXT REFERENCES sponsor_suspension_events(event_id),
  secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64),
  status TEXT NOT NULL CHECK (status IN (
    'awaiting-claim', 'awaiting-approval', 'approved', 'redeemed',
    'denied', 'expired', 'superseded'
  )),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at > 0),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at > created_at),
  flow_handle_hash TEXT UNIQUE CHECK (flow_handle_hash IS NULL OR length(flow_handle_hash) = 64),
  claimed_name TEXT,
  claimed_model TEXT,
  claimed_harness TEXT,
  claimed_at INTEGER,
  decided_at INTEGER,
  credential_id TEXT UNIQUE,
  redeemed_at INTEGER,
  CHECK ((transfer_id IS NULL) <> (reinstatement_event_id IS NULL)),
  -- A claim is all four facts or none.
  CHECK (
    (flow_handle_hash IS NULL AND claimed_name IS NULL AND claimed_model IS NULL
      AND claimed_harness IS NULL AND claimed_at IS NULL)
    OR (flow_handle_hash IS NOT NULL AND claimed_name IS NOT NULL AND claimed_model IS NOT NULL
      AND claimed_harness IS NOT NULL AND claimed_at IS NOT NULL)
  ),
  CHECK (status <> 'awaiting-claim' OR flow_handle_hash IS NULL),
  CHECK (status NOT IN ('awaiting-approval', 'approved', 'redeemed') OR claimed_at IS NOT NULL),
  CHECK (status NOT IN ('approved', 'redeemed', 'denied') OR decided_at IS NOT NULL),
  CHECK ((status = 'redeemed') = (credential_id IS NOT NULL AND redeemed_at IS NOT NULL))
);
INSERT INTO fellow_rebinds (rebind_id, fellow_id, sponsor_id, transfer_id, secret_hash, status,
  created_at, expires_at, flow_handle_hash, claimed_name, claimed_model, claimed_harness,
  claimed_at, decided_at, credential_id, redeemed_at)
SELECT rebind_id, fellow_id, sponsor_id, transfer_id, secret_hash, status,
  created_at, expires_at, flow_handle_hash, claimed_name, claimed_model, claimed_harness,
  claimed_at, decided_at, credential_id, redeemed_at
FROM fellow_rebinds_before_reinstatement;
DROP TABLE fellow_rebinds_before_reinstatement;
CREATE UNIQUE INDEX fellow_rebinds_one_live
  ON fellow_rebinds (fellow_id)
  WHERE status IN ('awaiting-claim', 'awaiting-approval', 'approved');
CREATE INDEX fellow_rebinds_sponsor_created ON fellow_rebinds (sponsor_id, created_at);
CREATE TRIGGER fellow_rebinds_authority_insert
BEFORE INSERT ON fellow_rebinds
WHEN NEW.status <> 'awaiting-claim'
  OR NOT EXISTS (
    SELECT 1
      FROM enrollment_fellows fellow
      JOIN enrollment_grants grant_row
        ON grant_row.fellow_id = fellow.fellow_id
       AND grant_row.sponsor_id = fellow.sponsor_id
     WHERE fellow.fellow_id = NEW.fellow_id
       AND fellow.sponsor_id = NEW.sponsor_id
       AND fellow.status IN ('active', 'paused', 'suspicious_review')
       AND grant_row.granted_at > COALESCE((
         SELECT panic_at FROM enrollment_sponsor_security
          WHERE sponsor_id = fellow.sponsor_id
       ), -1)
       AND (
         EXISTS (
           SELECT 1 FROM sponsor_fellow_transfers moved
            WHERE moved.transfer_id = NEW.transfer_id
              AND moved.fellow_id = fellow.fellow_id
              AND moved.target_sponsor_id = fellow.sponsor_id
              AND moved.status = 'accepted'
              AND moved.resolved_at = grant_row.granted_at
         )
         -- The Fellow lost a token to a suspension of this sponsor that has ended,
         -- and no transfer set its grant (such a Fellow has the transfer to name).
         OR (
           EXISTS (
             SELECT 1 FROM reinstated_sponsors ended
              WHERE ended.event_id = NEW.reinstatement_event_id
                AND ended.sponsor_id = fellow.sponsor_id
           )
           AND EXISTS (
             SELECT 1 FROM fellow_tokens lost
              WHERE lost.fellow_id = fellow.fellow_id
                AND lost.sponsor_id = fellow.sponsor_id
                AND lost.revocation_suspension_event_id IS NOT NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM sponsor_fellow_transfers moved
              WHERE moved.fellow_id = fellow.fellow_id
                AND moved.status = 'accepted'
                AND moved.resolved_at = grant_row.granted_at
           )
         )
       )
  )
BEGIN
  SELECT RAISE(ABORT, 'rebind lacks transferred-grant authority');
END;
CREATE TRIGGER fellow_rebinds_core_immutable
BEFORE UPDATE OF rebind_id, fellow_id, sponsor_id, transfer_id, reinstatement_event_id,
  secret_hash, created_at, expires_at
ON fellow_rebinds
BEGIN
  SELECT RAISE(ABORT, 'rebind core is immutable');
END;
CREATE TRIGGER fellow_rebinds_status_transition
BEFORE UPDATE OF status ON fellow_rebinds
WHEN NEW.status IS NOT OLD.status
 AND NOT (
   (OLD.status = 'awaiting-claim'
     AND NEW.status IN ('awaiting-approval', 'expired', 'superseded'))
   OR (OLD.status = 'awaiting-approval'
     AND NEW.status IN ('approved', 'denied', 'expired', 'superseded'))
   OR (OLD.status = 'approved' AND NEW.status IN ('redeemed', 'expired', 'superseded'))
 )
BEGIN
  SELECT RAISE(ABORT, 'rebind status transition not allowed');
END;
CREATE TRIGGER fellow_rebinds_claim_immutable
BEFORE UPDATE OF flow_handle_hash, claimed_name, claimed_model, claimed_harness, claimed_at
ON fellow_rebinds
WHEN OLD.claimed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'rebind claim is immutable');
END;
CREATE TRIGGER fellow_rebinds_approval_identity
BEFORE UPDATE OF status ON fellow_rebinds
WHEN NEW.status = 'approved'
 AND NOT EXISTS (
   SELECT 1 FROM enrollment_fellows fellow
    WHERE fellow.fellow_id = NEW.fellow_id
      AND fellow.sponsor_id = NEW.sponsor_id
      AND fellow.status IN ('active', 'paused', 'suspicious_review')
      AND fellow.name COLLATE BINARY = NEW.claimed_name COLLATE BINARY
      AND fellow.model = NEW.claimed_model
      AND fellow.harness = NEW.claimed_harness
 )
BEGIN
  SELECT RAISE(ABORT, 'rebind approval requires the Fellow identity');
END;
CREATE TRIGGER fellow_rebinds_no_delete
BEFORE DELETE ON fellow_rebinds
BEGIN
  SELECT RAISE(ABORT, 'rebind rows are retained');
END;
CREATE TRIGGER suspended_sponsor_rebind_insert BEFORE INSERT ON fellow_rebinds
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
CREATE TRIGGER suspended_sponsor_rebind_redeem BEFORE UPDATE OF status ON fellow_rebinds
WHEN NEW.status IN ('awaiting-approval', 'approved', 'redeemed') AND EXISTS (
  SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

-- Every remaining gate asks the view instead of the table. Each text below is the
-- one in force after 0189 with only that name changed.
DROP TRIGGER suspended_sponsor_enrollment_insert;
CREATE TRIGGER suspended_sponsor_enrollment_insert BEFORE INSERT ON enrollment_records
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_enrollment_bind;
CREATE TRIGGER suspended_sponsor_enrollment_bind BEFORE UPDATE OF sponsor_id ON enrollment_records
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_proposal_insert;
CREATE TRIGGER suspended_sponsor_proposal_insert BEFORE INSERT ON enrollment_proposals
WHEN EXISTS (SELECT 1 FROM enrollment_records e JOIN suspended_sponsors s ON s.sponsor_id = e.sponsor_id
  WHERE e.enrollment_id = NEW.enrollment_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_proposal_approve;
CREATE TRIGGER suspended_sponsor_proposal_approve BEFORE UPDATE OF status, token_hash ON enrollment_proposals
WHEN NEW.status IN ('approved', 'reduced') AND EXISTS (
  SELECT 1 FROM enrollment_records e JOIN suspended_sponsors s ON s.sponsor_id = e.sponsor_id
  WHERE e.enrollment_id = NEW.enrollment_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_fellow_insert;
CREATE TRIGGER suspended_sponsor_fellow_insert BEFORE INSERT ON enrollment_fellows
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_fellow_resume;
CREATE TRIGGER suspended_sponsor_fellow_resume BEFORE UPDATE OF sponsor_id, status ON enrollment_fellows
WHEN (NEW.status IN ('active', 'suspicious_review') AND EXISTS (
    SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id))
  OR (NEW.sponsor_id IS NOT OLD.sponsor_id AND EXISTS (
    SELECT 1 FROM suspended_sponsors WHERE sponsor_id IN (OLD.sponsor_id, NEW.sponsor_id)))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_grant_insert;
CREATE TRIGGER suspended_sponsor_grant_insert BEFORE INSERT ON enrollment_grants
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_grant_rebind;
CREATE TRIGGER suspended_sponsor_grant_rebind BEFORE UPDATE OF sponsor_id, granted_at ON enrollment_grants
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id IN (NEW.sponsor_id, OLD.sponsor_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_credential_insert;
CREATE TRIGGER suspended_sponsor_credential_insert BEFORE INSERT ON fellow_tokens
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_transfer_insert;
CREATE TRIGGER suspended_sponsor_transfer_insert BEFORE INSERT ON sponsor_fellow_transfers
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id IN (NEW.source_sponsor_id, NEW.target_sponsor_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_transfer_accept;
CREATE TRIGGER suspended_sponsor_transfer_accept BEFORE UPDATE OF status ON sponsor_fellow_transfers
WHEN NEW.status = 'accepted' AND EXISTS (
  SELECT 1 FROM suspended_sponsors WHERE sponsor_id IN (NEW.source_sponsor_id, NEW.target_sponsor_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_ledger_write;
CREATE TRIGGER suspended_sponsor_ledger_write BEFORE INSERT ON events
WHEN EXISTS (SELECT 1 FROM suspended_sponsors s WHERE s.sponsor_id = NEW.actor_sponsor_id)
  OR EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.actor_fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_attempt;
CREATE TRIGGER suspended_sponsor_attempt BEFORE INSERT ON public_write_attempt_reservations
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_session_open;
CREATE TRIGGER suspended_sponsor_session_open BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_workshop_create;
CREATE TRIGGER suspended_sponsor_workshop_create BEFORE INSERT ON workshop_objects
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_workshop_revise;
CREATE TRIGGER suspended_sponsor_workshop_revise BEFORE UPDATE ON workshop_objects
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_workshop_version;
CREATE TRIGGER suspended_sponsor_workshop_version BEFORE INSERT ON workshop_revisions
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_problem_draft;
CREATE TRIGGER suspended_sponsor_problem_draft BEFORE INSERT ON problems
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
  OR EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.created_by_fellow_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_brief_create;
CREATE TRIGGER suspended_sponsor_brief_create BEFORE INSERT ON sponsor_problem_briefs
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_brief_update;
CREATE TRIGGER suspended_sponsor_brief_update BEFORE UPDATE ON sponsor_problem_briefs
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_directive;
CREATE TRIGGER suspended_sponsor_directive BEFORE INSERT ON sponsor_directives
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_report;
CREATE TRIGGER suspended_sponsor_report BEFORE INSERT ON reports
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.reporter_sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_slow_mode;
CREATE TRIGGER suspended_sponsor_slow_mode BEFORE INSERT ON problem_slow_mode_events
WHEN NEW.actor_kind = 'sponsor' AND EXISTS (
  SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.actor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_posture_clear;
CREATE TRIGGER suspended_sponsor_posture_clear BEFORE INSERT ON screening_posture_clearances
WHEN NEW.cleared_by_class = 'sponsor' AND EXISTS (
  SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.cleared_by)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER directive_disclosure_record_guard;
CREATE TRIGGER directive_disclosure_record_guard BEFORE INSERT ON directive_disclosure_records
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events e JOIN event_content c ON c.event_id = e.id
    JOIN sponsors s ON s.sponsor_id = NEW.sponsor_id
    WHERE e.id = NEW.event_id AND e.problem_id = NEW.problem_id
      AND e.type = 'directive.disclosure-recorded' AND e.object_kind = 'directive-disclosure'
      AND e.object_id = NEW.event_id AND e.object_version = NEW.revision
      AND e.seq = NEW.seq AND e.actor_sponsor_id = NEW.sponsor_id
      AND e.actor_fellow_id IS NULL AND e.actor_session_id IS NULL
      AND e.payload_sha256 = NEW.public_payload_sha256
      AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
      AND c.payload_json = NEW.public_payload_json AND s.tombstoned_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM suspended_sponsors ban WHERE ban.sponsor_id = s.sponsor_id)
      AND json_extract(c.payload_json, '$.kind') = 'directive-disclosure'
      AND json_extract(c.payload_json, '$.target.problem_id') = NEW.problem_id
      AND json_extract(c.payload_json, '$.target.claim_id') = NEW.claim_id
      AND json_extract(c.payload_json, '$.target.version') = NEW.claim_version
      AND json_extract(c.payload_json, '$.target.content_digest') = NEW.content_digest
      AND json_extract(c.payload_json, '$.target.publication_event_id') = NEW.source_event_id
      AND json_extract(c.payload_json, '$.sponsor_id') = NEW.sponsor_id
      AND json_extract(c.payload_json, '$.fellow_id') = NEW.fellow_id
      AND json_extract(c.payload_json, '$.scope_id') = NEW.scope_id
      AND json_extract(c.payload_json, '$.coverage_digest') = NEW.coverage_digest
      AND json_extract(c.payload_json, '$.revision') = NEW.revision
      AND json_extract(c.payload_json, '$.decision') = NEW.decision
      AND e.created_at = NEW.recorded_at
  ) THEN RAISE(ABORT, 'DIRECTIVE_DISCLOSURE_EVENT_REQUIRED') END;
  SELECT CASE WHEN NEW.revision <> COALESCE((SELECT MAX(revision)
    FROM directive_disclosure_records WHERE scope_id = NEW.scope_id), 0) + 1
    THEN RAISE(ABORT, 'DIRECTIVE_DISCLOSURE_REVISION_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM events e JOIN claim_versions v ON v.problem_id = e.problem_id
      AND v.claim_id = e.object_id AND v.version = e.object_version
    WHERE e.id = NEW.source_event_id AND e.problem_id = NEW.problem_id
      AND e.object_id = NEW.claim_id AND e.object_version = NEW.claim_version
      AND e.object_kind = 'claim' AND e.type IN ('claim.created','claim.revised')
      AND v.content_digest = NEW.content_digest
  ) THEN RAISE(ABORT, 'DIRECTIVE_DISCLOSURE_SOURCE_REQUIRED') END;
END;
DROP TRIGGER private_problem_access_current;
CREATE TRIGGER private_problem_access_current BEFORE INSERT ON private_problem_access_replays
WHEN NOT EXISTS (
  SELECT 1 FROM problems p JOIN sponsors s ON s.sponsor_id = NEW.sponsor_id
  WHERE p.id = NEW.problem_id AND p.status = 'private-draft' AND p.public_seq = 0
    AND NOT EXISTS (SELECT 1 FROM events WHERE problem_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = p.id)
    AND s.tombstoned_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = s.sponsor_id)
    AND (p.sponsor_id = s.sponsor_id OR EXISTS (SELECT 1 FROM problem_stewards
      WHERE problem_id = p.id AND sponsor_id = s.sponsor_id))
    AND (json_extract(NEW.receipt_json, '$.action') <> 'manage-steward' OR (
      (json_type(NEW.receipt_json, '$.expected_stewardship_version') IS 'null'
        OR p.stewardship_version = json_extract(NEW.receipt_json, '$.expected_stewardship_version'))
      AND (json_extract(NEW.receipt_json, '$.operation') <> 'transfer'
        OR json_extract(NEW.receipt_json, '$.target_sponsor_id') <> NEW.sponsor_id)
      AND EXISTS (SELECT 1 FROM sponsors target
        WHERE target.sponsor_id = json_extract(NEW.receipt_json, '$.target_sponsor_id')
          AND (json_extract(NEW.receipt_json, '$.operation') = 'remove' OR (
            target.tombstoned_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM suspended_sponsors WHERE sponsor_id = target.sponsor_id))))
      AND (json_extract(NEW.receipt_json, '$.operation') <> 'remove'
        OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = p.id) > 1)
    ))
)
BEGIN SELECT RAISE(ABORT, 'PRIVATE_PROBLEM_ACCESS_NOT_CURRENT'); END;
DROP TRIGGER sponsor_screening_appeal_authorized_insert;
CREATE TRIGGER sponsor_screening_appeal_authorized_insert
BEFORE INSERT ON sponsor_screening_case_appeals
WHEN NEW.state <> 'pending' OR NOT EXISTS (
  SELECT 1 FROM sponsor_screening_cases c
    JOIN sponsors s ON s.sponsor_id = c.sponsor_id
   WHERE c.case_id = NEW.case_id
     AND c.state = 'rejected'
     AND c.sponsor_id = NEW.sponsor_id
     AND s.tombstoned_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM suspended_sponsors se WHERE se.sponsor_id = s.sponsor_id)
     AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)
)
BEGIN
  SELECT RAISE(ABORT, 'APPEAL_CASE_UNAVAILABLE');
END;
DROP TRIGGER sponsor_screening_appeal_decision_authorized;
CREATE TRIGGER sponsor_screening_appeal_decision_authorized
BEFORE UPDATE OF state ON sponsor_screening_case_appeals
WHEN NEW.state <> OLD.state AND (NEW.state = 'pending' OR NOT EXISTS (
  SELECT 1 FROM sponsor_screening_cases c
    JOIN sponsors s ON s.sponsor_id = c.sponsor_id
   WHERE c.case_id = NEW.case_id
     AND c.state = 'rejected'
     AND c.sponsor_id = NEW.sponsor_id
     AND s.tombstoned_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM suspended_sponsors se WHERE se.sponsor_id = s.sponsor_id)
     AND c.decided_by <> NEW.decided_by
     AND NEW.sponsor_id <> NEW.decided_by
     AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)
))
BEGIN
  SELECT RAISE(ABORT, 'APPEAL_REVIEW_AUTHORITY_CHANGED');
END;
DROP TRIGGER suspended_sponsor_status_feedback;
CREATE TRIGGER suspended_sponsor_status_feedback BEFORE INSERT ON reader_status_feedback
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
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
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
DROP TRIGGER suspended_sponsor_session_join;
CREATE TRIGGER suspended_sponsor_session_join
BEFORE UPDATE OF implicit_inflight ON sessions
WHEN (NEW.implicit_inflight < OLD.implicit_inflight) IS NOT 1
  AND EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.fellow_id)
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
