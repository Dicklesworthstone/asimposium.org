-- asimposium:allow-destructive
-- Fable 6.3 P11 reserves normalized wording for open claims. 0029 explicitly
-- deferred this transition until withdrawals existed. Keep every claim and
-- its norm hash; only a source-backed author withdrawal releases reservation.
-- A concession is refutation, not withdrawal. An obsolete version's ordinary
-- withdrawal does not release the current head either.
DROP INDEX claims_problem_norm_hash_idx;
CREATE INDEX claims_problem_norm_hash_idx ON claims(problem_id, norm_hash);
CREATE INDEX retractions_problem_target_seq_idx ON retractions(problem_id, target_object, seq);

-- This is a source selector, not stored scientific standing. Application
-- admission verifies the actual SHA-256 bytes and pins the complete set of
-- matches again in the publication transaction.
CREATE VIEW claim_norm_withdrawals AS
SELECT c.problem_id, c.id AS claim_id, c.source_seq AS head_seq,
  h.id AS head_event_id, h.payload_sha256 AS head_digest, hc.payload_json AS head_body,
  a.id AS author_event_id, a.payload_sha256 AS author_digest, ac.payload_json AS author_body,
  e.id AS withdrawal_event_id, e.seq AS withdrawal_seq,
  e.payload_sha256 AS withdrawal_digest, ec.payload_json AS withdrawal_body
FROM claims c
JOIN problems p ON p.id = c.problem_id AND p.status <> 'private-draft'
JOIN events h ON h.problem_id = c.problem_id AND h.seq = c.source_seq
  AND h.object_id = c.id AND h.object_kind = 'claim'
  AND h.type IN ('claim.created','claim.revised') AND h.payload_sha256 = c.payload_sha256
  AND h.seq <= p.public_seq
JOIN events a ON a.problem_id = c.problem_id AND a.object_id = c.id
  AND a.object_kind = 'claim' AND a.type = 'claim.created' AND a.object_version = 1
  AND a.seq <= h.seq AND a.actor_fellow_id = h.actor_fellow_id
JOIN retractions r ON r.problem_id = c.problem_id
  AND r.target_object IN (c.id, c.id || '@' || h.object_version)
  AND r.author_fellow_id = a.actor_fellow_id
JOIN events e ON e.problem_id = r.problem_id AND e.seq = r.seq
  AND e.object_id = r.retraction_id AND e.type = 'object.retracted'
  AND e.object_kind = 'retraction' AND e.object_version = 1
  AND e.actor_fellow_id = a.actor_fellow_id AND e.seq > a.seq AND e.seq <= p.public_seq
  AND (r.target_object = c.id OR e.seq > h.seq)
JOIN event_content hc ON hc.event_id = h.id AND hc.payload_sha256 = h.payload_sha256
  AND hc.redacted_at IS NULL
JOIN event_content ac ON ac.event_id = a.id AND ac.payload_sha256 = a.payload_sha256
  AND ac.redacted_at IS NULL
JOIN event_content ec ON ec.event_id = e.id AND ec.payload_sha256 = e.payload_sha256
  AND ec.redacted_at IS NULL
WHERE CASE WHEN json_valid(hc.payload_json) AND json_valid(ac.payload_json)
    AND json_valid(ec.payload_json) THEN
    json_extract(hc.payload_json, '$.claim_id') = c.id
    AND json_extract(ac.payload_json, '$.claim_id') = c.id
    AND json_extract(ec.payload_json, '$.retraction_id') = r.retraction_id
    AND json_extract(ec.payload_json, '$.target_object') = r.target_object
    AND json_type(ec.payload_json, '$.concession') IS NULL
  ELSE 0 END
  AND NOT EXISTS (SELECT 1 FROM claim_concessions concession WHERE concession.event_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM events newer WHERE newer.problem_id = c.problem_id
    AND newer.object_id = c.id AND newer.object_kind = 'claim'
    AND newer.type IN ('claim.created','claim.revised') AND newer.seq > h.seq
    AND newer.seq <= p.public_seq)
  AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals retired
    WHERE retired.source_event_id IN (h.id, a.id, e.id))
  AND NOT EXISTS (SELECT 1 FROM content_controls hidden
    WHERE hidden.problem_id = c.problem_id AND hidden.visibility = 'hidden'
      AND hidden.target_ref IN ('problem', c.problem_id, c.id,
        c.id || '@' || h.object_version, c.id || '@1', '#' || h.seq, '#' || a.seq,
        e.object_id, e.object_id || '@1', '#' || e.seq)
      AND hidden.version = (SELECT MAX(latest.version) FROM content_controls latest
        WHERE latest.problem_id = hidden.problem_id AND latest.target_ref = hidden.target_ref));

-- Settlement follows event and claim projection insertion in every Krater
-- publication path. D1 rolls back the whole losing batch under concurrency.
-- Like 0175, this boundary leaves ledger-only projection repair alone: repair
-- restores claims before retractions and is not a new admission decision.
CREATE TRIGGER claim_norm_reservation_before_settlement
BEFORE UPDATE OF event_id ON idempotency
WHEN OLD.event_id IS NULL AND NEW.event_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM events e
  JOIN claims candidate ON candidate.problem_id = e.problem_id
    AND candidate.id = e.object_id AND candidate.source_seq = e.seq
  JOIN claims peer ON peer.problem_id = candidate.problem_id
    AND peer.norm_hash = candidate.norm_hash AND peer.id <> candidate.id
  WHERE e.id = NEW.event_id AND e.problem_id = NEW.problem_id
    AND e.object_kind = 'claim' AND e.type IN ('claim.created','claim.revised')
    AND NOT EXISTS (SELECT 1 FROM claim_norm_withdrawals closed
      WHERE closed.problem_id = peer.problem_id AND closed.claim_id = peer.id)
)
BEGIN SELECT RAISE(ABORT, 'CLAIM_NORM_CONFLICT'); END;
