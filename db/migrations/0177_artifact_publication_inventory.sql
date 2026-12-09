-- Owner recovery must page directly over accepted publication IDs without
-- sorting every historical publication or scanning other owners' work.
CREATE INDEX artifact_publications_owner_inventory
  ON artifact_publications(fellow_id, sponsor_id, artifact_origin, publication_id);
CREATE INDEX artifact_publications_upload_inventory
  ON artifact_publications(fellow_id, sponsor_id, artifact_origin, upload_id, publication_id);
