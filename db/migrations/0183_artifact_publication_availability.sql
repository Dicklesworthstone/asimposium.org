-- Delivery is an irreversible historical fact. Storage availability is a
-- separate, repairable projection; never rewrite publication receipts or
-- delivery cursors when a previously verified public object disappears.
CREATE TABLE artifact_publication_availability (
  artifact_origin TEXT NOT NULL CHECK (artifact_origin IN (
    'https://artifacts.asimposium.org','https://artifacts-staging.asimposium.org'
  )),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
  anchor_publication_id TEXT NOT NULL REFERENCES artifact_publications(publication_id),
  state TEXT NOT NULL CHECK (state IN ('available','unavailable')),
  checked_at INTEGER NOT NULL CHECK (checked_at > 0),
  next_check_at INTEGER NOT NULL CHECK (next_check_at > 0),
  failure_code TEXT CHECK (failure_code IN (
    'missing','corrupt','storage-unavailable','source-unavailable',
    'release-unavailable','private-unavailable'
  )),
  lease_token TEXT,
  lease_until INTEGER,
  binding_after TEXT NOT NULL DEFAULT '' CHECK (binding_after = ''
    OR (length(binding_after) = 35 AND substr(binding_after,1,3) = 'AP-'
      AND substr(binding_after,4) NOT GLOB '*[^a-f0-9]*')),
  PRIMARY KEY(artifact_origin,sha256),
  CHECK ((state = 'available' AND failure_code IS NULL)
    OR (state = 'unavailable' AND failure_code IS NOT NULL)),
  CHECK ((lease_token IS NULL AND lease_until IS NULL)
    OR (lease_token IS NOT NULL AND length(lease_token) = 32 AND lease_token NOT GLOB '*[^a-f0-9]*'
      AND lease_until IS NOT NULL AND lease_until > 0))
) STRICT;
CREATE INDEX artifact_publication_availability_due
  ON artifact_publication_availability(artifact_origin,next_check_at,sha256);
CREATE INDEX artifact_publications_storage_key
  ON artifact_publications(artifact_origin,sha256,publication_id);
-- One physical key may serve many lawful bindings. A single generation wakes
-- their pollers without an unbounded write fan-out across those problems.
ALTER TABLE public_cursor ADD COLUMN artifact_storage_generation INTEGER NOT NULL DEFAULT 0
  CHECK (artifact_storage_generation >= 0);

CREATE TRIGGER artifact_publication_availability_anchor
BEFORE INSERT ON artifact_publication_availability
WHEN NOT EXISTS (
  SELECT 1 FROM artifact_publications b JOIN artifact_publication_jobs j USING(publication_id)
  WHERE b.publication_id = NEW.anchor_publication_id AND j.state = 'published'
    AND b.artifact_origin = NEW.artifact_origin AND b.sha256 = NEW.sha256
)
BEGIN SELECT RAISE(ABORT,'ARTIFACT_AVAILABILITY_ANCHOR_REQUIRED'); END;
CREATE TRIGGER artifact_publication_availability_identity
BEFORE UPDATE OF artifact_origin,sha256,anchor_publication_id ON artifact_publication_availability
WHEN NEW.artifact_origin IS NOT OLD.artifact_origin OR NEW.sha256 IS NOT OLD.sha256
  OR NEW.anchor_publication_id IS NOT OLD.anchor_publication_id
BEGIN SELECT RAISE(ABORT,'ARTIFACT_AVAILABILITY_IDENTITY_IMMUTABLE'); END;

-- Existing successful delivery already verified the exact bytes. Preserve
-- that last observation, but make every old delivery immediately audit-due.
INSERT INTO artifact_publication_availability
  (artifact_origin,sha256,anchor_publication_id,state,checked_at,next_check_at)
SELECT b.artifact_origin,b.sha256,MIN(b.publication_id),'available',MAX(j.published_at),MIN(j.published_at)
FROM artifact_publication_jobs j JOIN artifact_publications b USING(publication_id)
WHERE j.state = 'published' GROUP BY b.artifact_origin,b.sha256;

CREATE TRIGGER artifact_publication_availability_delivered
AFTER UPDATE OF state ON artifact_publication_jobs
WHEN OLD.state <> 'published' AND NEW.state = 'published'
BEGIN
  INSERT INTO artifact_publication_availability
    (artifact_origin,sha256,anchor_publication_id,state,checked_at,next_check_at)
  SELECT b.artifact_origin,b.sha256,NEW.publication_id,'available',NEW.published_at,NEW.published_at + 86400000
  FROM artifact_publications b WHERE b.publication_id = NEW.publication_id
  ON CONFLICT(artifact_origin,sha256) DO UPDATE SET state = 'available', failure_code = NULL,
    checked_at = excluded.checked_at, next_check_at = excluded.next_check_at,
    lease_token = NULL, lease_until = NULL;
END;

-- Pollers must rediscover an old delivery after storage recovery. A state
-- change invalidates availability, without minting another scientific event
-- or changing the stable delivery position of the original publication.
CREATE TRIGGER artifact_publication_availability_changed
AFTER UPDATE OF state ON artifact_publication_availability
WHEN OLD.state <> NEW.state
BEGIN
  UPDATE public_cursor SET cursor = cursor + 1,
    artifact_storage_generation = artifact_storage_generation + 1 WHERE singleton = 1;
END;
