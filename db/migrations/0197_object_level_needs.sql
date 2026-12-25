-- asimposium:allow-destructive
-- Count the open work of every problem again under a new rule: a question adds
-- nothing, a kind of work counts once for each sponsor, and a gap or hypothesis
-- counts only while a move can act on it. Dropping the trigger only replaces the
-- fence of 0173; no public event and no scientific state changes.
--
-- An older Worker can be live while this migration is applied. With the new name of
-- the evaluator it can neither publish a weight of the old rule nor continue a count
-- that it began. The weights stored so far were counted by that rule, so none of them
-- stays published: until its first new count a problem stands last, in the order of ids.
DROP TRIGGER problem_needs_evaluator_witness;
CREATE TRIGGER problem_needs_evaluator_witness
BEFORE UPDATE OF build_revision ON problem_open_needs
WHEN NEW.evaluator_witness IS NOT ('object-level-needs-v1:' || NEW.build_revision)
BEGIN
  SELECT RAISE(ABORT, 'PROBLEM_NEEDS_EVALUATOR_MISMATCH');
END;

UPDATE problem_open_needs
SET generation = generation + 1,
    published_generation = 0,
    requested_at = MAX(requested_at + 1, CAST(strftime('%s','now') AS INTEGER) * 1000),
    retry_at = 0,
    attempts = 0;

-- Existing continuations of the directory name the previous order.
UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1;
