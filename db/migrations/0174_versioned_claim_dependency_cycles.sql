-- asimposium:allow-destructive
-- claim_deps is an append-only historical index, not a current dependency
-- graph. A revision may remove B -> A and a later revision may then use
-- A -> B@new without either immutable publication containing a cycle.
--
-- Modern publications already enforce P10 over their exact dependency_pins
-- at replay settlement (0098), including the incoming claim's identity,
-- superseded ancestors and concurrent revisions. Do not impose a second DAG
-- over the union of all their historical edges. Retain 0045's guard for legacy
-- or unbacked edges; only an exact, envelope-bound publication pin exempts an
-- edge. Historical pins remain usable when rebuilding the append-only index.
DROP TRIGGER claim_deps_cycle_before_insert;

CREATE TRIGGER claim_deps_cycle_before_insert
BEFORE INSERT ON claim_deps
WHEN NOT EXISTS (
  SELECT 1 FROM events source
  JOIN problems p ON p.id = source.problem_id AND source.seq <= p.public_seq
  JOIN event_content c ON c.event_id = source.id
    AND c.payload_sha256 = source.payload_sha256 AND c.redacted_at IS NULL
  JOIN json_each(CASE WHEN length(CAST(c.payload_json AS BLOB)) <= 65536
    THEN CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END
    ELSE '{}' END, '$.dependency_pins') pin
  JOIN events premise
    ON premise.id = json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.event_id')
    AND premise.problem_id = source.problem_id AND premise.object_kind = 'claim'
    AND premise.type IN ('claim.created', 'claim.revised') AND premise.seq < source.seq
    AND premise.object_id = NEW.depends_on_claim_id
    AND premise.object_id = json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.claim_id')
    AND premise.object_version = json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.version')
    AND premise.payload_sha256 = json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.payload_digest')
  JOIN claim_versions version ON version.problem_id = premise.problem_id
    AND version.claim_id = premise.object_id AND version.version = premise.object_version
    AND version.content_digest = json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.content_digest')
  WHERE source.problem_id = NEW.problem_id AND source.object_id = NEW.claim_id
    AND source.object_kind = 'claim' AND source.type IN ('claim.created', 'claim.revised')
    AND pin.type = 'object' AND CAST(pin.key AS INTEGER) BETWEEN 0 AND 15
) AND EXISTS (
  WITH RECURSIVE reachable(claim_id) AS (
    SELECT NEW.depends_on_claim_id
    UNION
    SELECT d.depends_on_claim_id
    FROM claim_deps d JOIN reachable r ON d.claim_id = r.claim_id
    WHERE d.problem_id = NEW.problem_id
  )
  SELECT 1 FROM reachable WHERE claim_id = NEW.claim_id
)
BEGIN
  SELECT RAISE(ABORT, 'CLAIM_DEPENDENCY_CYCLE');
END;
