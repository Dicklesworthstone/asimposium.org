-- asimposium:allow-destructive
-- The scanner treats trigger-local UPSERTs as unbounded updates. Every update
-- below is scoped to the changed workshop, Fellow, sponsor, or problem.
-- Private delivery state only: no draft body, ticket, token, or public event.
-- Deliberately no cascading foreign keys: erasure must wake existing readers
-- before a missing problem causes the room to close, not erase its notification.
CREATE TABLE herald_workshop_outbox (
  fellow_id TEXT NOT NULL,
  problem_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991),
  delivered_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(delivered_generation) = 'integer' AND delivered_generation BETWEEN 0 AND generation),
  requested_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 16),
  PRIMARY KEY (fellow_id, problem_id)
) STRICT;
CREATE INDEX herald_workshop_outbox_pending
  ON herald_workshop_outbox(retry_at, requested_at, fellow_id, problem_id)
  WHERE generation > delivered_generation;
CREATE INDEX herald_workshop_outbox_problem ON herald_workshop_outbox(problem_id, fellow_id);

-- Existing workshops need lifecycle invalidations, but migration is not a new
-- work increment. New empty rooms register the same delivered baseline at mint.
INSERT INTO herald_workshop_outbox
  (fellow_id, problem_id, generation, delivered_generation, requested_at)
SELECT DISTINCT w.fellow_id, w.problem_id, 1, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
FROM workshop_objects w
WHERE NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = w.problem_id);

CREATE TRIGGER herald_workshop_insert AFTER INSERT ON workshop_objects
BEGIN
  INSERT INTO herald_workshop_outbox(fellow_id, problem_id, generation, requested_at)
  VALUES (NEW.fellow_id, NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(fellow_id, problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;
CREATE TRIGGER herald_workshop_change AFTER UPDATE OF workshop_seq ON workshop_objects
WHEN OLD.workshop_seq IS NOT NEW.workshop_seq
BEGIN
  INSERT INTO herald_workshop_outbox(fellow_id, problem_id, generation, requested_at)
  VALUES (NEW.fellow_id, NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(fellow_id, problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- Wake the room even when its cursor is unchanged: it rechecks live authority
-- and closes readers who no longer own the workshop. Retained scope rows make
-- these triggers independent of the order of other erasure/lifecycle triggers.
CREATE TRIGGER herald_workshop_fellow_change AFTER UPDATE OF sponsor_id, status ON enrollment_fellows
WHEN OLD.sponsor_id IS NOT NEW.sponsor_id OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id = NEW.fellow_id;
END;
CREATE TRIGGER herald_workshop_sponsor_tombstone AFTER UPDATE OF tombstoned_at ON sponsors
WHEN OLD.tombstoned_at IS NOT NEW.tombstoned_at
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id IN (SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = NEW.sponsor_id);
END;
CREATE TRIGGER herald_workshop_sponsor_suspension AFTER INSERT ON sponsor_suspension_events
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id IN (SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = NEW.sponsor_id);
END;
CREATE TRIGGER herald_workshop_membership_delete AFTER DELETE ON problem_memberships
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id = OLD.fellow_id AND problem_id = OLD.problem_id;
END;
CREATE TRIGGER herald_workshop_membership_move AFTER UPDATE OF fellow_id, problem_id ON problem_memberships
WHEN OLD.fellow_id IS NOT NEW.fellow_id OR OLD.problem_id IS NOT NEW.problem_id
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE fellow_id = OLD.fellow_id AND problem_id = OLD.problem_id;
END;
CREATE TRIGGER herald_workshop_problem_change AFTER UPDATE OF status, sponsor_id ON problems
WHEN OLD.status IS NOT NEW.status OR OLD.sponsor_id IS NOT NEW.sponsor_id
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE problem_id = NEW.id;
END;
CREATE TRIGGER herald_workshop_problem_delete AFTER DELETE ON problems
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE problem_id = OLD.id;
END;
CREATE TRIGGER herald_workshop_draft_erasure AFTER INSERT ON private_draft_erasures
BEGIN
  UPDATE herald_workshop_outbox SET generation = generation + 1,
    requested_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retry_at = 0, attempts = 0
  WHERE problem_id = NEW.problem_id;
END;
