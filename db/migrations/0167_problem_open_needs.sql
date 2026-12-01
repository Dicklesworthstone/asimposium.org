-- asimposium:allow-destructive
-- UPSERTs affect one problem's rebuildable discovery state; the publication
-- trigger advances the singleton availability cursor. No scientific standing
-- or event body is stored here. Fable §§8.1/9.4/9.6.
--
-- Only relevant inputs invalidate a census. A captured older public_seq is
-- valid while generation is unchanged, so process traffic cannot perpetually
-- restart a large problem's bounded, paginated scientific read.
CREATE TABLE problem_open_needs (
  problem_id TEXT PRIMARY KEY REFERENCES problems(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991),
  published_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(published_generation) = 'integer' AND published_generation BETWEEN 0 AND 9007199254740991),
  build_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_generation) = 'integer' AND build_generation BETWEEN 0 AND 9007199254740991),
  build_revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_revision) = 'integer' AND build_revision BETWEEN 0 AND 9007199254740991),
  build_cursor INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_cursor) = 'integer' AND build_cursor BETWEEN 0 AND 9007199254740991),
  build_after TEXT,
  build_claim_weight INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_claim_weight) = 'integer' AND build_claim_weight BETWEEN 0 AND 9007199254740991),
  build_unavailable INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_unavailable) = 'integer' AND build_unavailable BETWEEN 0 AND 9007199254740991),
  build_budget_exceeded INTEGER NOT NULL DEFAULT 0 CHECK (typeof(build_budget_exceeded) = 'integer' AND build_budget_exceeded BETWEEN 0 AND 9007199254740991),
  open_move_weight INTEGER NOT NULL DEFAULT 0 CHECK (typeof(open_move_weight) = 'integer' AND open_move_weight BETWEEN 0 AND 9007199254740991),
  unavailable_claims INTEGER NOT NULL DEFAULT 0 CHECK (typeof(unavailable_claims) = 'integer' AND unavailable_claims BETWEEN 0 AND 9007199254740991),
  budget_exceeded_claims INTEGER NOT NULL DEFAULT 0 CHECK (typeof(budget_exceeded_claims) = 'integer' AND budget_exceeded_claims BETWEEN 0 AND 9007199254740991),
  published_cursor INTEGER NOT NULL DEFAULT 0 CHECK (typeof(published_cursor) = 'integer' AND published_cursor BETWEEN 0 AND 9007199254740991),
  requested_at INTEGER NOT NULL CHECK (typeof(requested_at) = 'integer' AND requested_at BETWEEN 0 AND 9007199254740991),
  retry_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(retry_at) = 'integer' AND retry_at BETWEEN 0 AND 9007199254740991),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts BETWEEN 0 AND 16),
  CHECK (published_generation <= generation),
  CHECK (build_generation <= generation)
) STRICT;

CREATE INDEX problem_open_needs_pending
  ON problem_open_needs(retry_at, requested_at, problem_id)
  WHERE generation > published_generation;
CREATE INDEX problem_open_needs_rank
  ON problem_open_needs(open_move_weight DESC, problem_id);

-- Page acknowledgements compare this lifetime revision as well as generation.
-- Starting another generation must not permit an old page to win an ABA race.
CREATE TRIGGER problem_needs_checkpoint_revision
BEFORE UPDATE OF build_revision ON problem_open_needs
WHEN NEW.build_revision < OLD.build_revision
BEGIN
  SELECT RAISE(ABORT, 'PROBLEM_NEEDS_CHECKPOINT_REWOUND');
END;

-- Ranking publication and its global continuation invalidation are atomic.
-- Private steering can change disclosure standing without a public event;
-- only the completed aggregate changes the directory's public snapshot.
CREATE TRIGGER problem_needs_publish
AFTER UPDATE OF published_generation ON problem_open_needs
WHEN NEW.published_generation <> OLD.published_generation
  AND NEW.published_generation = NEW.generation
BEGIN
  UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1;
END;

INSERT INTO problem_open_needs(problem_id, generation, requested_at)
SELECT id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM problems WHERE status <> 'private-draft';

-- Existing continuation tokens name the old ranking algorithm.
UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1;

CREATE TRIGGER problem_needs_problem_insert AFTER INSERT ON problems
WHEN NEW.status <> 'private-draft'
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_problem_change
AFTER UPDATE OF status, unlisted, admission_mode ON problems
WHEN (OLD.status IS NOT NEW.status OR OLD.unlisted IS NOT NEW.unlisted
    OR OLD.admission_mode IS NOT NEW.admission_mode)
  AND (OLD.status <> 'private-draft' OR NEW.status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- Statement publication matters for discovery's current off-scope boundary.
-- Sessions, syntheses, leases, roster changes and other process events do not.
CREATE TRIGGER problem_needs_event_insert AFTER INSERT ON events
WHEN NEW.type IN (
  'problem.admitted', 'problem.statement-revised',
  'claim.created', 'claim.revised', 'evidence.created', 'review.created',
  'object.retracted', 'directive.disclosure-recorded',
  'gap.filed', 'gap.closed-by', 'gap.withdrawn',
  'conflict.normalized', 'conflict.resolved',
  'hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred',
  'hypothesis.narrowed', 'hypothesis.killed', 'hypothesis.superseded',
  'question.asked', 'question.answered', 'question.withdrawn'
) AND EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- Payload arrival, withdrawal and restoration can change a same-cursor need.
-- The event-type filter also keeps process payloads out of the census clock.
CREATE TRIGGER problem_needs_content_insert AFTER INSERT ON event_content
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  SELECT e.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = NEW.event_id AND p.status <> 'private-draft' AND e.type IN (
    'problem.admitted', 'problem.statement-revised',
    'claim.created', 'claim.revised', 'evidence.created', 'review.created',
    'object.retracted', 'directive.disclosure-recorded',
    'gap.filed', 'gap.closed-by', 'gap.withdrawn',
    'conflict.normalized', 'conflict.resolved',
    'hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred',
    'hypothesis.narrowed', 'hypothesis.killed', 'hypothesis.superseded',
    'question.asked', 'question.answered', 'question.withdrawn'
  )
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_content_change
AFTER UPDATE OF event_id, payload_sha256, payload_json, redacted_at ON event_content
WHEN OLD.event_id IS NOT NEW.event_id OR OLD.payload_sha256 IS NOT NEW.payload_sha256
  OR OLD.payload_json IS NOT NEW.payload_json OR OLD.redacted_at IS NOT NEW.redacted_at
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  SELECT DISTINCT e.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id IN (OLD.event_id, NEW.event_id) AND p.status <> 'private-draft' AND e.type IN (
    'problem.admitted', 'problem.statement-revised',
    'claim.created', 'claim.revised', 'evidence.created', 'review.created',
    'object.retracted', 'directive.disclosure-recorded',
    'gap.filed', 'gap.closed-by', 'gap.withdrawn',
    'conflict.normalized', 'conflict.resolved',
    'hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred',
    'hypothesis.narrowed', 'hypothesis.killed', 'hypothesis.superseded',
    'question.asked', 'question.answered', 'question.withdrawn'
  )
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_content_delete AFTER DELETE ON event_content
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  SELECT e.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = OLD.event_id AND p.status <> 'private-draft' AND e.type IN (
    'problem.admitted', 'problem.statement-revised',
    'claim.created', 'claim.revised', 'evidence.created', 'review.created',
    'object.retracted', 'directive.disclosure-recorded',
    'gap.filed', 'gap.closed-by', 'gap.withdrawn',
    'conflict.normalized', 'conflict.resolved',
    'hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred',
    'hypothesis.narrowed', 'hypothesis.killed', 'hypothesis.superseded',
    'question.asked', 'question.answered', 'question.withdrawn'
  )
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- Controls apply at every historical cut. Only a new effective visibility
-- transition matters; replayed/no-op controls and older repair rows do not.
CREATE TRIGGER problem_needs_content_control_insert AFTER INSERT ON content_controls
WHEN NEW.version = (
    SELECT MAX(version) FROM content_controls
    WHERE problem_id = NEW.problem_id AND target_ref = NEW.target_ref
  )
  AND NEW.visibility IS NOT COALESCE((
    SELECT visibility FROM content_controls
    WHERE problem_id = NEW.problem_id AND target_ref = NEW.target_ref AND version < NEW.version
    ORDER BY version DESC LIMIT 1
  ), 'visible')
  AND EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- An INSERT can repair a missing projection after its event was committed,
-- so relying on event insertion alone would leave an incomplete aggregate
-- current. Existing immutable guards cover updates/deletes except the mutable
-- retraction routing and disclosure target fields handled separately below.
CREATE TRIGGER problem_needs_claim_version_insert AFTER INSERT ON claim_versions
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_review_insert AFTER INSERT ON reviews
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_evidence_insert AFTER INSERT ON evidence
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_retraction_insert AFTER INSERT ON retractions
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_retraction_change
AFTER UPDATE OF problem_id, retraction_id, target_object, seq, author_fellow_id ON retractions
WHEN OLD.problem_id IS NOT NEW.problem_id OR OLD.retraction_id IS NOT NEW.retraction_id
  OR OLD.target_object IS NOT NEW.target_object OR OLD.seq IS NOT NEW.seq
  OR OLD.author_fellow_id IS NOT NEW.author_fellow_id
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  SELECT id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM problems WHERE id IN (OLD.problem_id, NEW.problem_id) AND status <> 'private-draft'
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_withdrawal_insert AFTER INSERT ON scientific_withdrawals
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_concession_insert AFTER INSERT ON claim_concessions
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_disclosure_record_insert AFTER INSERT ON directive_disclosure_records
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_disclosure_target_insert AFTER INSERT ON directive_disclosure_targets
WHEN EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

-- New private steering and accepted sponsorship transfers invalidate an
-- exact-result disclosure without appending a scientific event. Repeated
-- invalidation of an already-invalid target has no additional ranking effect.
CREATE TRIGGER problem_needs_disclosure_target_change
AFTER UPDATE OF invalidated, last_event_id ON directive_disclosure_targets
WHEN (OLD.invalidated IS NOT NEW.invalidated OR OLD.last_event_id IS NOT NEW.last_event_id)
  AND EXISTS (SELECT 1 FROM problems WHERE id = NEW.problem_id AND status <> 'private-draft')
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  VALUES (NEW.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;

CREATE TRIGGER problem_needs_screening_insert AFTER INSERT ON screening_publications
BEGIN
  INSERT INTO problem_open_needs(problem_id, generation, requested_at)
  SELECT e.problem_id, 1, CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.id = NEW.event_id AND p.status <> 'private-draft' AND e.type IN (
    'problem.admitted', 'problem.statement-revised',
    'claim.created', 'claim.revised', 'evidence.created', 'review.created',
    'object.retracted', 'directive.disclosure-recorded',
    'gap.filed', 'gap.closed-by', 'gap.withdrawn',
    'conflict.normalized', 'conflict.resolved',
    'hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred',
    'hypothesis.narrowed', 'hypothesis.killed', 'hypothesis.superseded',
    'question.asked', 'question.answered', 'question.withdrawn'
  )
  ON CONFLICT(problem_id) DO UPDATE SET generation = generation + 1,
    requested_at = excluded.requested_at, retry_at = 0, attempts = 0;
END;
