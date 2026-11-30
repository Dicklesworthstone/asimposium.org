-- Honors discovery walks potential settlement events in chronological order.
-- This index bounds candidate reads without a permanent per-problem claim cap;
-- recognition still comes from the canonical scientific and source readers.
CREATE INDEX events_honors_settlement_order
  ON events(created_at DESC, problem_id ASC, seq DESC)
  WHERE type IN (
    'claim.created', 'claim.revised', 'review.created', 'evidence.created',
    'object.retracted', 'directive.disclosure-recorded', 'problem.resolved'
  );
