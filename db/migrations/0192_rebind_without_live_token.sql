-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-rc1222-epic-ejsx.83): lossless row-copying rebuild of
-- fellow_rebinds (copy to a side table, DROP, CREATE under the same name, INSERT the
-- rows back, restore every index and trigger).
-- A Fellow got its one token at enrollment. When that token was lost, reached its end,
-- was revoked, or was never collected, its sponsor had to enroll a new Fellow under a
-- new name. A rebind may now also name this third fact: the Fellow has no live token.
--
-- fellow_tokens, sponsor_fellow_transfers and sponsor_suspension_events have triggers
-- that name this table. No table is renamed, so they stay as they are.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE fellow_rebinds_before_no_live_token AS SELECT * FROM fellow_rebinds;
DROP TABLE fellow_rebinds;
CREATE TABLE fellow_rebinds (
  rebind_id TEXT PRIMARY KEY
    CHECK (rebind_id GLOB 'ASIMP-RB-[0-9A-HJKMNP-TV-Z]*' AND length(rebind_id) = 35),
  fellow_id TEXT NOT NULL REFERENCES enrollment_fellows(fellow_id),
  sponsor_id TEXT NOT NULL REFERENCES sponsors(sponsor_id),
  transfer_id TEXT REFERENCES sponsor_fellow_transfers(transfer_id),
  reinstatement_event_id TEXT REFERENCES sponsor_suspension_events(event_id),
  -- The moment at which this table saw that the Fellow had no live token.
  no_live_token_at INTEGER CHECK (no_live_token_at IS NULL OR no_live_token_at = created_at),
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
  -- A rebind names exactly one fact that allows it.
  CHECK ((transfer_id IS NOT NULL) + (reinstatement_event_id IS NOT NULL)
    + (no_live_token_at IS NOT NULL) = 1),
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
INSERT INTO fellow_rebinds (rebind_id, fellow_id, sponsor_id, transfer_id,
  reinstatement_event_id, secret_hash, status, created_at, expires_at, flow_handle_hash,
  claimed_name, claimed_model, claimed_harness, claimed_at, decided_at, credential_id, redeemed_at)
SELECT rebind_id, fellow_id, sponsor_id, transfer_id,
  reinstatement_event_id, secret_hash, status, created_at, expires_at, flow_handle_hash,
  claimed_name, claimed_model, claimed_harness, claimed_at, decided_at, credential_id, redeemed_at
FROM fellow_rebinds_before_no_live_token;
DROP TABLE fellow_rebinds_before_no_live_token;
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
         -- No transfer set the grant (such a Fellow has the transfer to name), and
         -- the Fellow lost its token to a suspension that has ended, or has none.
         OR (
           NOT EXISTS (
             SELECT 1 FROM sponsor_fellow_transfers moved
              WHERE moved.fellow_id = fellow.fellow_id
                AND moved.status = 'accepted'
                AND moved.resolved_at = grant_row.granted_at
           )
           AND (
             (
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
             )
             OR (
               NEW.no_live_token_at IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM fellow_tokens held
                  WHERE held.fellow_id = fellow.fellow_id
                    AND held.revoked_at IS NULL
                    AND held.expires_at > NEW.created_at
               )
               -- A grant that has reached its own end cannot serve a new token.
               AND COALESCE(json_extract(grant_row.granted_resources_json,
                 '$.fellowGrantExpiresAt'), NEW.expires_at) > NEW.created_at
             )
           )
         )
       )
  )
BEGIN
  SELECT RAISE(ABORT, 'rebind lacks transferred-grant authority');
END;
CREATE TRIGGER fellow_rebinds_core_immutable
BEFORE UPDATE OF rebind_id, fellow_id, sponsor_id, transfer_id, reinstatement_event_id,
  no_live_token_at, secret_hash, created_at, expires_at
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

-- A replacement never becomes a second token: not when another token went live after
-- the rebind was made, and not through the enrollment that was never collected.
CREATE TRIGGER fellow_rebinds_replacement_redeem
BEFORE UPDATE OF status ON fellow_rebinds
WHEN NEW.status = 'redeemed' AND NEW.no_live_token_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM fellow_tokens held
   WHERE held.fellow_id = NEW.fellow_id
     AND held.revoked_at IS NULL
     AND held.expires_at > NEW.no_live_token_at
)
BEGIN
  SELECT RAISE(ABORT, 'rebind would add a second live token');
END;
CREATE TRIGGER fellow_tokens_enrollment_replaced
BEFORE INSERT ON fellow_tokens
WHEN NEW.credential_origin = 'enrollment' AND EXISTS (
  SELECT 1 FROM fellow_rebinds replacement
   WHERE replacement.fellow_id = NEW.fellow_id
     AND replacement.no_live_token_at IS NOT NULL
     AND (replacement.status = 'redeemed'
       OR (replacement.status IN ('awaiting-claim', 'awaiting-approval', 'approved')
         AND replacement.expires_at > NEW.issued_at))
)
BEGIN
  SELECT RAISE(ABORT, 'enrollment token was replaced by a rebind');
END;
