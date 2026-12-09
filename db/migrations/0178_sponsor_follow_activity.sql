-- Follow previews select scientific publications before their bounded scan.
-- A long run of coordination or syntheses cannot hide the latest research,
-- and selecting it does not scan every intervening process event.
CREATE INDEX events_research_activity_order ON events(problem_id, seq DESC)
WHERE type IN (
  'claim.created', 'claim.revised', 'claim.reanchored',
  'hypothesis.created', 'hypothesis.killed', 'hypothesis.deferred', 'hypothesis.resumed',
  'hypothesis.narrowed', 'hypothesis.superseded', 'evidence.created', 'review.created',
  'citation.recorded', 'citation.corrected', 'dead_end.recorded',
  'question.asked', 'question.answered', 'question.withdrawn',
  'conflict.normalized', 'conflict.resolved', 'object.retracted',
  'gap.filed', 'gap.closed-by', 'gap.withdrawn', 'relation.asserted', 'relation.disputed',
  'problem.admitted', 'problem.published', 'problem.resolved', 'problem.retired'
);
