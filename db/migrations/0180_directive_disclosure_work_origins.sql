-- Exact private publication links let disclosure distinguish independently
-- begun work from a retained draft carried across a sponsorship transfer.
-- Bound both the origin read and final/cached authority checks to that event.
CREATE INDEX workshop_revisions_publication_origin
  ON workshop_revisions(publication_event_id, workshop_id, version)
  WHERE publication_event_id IS NOT NULL;
