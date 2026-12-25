-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-rc1222-epic-ejsx.94): lossless row-copying rebuild of
-- sponsor_directives (copy to a side table, DROP, CREATE under the same name, INSERT the
-- rows back, restore the index and every trigger).
-- A sponsor could tell a Fellow `forbid`, and nothing ever ended it. `unforbid` ends exactly
-- one earlier `forbid`, named by its id. Both stay in this log.
--
-- The row numbers are kept: the coverage digest of every recorded disclosure contains them.
-- protocol_conflicts holds links to these rows, and its triggers and those of
-- private_draft_erasures name this table. The link checks are deferred to the commit, and no
-- table is renamed, so all of that stays as it is.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE sponsor_directives_before_unforbid AS
  SELECT rowid AS directive_row, * FROM sponsor_directives;
DROP TABLE sponsor_directives;
CREATE TABLE sponsor_directives (
  id TEXT PRIMARY KEY,
  sponsor_id TEXT NOT NULL,
  fellow_id TEXT NOT NULL REFERENCES enrollment_fellows(fellow_id),
  problem_id TEXT REFERENCES problems(id),
  verb TEXT NOT NULL CHECK (verb IN ('focus','forbid','unfocus','unforbid')),
  body TEXT CHECK (
    (verb = 'unfocus' AND body IS NULL) OR
    -- The erasure of a private draft writes its fixed text into every other verb.
    (verb = 'unforbid' AND (body IS NULL OR body = '[Private draft erased]')) OR
    (verb IN ('focus','forbid') AND length(trim(body)) BETWEEN 1 AND 500)
  ),
  notice_id TEXT NOT NULL UNIQUE REFERENCES fellow_inbox_notices(id),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 160),
  request_digest TEXT NOT NULL CHECK (
    length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'
  ),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at > 0),
  -- The prohibition that an `unforbid` ends. A prohibition ends once.
  ends_directive_id TEXT UNIQUE REFERENCES sponsor_directives(id),
  UNIQUE (sponsor_id, idempotency_key),
  CHECK ((verb = 'unforbid') = (ends_directive_id IS NOT NULL))
);
INSERT INTO sponsor_directives (rowid, id, sponsor_id, fellow_id, problem_id, verb, body,
  notice_id, idempotency_key, request_digest, created_at)
SELECT directive_row, id, sponsor_id, fellow_id, problem_id, verb, body,
  notice_id, idempotency_key, request_digest, created_at
FROM sponsor_directives_before_unforbid ORDER BY directive_row;
DROP TABLE sponsor_directives_before_unforbid;

CREATE INDEX sponsor_directives_fellow_created_idx
  ON sponsor_directives(fellow_id, created_at DESC);

-- Only a prohibition of the same sponsor for the same Fellow and problem can be ended.
CREATE TRIGGER sponsor_directives_unforbid_target BEFORE INSERT ON sponsor_directives
WHEN NEW.verb = 'unforbid' AND NOT EXISTS (
  SELECT 1 FROM sponsor_directives forbidden
  WHERE forbidden.id = NEW.ends_directive_id AND forbidden.verb = 'forbid'
    AND forbidden.sponsor_id = NEW.sponsor_id AND forbidden.fellow_id = NEW.fellow_id
    AND forbidden.problem_id IS NEW.problem_id
)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_PROHIBITION_NOT_FOUND'); END;

-- From 0112, and now the named prohibition is part of the fixed identity too.
CREATE TRIGGER sponsor_directives_no_update BEFORE UPDATE ON sponsor_directives
WHEN NOT (
  EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
  AND NEW.body IS CASE WHEN OLD.verb = 'unfocus' THEN NULL ELSE '[Private draft erased]' END
  AND NEW.id IS OLD.id AND NEW.sponsor_id IS OLD.sponsor_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.verb IS OLD.verb AND NEW.notice_id IS OLD.notice_id
  AND NEW.idempotency_key IS OLD.idempotency_key
  AND NEW.request_digest IS OLD.request_digest AND NEW.created_at IS OLD.created_at
  AND NEW.ends_directive_id IS OLD.ends_directive_id
)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_DIRECTIVE_IMMUTABLE'); END;

-- The other five triggers are unchanged (0073, 0110, 0111, 0112, 0190).
CREATE TRIGGER sponsor_directives_no_delete
BEFORE DELETE ON sponsor_directives BEGIN
  SELECT RAISE(ABORT, 'SPONSOR_DIRECTIVE_IMMUTABLE');
END;
CREATE TRIGGER export_directive_insert AFTER INSERT ON sponsor_directives BEGIN
  UPDATE sponsor_export_revisions SET revision = revision + 1 WHERE sponsor_id = NEW.sponsor_id;
END;
CREATE TRIGGER directive_disclosure_new_steering AFTER INSERT ON sponsor_directives
BEGIN
  UPDATE directive_disclosure_targets SET invalidated = 1
  WHERE (NEW.problem_id IS NULL OR problem_id = NEW.problem_id)
    AND EXISTS (SELECT 1 FROM json_each(lineage_json, '$.fellows') f
      WHERE json_extract(f.value, '$.fellow_id') = NEW.fellow_id);
END;
CREATE TRIGGER erased_problem_directive BEFORE INSERT ON sponsor_directives
WHEN EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = NEW.problem_id)
BEGIN SELECT RAISE(ABORT, 'PRIVATE_DRAFT_ERASED'); END;
CREATE TRIGGER suspended_sponsor_directive BEFORE INSERT ON sponsor_directives
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;
