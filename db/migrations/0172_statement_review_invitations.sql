-- asimposium:allow-destructive
-- Private statement review invitations reuse the existing participant, replay,
-- capacity and decline boundaries. Existing claim rows and receipts are unchanged.
-- The claim_* storage columns hold the target identity; statement rows use the
-- problem ID, so the existing exact-target/recipient uniqueness also prevents
-- re-inviting a statement reviewer who declined under another idempotency key.
ALTER TABLE review_requests ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'claim'
  CHECK (target_kind IN ('claim', 'statement'));

CREATE TRIGGER review_request_target_kind BEFORE INSERT ON review_requests
WHEN NOT (
  (NEW.target_kind = 'claim' AND NEW.claim_id GLOB 'C-[0-9]*'
    AND substr(NEW.claim_id, 3) NOT GLOB '*[^0-9]*'
    AND EXISTS (SELECT 1 FROM events e WHERE e.id = NEW.claim_event_id
      AND e.problem_id = NEW.problem_id AND e.object_kind = 'claim'
      AND e.object_id = NEW.claim_id AND e.object_version = NEW.claim_version
      AND e.type IN ('claim.created', 'claim.revised')
      AND e.payload_sha256 = NEW.claim_payload_sha256))
  OR (NEW.target_kind = 'statement' AND NEW.claim_id = NEW.problem_id
    AND EXISTS (SELECT 1 FROM events e WHERE e.id = NEW.claim_event_id
      AND e.problem_id = NEW.problem_id AND e.object_kind = 'problem'
      AND e.object_id = NEW.problem_id AND e.object_version = NEW.claim_version
      AND e.type IN ('problem.admitted', 'problem.statement-revised')
      AND e.payload_sha256 = NEW.claim_payload_sha256))
)
BEGIN SELECT RAISE(ABORT, 'REVIEW_REQUEST_TARGET_KIND_INVALID'); END;

-- Replace only the transition validator, retaining its complete state machine.
-- Statement completion pins an actual recipient-authored statement review;
-- neither an invitation nor an acceptance creates a scientific review.
DROP TRIGGER review_request_transition;
CREATE TRIGGER review_request_transition BEFORE INSERT ON review_request_events
WHEN NOT EXISTS (
  SELECT 1 FROM review_requests r WHERE r.request_id = NEW.request_id AND (
    (NEW.action = 'offer' AND NEW.version = 1 AND NEW.actor_id = r.author_id
      AND NEW.occurred_at = r.created_at AND NEW.expires_at = NEW.occurred_at + 172800000
      AND NOT EXISTS (SELECT 1 FROM review_request_events e WHERE e.request_id = r.request_id))
    OR EXISTS (
      SELECT 1 FROM review_request_events previous
      WHERE previous.request_id = r.request_id AND previous.version = NEW.version - 1
        AND previous.version = (SELECT MAX(version) FROM review_request_events WHERE request_id = r.request_id)
        AND NEW.occurred_at >= previous.occurred_at
        AND (
          (NEW.action = 'accept' AND previous.action = 'offer' AND NEW.actor_id = r.reviewer_id
            AND NEW.occurred_at < previous.expires_at AND NEW.expires_at = NEW.occurred_at + 604800000)
          OR (NEW.action = 'decline' AND previous.action IN ('offer','accept') AND NEW.actor_id = r.reviewer_id
            AND NEW.expires_at = previous.expires_at)
          OR (NEW.action = 'cancel' AND previous.action IN ('offer','accept') AND NEW.actor_id = r.author_id
            AND NEW.expires_at = previous.expires_at)
          OR (NEW.action = 'complete' AND previous.action = 'accept' AND NEW.actor_id = r.reviewer_id
            AND NEW.occurred_at < previous.expires_at AND NEW.expires_at = previous.expires_at
            AND (
              (r.target_kind = 'claim' AND EXISTS (
                SELECT 1 FROM reviews review JOIN events evidence
                  ON evidence.id = review.source_event_id AND evidence.problem_id = review.problem_id
                  AND evidence.object_id = review.review_id AND evidence.seq = review.source_seq
                  AND evidence.type = 'review.created' AND evidence.object_kind = 'review'
                JOIN problems p ON p.id = evidence.problem_id AND evidence.seq <= p.public_seq
                WHERE evidence.id = NEW.review_event_id AND review.problem_id = r.problem_id
                  AND review.target_claim_id = r.claim_id AND review.target_version = r.claim_version
                  AND evidence.actor_fellow_id = r.reviewer_id AND review.reviewer_fellow_id = r.reviewer_id))
              OR (r.target_kind = 'statement' AND EXISTS (
                SELECT 1 FROM problem_statement_reviews review JOIN events evidence
                  ON evidence.problem_id = review.problem_id AND evidence.object_id = review.problem_id
                  AND evidence.object_version = review.version AND evidence.object_kind = 'problem'
                  AND evidence.type = 'problem.statement-reviewed'
                  AND evidence.actor_fellow_id = review.reviewer_fellow_id
                JOIN problems p ON p.id = evidence.problem_id AND evidence.seq <= p.public_seq
                JOIN event_content c ON c.event_id = evidence.id
                  AND c.payload_sha256 = evidence.payload_sha256 AND c.redacted_at IS NULL
                WHERE evidence.id = NEW.review_event_id AND review.problem_id = r.problem_id
                  AND review.version = r.claim_version AND review.reviewer_fellow_id = r.reviewer_id
                  AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END, '$.problem_id') = r.problem_id
                  AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END, '$.statement_version') = r.claim_version
                  AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END, '$.verdict') = review.verdict
                  AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END, '$.basis') = review.basis))
            ))
        )
    )
  )
)
BEGIN SELECT RAISE(ABORT, 'REVIEW_REQUEST_TRANSITION_INVALID'); END;
