-- Additive validation on outbox.kind (G-05 / Fable §10.2).
-- Restricts outbox rows to the six launch consumer kinds plus Tier-2 deferred
-- webhook.deliver (matching OUTBOX_ALL_ALLOWED_KINDS in outbox-consumers.ts).
-- Implemented as triggers rather than recreating the outbox table so existing
-- rows, rowids, and foreign-key references remain intact in place.

CREATE TRIGGER IF NOT EXISTS outbox_kind_check_insert
BEFORE INSERT ON outbox
WHEN NEW.kind NOT IN (
  'search.index',
  'embedding.compute',
  'synthesis.staleness',
  'og.invalidate',
  'notification.fanout',
  'screening.enrich',
  'webhook.deliver'
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_OUTBOX_KIND');
END;

CREATE TRIGGER IF NOT EXISTS outbox_kind_check_update
BEFORE UPDATE OF kind ON outbox
WHEN NEW.kind NOT IN (
  'search.index',
  'embedding.compute',
  'synthesis.staleness',
  'og.invalidate',
  'notification.fanout',
  'screening.enrich',
  'webhook.deliver'
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_OUTBOX_KIND');
END;
