-- asimposium:allow-destructive
-- Rebuild cached discovery needs under the corrected reduction-review rule.
-- A checked reduction leaves needs only after all current pinned premises have
-- completed verification. This changes no scientific state or public event.
-- Existing completed and in-progress censuses must not retain the old weight.
ALTER TABLE problem_open_needs
ADD COLUMN evaluator_witness TEXT NOT NULL DEFAULT '';

-- An old Worker can remain live while additive migrations are applied. It
-- must not consume this invalidation with the old review-need algorithm, or
-- resume a prefix checkpointed by a corrected Worker. The new writer pairs
-- the evaluator tag with EACH new revision in the same guarded UPDATE; a
-- previous correct witness cannot authorize an older writer's next revision.
CREATE TRIGGER problem_needs_evaluator_witness
BEFORE UPDATE OF build_revision ON problem_open_needs
WHEN NEW.evaluator_witness IS NOT ('reduction-review-needs-v1:' || NEW.build_revision)
BEGIN
  SELECT RAISE(ABORT, 'PROBLEM_NEEDS_EVALUATOR_MISMATCH');
END;

UPDATE problem_open_needs
SET generation = generation + 1,
    requested_at = MAX(requested_at + 1, CAST(strftime('%s','now') AS INTEGER) * 1000),
    retry_at = 0,
    attempts = 0;

-- Existing discovery continuations name the previous ranking algorithm.
UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1;
