-- Delivery cursors remain immutable. A separate, problem-local availability
-- generation tells artifact pollers to restart when earlier files may have
-- disappeared or returned. Every change touches one keyed row, never a scan
-- or fan-out across publications. Ordinary new deliveries do not change it.
CREATE TABLE artifact_availability_generations (
  problem_id TEXT PRIMARY KEY REFERENCES problems(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation >= 0)
) STRICT;

CREATE TRIGGER artifact_availability_content_control
AFTER INSERT ON content_controls
WHEN EXISTS (SELECT 1 FROM problems p WHERE p.id = NEW.problem_id
  AND p.status <> 'private-draft' AND p.public_seq > 0)
BEGIN
  INSERT INTO artifact_availability_generations(problem_id, generation)
  VALUES (NEW.problem_id, 1)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER artifact_availability_redaction
AFTER UPDATE OF redacted_at ON event_content
WHEN (OLD.redacted_at IS NULL) <> (NEW.redacted_at IS NULL)
BEGIN
  INSERT INTO artifact_availability_generations(problem_id, generation)
  SELECT e.problem_id, 1 FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = NEW.event_id AND e.payload_sha256 = NEW.payload_sha256
    AND p.status <> 'private-draft' AND e.seq <= p.public_seq
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1;
END;

-- Migration 0165 retains a witness when a public payload is removed and
-- deletes it only on matching public restoration. Observe that witness so
-- trigger ordering cannot confuse a restored body with an ordinary append.
-- This also covers payloads that were already missing before this migration.
CREATE TRIGGER artifact_availability_content_removed
AFTER INSERT ON public_content_removals
BEGIN
  INSERT INTO artifact_availability_generations(problem_id, generation)
  SELECT e.problem_id, 1 FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = NEW.event_id AND p.status <> 'private-draft' AND e.seq <= p.public_seq
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER artifact_availability_content_restored
AFTER DELETE ON public_content_removals
BEGIN
  INSERT INTO artifact_availability_generations(problem_id, generation)
  SELECT e.problem_id, 1 FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = OLD.event_id AND p.status <> 'private-draft' AND e.seq <= p.public_seq
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1;
END;

CREATE TRIGGER artifact_availability_problem_visibility
AFTER UPDATE OF status ON problems
WHEN (OLD.status = 'private-draft') <> (NEW.status = 'private-draft')
BEGIN
  INSERT INTO artifact_availability_generations(problem_id, generation)
  VALUES (NEW.id, 1)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1;
END;
