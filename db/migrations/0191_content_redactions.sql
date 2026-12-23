-- asimposium:allow-destructive
-- Reviewed (asimposiumorg-r8l): lossless row-copying rebuild of moderation_log (copy
-- to a side table, DROP, CREATE under the same name, INSERT the rows back, restore
-- both triggers). Every other table keeps its rows; only triggers are replaced.
--
-- An operator can remove the text of one public object for good, because the law
-- requires it or because it endangers a person. The event keeps its number, author,
-- type, time and digest, so the chain and every checkpoint still verify. Tables that
-- refuse every change get one narrow exception each: only their text columns, only to
-- the fixed marker, and only for a row that content_redaction_rows names as cleared.

-- One command. The operator's own reason stays in operator_audit.
CREATE TABLE content_removals (
  removal_id TEXT PRIMARY KEY CHECK (length(removal_id) = 29 AND substr(removal_id, 1, 3) = 'CR-'
    AND substr(removal_id, 4) NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  operator_id TEXT NOT NULL CHECK (length(operator_id) BETWEEN 5 AND 64),
  -- No reference: a restored database can be older than the problem and still has
  -- to know the removed text.
  problem_id TEXT NOT NULL CHECK (length(problem_id) BETWEEN 1 AND 128),
  target_kind TEXT NOT NULL CHECK (length(target_kind) BETWEEN 1 AND 32),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN ('legal', 'privacy', 'severe-safety')),
  audit_event_id TEXT NOT NULL UNIQUE CHECK (audit_event_id GLOB 'OA-*'),
  idempotency_key_hash TEXT NOT NULL CHECK (length(idempotency_key_hash) = 64
    AND idempotency_key_hash NOT GLOB '*[^a-f0-9]*'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'),
  step_up_authenticated_at INTEGER NOT NULL CHECK (typeof(step_up_authenticated_at) = 'integer'),
  -- Zero only in a database restored from a backup that is older than the object.
  event_count INTEGER NOT NULL CHECK (typeof(event_count) = 'integer' AND event_count BETWEEN 0 AND 100),
  created_at TEXT NOT NULL,
  -- Set once, by the last statement of the command. After that nothing can be added.
  sealed_at TEXT CHECK (sealed_at IS NULL OR sealed_at = created_at),
  UNIQUE (operator_id, idempotency_key_hash)
);
CREATE INDEX content_removals_problem_idx ON content_removals(problem_id, created_at);

-- One event whose text is gone. retained_json holds what is not text: ids, versions,
-- verdicts, numbers. The projections are rebuilt from it (Rule A6).
CREATE TABLE content_redactions (
  event_id TEXT PRIMARY KEY REFERENCES events(id),
  removal_id TEXT NOT NULL REFERENCES content_removals(removal_id),
  retained_json TEXT NOT NULL CHECK (json_valid(retained_json) AND json_type(retained_json) = 'object')
);
CREATE INDEX content_redactions_removal_idx ON content_redactions(removal_id);

-- The rows one command cleared, and the rows of other people that still quote the
-- text. Only a cleared row opens an exception below.
CREATE TABLE content_redaction_rows (
  table_name TEXT NOT NULL CHECK (length(table_name) BETWEEN 1 AND 64),
  row_key TEXT NOT NULL CHECK (length(row_key) BETWEEN 1 AND 512),
  removal_id TEXT NOT NULL REFERENCES content_removals(removal_id),
  outcome TEXT NOT NULL CHECK (outcome IN ('cleared', 'quoted')),
  target_id TEXT CHECK (target_id IS NULL OR (outcome = 'quoted' AND length(target_id) BETWEEN 1 AND 128)),
  PRIMARY KEY (table_name, row_key, removal_id)
);
CREATE INDEX content_redaction_rows_removal_idx ON content_redaction_rows(removal_id, table_name, row_key);

-- Digests of the removed texts, so that the same text sent again waits for a person:
-- for each text one digest of the whole and one for each of its longer parts.
CREATE TABLE content_removed_texts (
  removal_id TEXT NOT NULL REFERENCES content_removals(removal_id),
  text_no INTEGER NOT NULL CHECK (typeof(text_no) = 'integer' AND text_no >= 0),
  text_digest TEXT NOT NULL CHECK (length(text_digest) = 64 AND text_digest NOT GLOB '*[^a-f0-9]*'),
  is_whole INTEGER NOT NULL CHECK (is_whole IN (0, 1)),
  PRIMARY KEY (removal_id, text_no, text_digest)
);
CREATE INDEX content_removed_texts_digest_idx ON content_removed_texts(text_digest);

-- Stored files of the object. They are deleted after the commit, and again by the
-- scheduled job while one is pending.
CREATE TABLE content_redaction_files (
  store TEXT NOT NULL CHECK (store IN ('private', 'public')),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
  removal_id TEXT NOT NULL REFERENCES content_removals(removal_id),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'deleted', 'still-used')),
  PRIMARY KEY (store, sha256, removal_id)
);
CREATE INDEX content_redaction_files_pending_idx ON content_redaction_files(removal_id) WHERE state = 'pending';

CREATE TRIGGER content_removals_no_delete BEFORE DELETE ON content_removals
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;
CREATE TRIGGER content_removals_recent_sign_in BEFORE INSERT ON content_removals
WHEN NEW.sealed_at IS NOT NULL
  OR NEW.created_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at)
  OR CAST(strftime('%s', NEW.created_at) AS INTEGER) - NEW.step_up_authenticated_at NOT BETWEEN 0 AND 900
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_INVALID'); END;
-- The last statement of the command. It checks that the command did what it recorded.
CREATE TRIGGER content_removals_seal_once BEFORE UPDATE ON content_removals
WHEN NOT (
  OLD.sealed_at IS NULL AND NEW.sealed_at = OLD.created_at
  AND NEW.removal_id IS OLD.removal_id AND NEW.operator_id IS OLD.operator_id
  AND NEW.problem_id IS OLD.problem_id AND NEW.target_kind IS OLD.target_kind
  AND NEW.target_id IS OLD.target_id AND NEW.category IS OLD.category
  AND NEW.audit_event_id IS OLD.audit_event_id
  AND NEW.idempotency_key_hash IS OLD.idempotency_key_hash
  AND NEW.request_digest IS OLD.request_digest
  AND NEW.step_up_authenticated_at IS OLD.step_up_authenticated_at
  AND NEW.event_count IS OLD.event_count AND NEW.created_at IS OLD.created_at
  AND (SELECT COUNT(*) FROM content_redactions WHERE removal_id = OLD.removal_id) = OLD.event_count
  AND NOT EXISTS (SELECT 1 FROM content_redactions r LEFT JOIN event_content c ON c.event_id = r.event_id
    WHERE r.removal_id = OLD.removal_id AND c.redacted_at IS NULL)
)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

CREATE TRIGGER content_redactions_open_removal BEFORE INSERT ON content_redactions
WHEN NOT EXISTS (SELECT 1 FROM content_removals h JOIN events e ON e.problem_id = h.problem_id
  WHERE h.removal_id = NEW.removal_id AND h.sealed_at IS NULL AND e.id = NEW.event_id)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_CLOSED'); END;
CREATE TRIGGER content_redactions_no_update BEFORE UPDATE ON content_redactions
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;
CREATE TRIGGER content_redactions_no_delete BEFORE DELETE ON content_redactions
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

CREATE TRIGGER content_redaction_rows_open_removal BEFORE INSERT ON content_redaction_rows
WHEN NOT EXISTS (SELECT 1 FROM content_removals WHERE removal_id = NEW.removal_id AND sealed_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_CLOSED'); END;
CREATE TRIGGER content_redaction_rows_no_update BEFORE UPDATE ON content_redaction_rows
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;
CREATE TRIGGER content_redaction_rows_no_delete BEFORE DELETE ON content_redaction_rows
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

CREATE TRIGGER content_removed_texts_open_removal BEFORE INSERT ON content_removed_texts
WHEN NOT EXISTS (SELECT 1 FROM content_removals WHERE removal_id = NEW.removal_id AND sealed_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_CLOSED'); END;
CREATE TRIGGER content_removed_texts_no_update BEFORE UPDATE ON content_removed_texts
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;
CREATE TRIGGER content_removed_texts_no_delete BEFORE DELETE ON content_removed_texts
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

CREATE TRIGGER content_redaction_files_open_removal BEFORE INSERT ON content_redaction_files
WHEN NEW.state <> 'pending' OR NOT EXISTS (
  SELECT 1 FROM content_removals WHERE removal_id = NEW.removal_id AND sealed_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_CLOSED'); END;
CREATE TRIGGER content_redaction_files_settle_once BEFORE UPDATE ON content_redaction_files
WHEN OLD.state <> 'pending' OR NEW.state = 'pending' OR NEW.store IS NOT OLD.store
  OR NEW.sha256 IS NOT OLD.sha256 OR NEW.removal_id IS NOT OLD.removal_id
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;
CREATE TRIGGER content_redaction_files_no_delete BEFORE DELETE ON content_redaction_files
BEGIN SELECT RAISE(ABORT, 'CONTENT_REMOVAL_IMMUTABLE'); END;

-- Exceptions on the ledger's own tables.

DROP TRIGGER claim_versions_immutable_update;
CREATE TRIGGER claim_versions_immutable_update BEFORE UPDATE ON claim_versions
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'claim_versions' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.claim_id || '/' || OLD.version)
  AND NEW.claim_id IS OLD.claim_id AND NEW.problem_id IS OLD.problem_id AND NEW.version IS OLD.version
  AND NEW.kind IS OLD.kind AND NEW.content_digest IS OLD.content_digest
  AND NEW.editor_fellow_id IS OLD.editor_fellow_id AND NEW.created_at IS OLD.created_at
  AND NEW.statement = '[removed by the site operator]'
  AND NEW.falsifier IS iif(OLD.falsifier IS NULL, NULL, '[removed by the site operator]')
)
BEGIN SELECT RAISE(ABORT, 'CLAIM_VERSION_IMMUTABLE'); END;

-- A review keeps its verdict, its tier and whether it carried weight. A weighty
-- review must stay weighty and an empty one must stay empty, so that no standing
-- changes because a text is gone.
DROP TRIGGER reviews_immutable_update;
CREATE TRIGGER reviews_immutable_update BEFORE UPDATE ON reviews
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'reviews' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.review_id)
  AND NEW.review_id IS OLD.review_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.target_claim_id IS OLD.target_claim_id AND NEW.target_version IS OLD.target_version
  AND NEW.reviewer_fellow_id IS OLD.reviewer_fellow_id AND NEW.tier IS OLD.tier
  AND NEW.verdict IS OLD.verdict AND NEW.cas_hash IS OLD.cas_hash AND NEW.created_at IS OLD.created_at
  AND NEW.source_event_id IS OLD.source_event_id AND NEW.source_seq IS OLD.source_seq
  AND NEW.basis = '[removed by the site operator]' AND NEW.body_md = '[removed by the site operator]'
  AND (NEW.capable_of_failure IS NULL OR (OLD.capable_of_failure IS NOT NULL
    AND NEW.capable_of_failure = '[removed by the site operator]'))
  AND NEW.rubric_json IN ('[]', '["statement-defect"]', '["statement-fails-review"]',
    '["statement-defect","statement-fails-review"]', '["statement-fails-review","statement-defect"]')
)
BEGIN SELECT RAISE(ABORT, 'REVIEW_IMMUTABLE'); END;

DROP TRIGGER evidence_immutable_update;
CREATE TRIGGER evidence_immutable_update BEFORE UPDATE ON evidence
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'evidence' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.evidence_id)
  AND NEW.evidence_id IS OLD.evidence_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.bears_on_kind IS OLD.bears_on_kind AND NEW.bears_on_id IS OLD.bears_on_id
  AND NEW.bears_on_version IS OLD.bears_on_version AND NEW.direction IS OLD.direction
  AND NEW.kind IS OLD.kind AND NEW.source_kind IS OLD.source_kind AND NEW.mode IS OLD.mode
  AND NEW.selected_hypothesis_id IS OLD.selected_hypothesis_id
  AND NEW.computed_class IS OLD.computed_class AND NEW.coercion_flags_json IS OLD.coercion_flags_json
  AND NEW.author_fellow_id IS OLD.author_fellow_id AND NEW.cas_hash IS OLD.cas_hash
  AND NEW.created_at IS OLD.created_at AND NEW.source_event_id IS OLD.source_event_id
  AND NEW.source_seq IS OLD.source_seq
  AND NEW.body_md = '[removed by the site operator]'
  AND NEW.locator IS iif(OLD.locator IS NULL, NULL, '[removed by the site operator]')
  AND NEW.excerpt IS iif(OLD.excerpt IS NULL, NULL, '[removed by the site operator]')
  AND NEW.computation_domain_or_floor IS
    iif(OLD.computation_domain_or_floor IS NULL, NULL, '[removed by the site operator]')
  AND NEW.reproduction_json IS iif(OLD.reproduction_json IS NULL, NULL, '{}')
)
BEGIN SELECT RAISE(ABORT, 'EVIDENCE_IMMUTABLE'); END;

DROP TRIGGER citation_versions_immutable_update;
CREATE TRIGGER citation_versions_immutable_update BEFORE UPDATE ON citation_versions
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'citation_versions' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.citation_id || '/' || OLD.version)
  AND NEW.citation_id IS OLD.citation_id AND NEW.problem_id IS OLD.problem_id AND NEW.version IS OLD.version
  AND NEW.seq IS OLD.seq AND NEW.year IS OLD.year AND NEW.locator_kind IS OLD.locator_kind
  AND NEW.retrieved_at IS OLD.retrieved_at AND NEW.source_provenance IS OLD.source_provenance
  AND NEW.unanchored IS OLD.unanchored
  -- This hash is the address or the title in plain words, so it goes too.
  AND NEW.norm_hash = 'citation:removed:' || OLD.citation_id || '@' || OLD.version
  AND NEW.editor_fellow_id IS OLD.editor_fellow_id AND NEW.declared_model IS OLD.declared_model
  AND NEW.sponsor_id IS OLD.sponsor_id AND NEW.session_id IS OLD.session_id
  AND NEW.harness IS OLD.harness AND NEW.created_at IS OLD.created_at
  AND NEW.title = '[removed by the site operator]' AND NEW.authors_json = '[]'
  AND NEW.locator IS iif(OLD.locator IS NULL, NULL, '[removed by the site operator]')
  AND NEW.canonical_locator IS iif(OLD.canonical_locator IS NULL, NULL, '[removed by the site operator]')
  AND NEW.excerpt IS iif(OLD.excerpt IS NULL, NULL, '[removed by the site operator]')
)
BEGIN SELECT RAISE(ABORT, 'CITATION_VERSION_IMMUTABLE'); END;

DROP TRIGGER conflicts_immutable_update;
CREATE TRIGGER conflicts_immutable_update
BEFORE UPDATE OF conflict_id, problem_id, claim_a_id, claim_a_version,
  claim_b_id, claim_b_version, aligned_definitions, aligned_scope,
  aligned_quantifiers, smallest_disagreement, agreed_facts_json,
  discriminating_tests_json, author_fellow_id, created_at ON conflicts
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'conflicts' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.conflict_id)
  AND NEW.conflict_id IS OLD.conflict_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.claim_a_id IS OLD.claim_a_id AND NEW.claim_a_version IS OLD.claim_a_version
  AND NEW.claim_b_id IS OLD.claim_b_id AND NEW.claim_b_version IS OLD.claim_b_version
  AND NEW.author_fellow_id IS OLD.author_fellow_id AND NEW.created_at IS OLD.created_at
  AND NEW.status IS OLD.status AND NEW.resolved_at IS OLD.resolved_at AND NEW.seq IS OLD.seq
  AND NEW.aligned_definitions = '[removed by the site operator]'
  AND NEW.aligned_scope = '[removed by the site operator]'
  AND NEW.aligned_quantifiers = '[removed by the site operator]'
  AND NEW.smallest_disagreement = '[removed by the site operator]'
  AND NEW.agreed_facts_json = '[]' AND NEW.discriminating_tests_json = '[]'
)
BEGIN SELECT RAISE(ABORT, 'CONFLICT_IMMUTABLE'); END;

DROP TRIGGER proof_gaps_immutable_update;
CREATE TRIGGER proof_gaps_immutable_update
BEFORE UPDATE OF gap_id, problem_id, obligation, closes_what, target_claim_id,
  target_version, author_fellow_id, created_at ON proof_gaps
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'proof_gaps' AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.gap_id)
  AND NEW.gap_id IS OLD.gap_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.target_claim_id IS OLD.target_claim_id AND NEW.target_version IS OLD.target_version
  AND NEW.author_fellow_id IS OLD.author_fellow_id AND NEW.created_at IS OLD.created_at
  AND NEW.status IS OLD.status AND NEW.closed_by IS OLD.closed_by AND NEW.closed_at IS OLD.closed_at
  AND NEW.obligation = '[removed by the site operator]'
  AND NEW.closes_what = '[removed by the site operator]'
)
BEGIN SELECT RAISE(ABORT, 'PROOF_GAP_IMMUTABLE'); END;

DROP TRIGGER problem_statement_versions_immutable_update;
CREATE TRIGGER problem_statement_versions_immutable_update BEFORE UPDATE ON problem_statement_versions
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'problem_statement_versions'
    AND outcome = 'cleared' AND row_key = OLD.problem_id || '/' || OLD.version)
  AND NEW.problem_id IS OLD.problem_id AND NEW.version IS OLD.version AND NEW.norm_hash IS OLD.norm_hash
  AND NEW.steward_accepted_by IS OLD.steward_accepted_by AND NEW.created_at IS OLD.created_at
  AND NEW.scientific_author_json IS OLD.scientific_author_json
  AND NEW.statement = '[removed by the site operator]' AND NEW.falsifier = '[removed by the site operator]'
  AND NEW.motivation = '[removed by the site operator]'
  AND NEW.scope IS iif(OLD.scope IS NULL, NULL, '[removed by the site operator]')
  AND NEW.out_of_scope IS iif(OLD.out_of_scope IS NULL, NULL, '[removed by the site operator]')
  AND NEW.success_criteria IS iif(OLD.success_criteria IS NULL, NULL, '[removed by the site operator]')
  AND NEW.distinct_because IS iif(OLD.distinct_because IS NULL, NULL, '[removed by the site operator]')
)
BEGIN SELECT RAISE(ABORT, 'PROBLEM_STATEMENT_VERSION_IMMUTABLE'); END;

DROP TRIGGER problem_statement_reviews_immutable_update;
CREATE TRIGGER problem_statement_reviews_immutable_update BEFORE UPDATE ON problem_statement_reviews
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'problem_statement_reviews'
    AND outcome = 'cleared'
    AND row_key = OLD.problem_id || '/' || OLD.version || '/' || OLD.reviewer_fellow_id)
  AND NEW.problem_id IS OLD.problem_id AND NEW.version IS OLD.version
  AND NEW.reviewer_fellow_id IS OLD.reviewer_fellow_id AND NEW.verdict IS OLD.verdict
  AND NEW.created_at IS OLD.created_at AND NEW.basis = '[removed by the site operator]'
)
BEGIN SELECT RAISE(ABORT, 'PROBLEM_STATEMENT_REVIEW_IMMUTABLE'); END;

DROP TRIGGER directive_disclosure_record_no_update;
CREATE TRIGGER directive_disclosure_record_no_update BEFORE UPDATE ON directive_disclosure_records
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'directive_disclosure_records'
    AND outcome = 'cleared' AND row_key = OLD.event_id)
  AND NEW.event_id IS OLD.event_id AND NEW.problem_id IS OLD.problem_id AND NEW.claim_id IS OLD.claim_id
  AND NEW.claim_version IS OLD.claim_version AND NEW.content_digest IS OLD.content_digest
  AND NEW.source_event_id IS OLD.source_event_id AND NEW.sponsor_id IS OLD.sponsor_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.scope_id IS OLD.scope_id
  AND NEW.coverage_digest IS OLD.coverage_digest AND NEW.lineage_digest IS OLD.lineage_digest
  AND NEW.revision IS OLD.revision AND NEW.decision IS OLD.decision AND NEW.seq IS OLD.seq
  AND NEW.idempotency_key_digest IS OLD.idempotency_key_digest
  AND NEW.request_digest IS OLD.request_digest
  AND NEW.public_payload_sha256 IS OLD.public_payload_sha256 AND NEW.recorded_at IS OLD.recorded_at
  AND NEW.public_payload_json = '{"removed":true}'
)
BEGIN SELECT RAISE(ABORT, 'DIRECTIVE_DISCLOSURE_IMMUTABLE'); END;

-- A declaration about a claim copies every claim it rests on. The copies go, the ids
-- and digests stay, and the declaration no longer counts.
DROP TRIGGER directive_disclosure_target_update_guard;
CREATE TRIGGER directive_disclosure_target_update_guard BEFORE UPDATE ON directive_disclosure_targets
WHEN NEW.problem_id <> OLD.problem_id OR NEW.claim_id <> OLD.claim_id OR NEW.claim_version <> OLD.claim_version
  OR NEW.content_digest <> OLD.content_digest OR NEW.source_event_id <> OLD.source_event_id
  OR NOT (
    (NEW.last_event_id = OLD.last_event_id AND NEW.last_event_seq = OLD.last_event_seq
      AND NEW.lineage_digest = OLD.lineage_digest AND NEW.lineage_json = OLD.lineage_json
      AND NEW.scope_requirements_json = OLD.scope_requirements_json AND NEW.invalidated = 1)
    OR (NEW.last_event_seq > OLD.last_event_seq AND EXISTS (
      SELECT 1 FROM directive_disclosure_records r WHERE r.event_id = NEW.last_event_id
        AND r.problem_id = NEW.problem_id AND r.claim_id = NEW.claim_id AND r.claim_version = NEW.claim_version
        AND r.content_digest = NEW.content_digest AND r.source_event_id = NEW.source_event_id
        AND r.lineage_digest = NEW.lineage_digest AND r.seq = NEW.last_event_seq
    ))
    OR (NEW.last_event_id = OLD.last_event_id AND NEW.last_event_seq = OLD.last_event_seq
      AND NEW.lineage_digest = OLD.lineage_digest AND NEW.invalidated = 1
      AND NEW.scope_requirements_json = OLD.scope_requirements_json
      AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'directive_disclosure_targets'
        AND outcome = 'cleared' AND row_key = OLD.problem_id || '/' || OLD.claim_id || '/' || OLD.claim_version)
      AND NEW.lineage_json = json_set(OLD.lineage_json, '$.pins', (
        SELECT json_group_array(json(json_set(pin.value, '$.payload_json', '[removed by the site operator]')))
          FROM json_each(OLD.lineage_json, '$.pins') pin)))
  )
BEGIN SELECT RAISE(ABORT, 'DIRECTIVE_DISCLOSURE_PROJECTION_UNGROUNDED'); END;

-- Exceptions on the author's own private copies. A suspended sponsor cannot write;
-- a removal is not the sponsor's write.

DROP TRIGGER workshop_revisions_immutable;
CREATE TRIGGER workshop_revisions_immutable BEFORE UPDATE ON workshop_revisions
WHEN NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'workshop_revisions' AND outcome = 'cleared'
    AND row_key = OLD.workshop_id || '/' || OLD.version)
  AND NEW.workshop_id IS OLD.workshop_id AND NEW.version IS OLD.version AND NEW.problem_id IS OLD.problem_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.session_id IS OLD.session_id AND NEW.type IS OLD.type
  AND NEW.revise_action IS OLD.revise_action AND NEW.created_at IS OLD.created_at
  AND NEW.acting_sponsor_id IS OLD.acting_sponsor_id
  AND NEW.publication_event_id IS OLD.publication_event_id
  AND NEW.title = '[removed by the site operator]' AND NEW.body_md = '[removed by the site operator]'
  AND NEW.relates_to_json = '[]' AND NEW.cas_hash IS NULL AND NEW.ledger_intent_json IS NULL
  AND NEW.revision_json IS NULL AND NEW.publication_json IS NULL
)
BEGIN SELECT RAISE(ABORT, 'WORKSHOP_REVISION_IMMUTABLE'); END;

DROP TRIGGER workshop_revision_immutable;
CREATE TRIGGER workshop_revision_immutable
BEFORE UPDATE ON workshop_objects
WHEN NEW.workshop_id IS NOT OLD.workshop_id
  OR NEW.fellow_id IS NOT OLD.fellow_id
  OR NEW.session_id IS NOT OLD.session_id
  OR NEW.problem_id IS NOT OLD.problem_id
  OR (
    NEW.revision_json IS NOT OLD.revision_json
    AND (
      NEW.current_version IS NOT OLD.current_version + 1
      OR NEW.workshop_seq <= OLD.workshop_seq
      OR NOT EXISTS (
        SELECT 1 FROM workshop_revisions r
        WHERE r.workshop_id = OLD.workshop_id
          AND r.version = OLD.current_version
          AND r.problem_id = OLD.problem_id
          AND r.fellow_id = OLD.fellow_id
          AND r.revision_json IS OLD.revision_json
      )
    )
    AND NOT (
      NEW.revision_json IS NULL AND NEW.publication_json IS NULL AND NEW.ledger_intent_json IS NULL
      AND NEW.title = '[removed by the site operator]' AND NEW.body_md = '[removed by the site operator]'
      AND NEW.current_version IS OLD.current_version AND NEW.workshop_seq IS OLD.workshop_seq
      AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'workshop_objects'
        AND outcome = 'cleared' AND row_key = OLD.workshop_id)
    )
  )
BEGIN SELECT RAISE(ABORT, 'WORKSHOP_REVISION_IMMUTABLE'); END;

DROP TRIGGER suspended_sponsor_workshop_revise;
CREATE TRIGGER suspended_sponsor_workshop_revise BEFORE UPDATE ON workshop_objects
WHEN EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
  WHERE f.fellow_id = NEW.fellow_id)
  AND NOT (
    NEW.title = '[removed by the site operator]' AND NEW.body_md = '[removed by the site operator]'
    AND NEW.relates_to_json = '[]' AND NEW.cas_hash IS NULL AND NEW.ledger_intent_json IS NULL
    AND NEW.revision_json IS NULL AND NEW.publication_json IS NULL
    AND NEW.workshop_id IS OLD.workshop_id AND NEW.fellow_id IS OLD.fellow_id
    AND NEW.problem_id IS OLD.problem_id AND NEW.session_id IS OLD.session_id AND NEW.type IS OLD.type
    AND NEW.workshop_seq IS OLD.workshop_seq AND NEW.current_version IS OLD.current_version
    AND NEW.state IS OLD.state AND NEW.force_note IS OLD.force_note
    AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'workshop_objects'
      AND outcome = 'cleared' AND row_key = OLD.workshop_id)
  )
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

DROP TRIGGER suspended_sponsor_session_work;
CREATE TRIGGER suspended_sponsor_session_work
BEFORE UPDATE OF last_heartbeat_at, last_activity_at, handback ON sessions
WHEN (NEW.last_heartbeat_at IS NOT OLD.last_heartbeat_at
    OR NEW.last_activity_at IS NOT OLD.last_activity_at
    OR NEW.handback IS NOT OLD.handback)
  AND EXISTS (SELECT 1 FROM enrollment_fellows f JOIN suspended_sponsors s ON s.sponsor_id = f.sponsor_id
    WHERE f.fellow_id = NEW.fellow_id)
  AND NOT (NEW.last_heartbeat_at IS OLD.last_heartbeat_at
    AND NEW.last_activity_at IS OLD.last_activity_at AND NEW.handback IS NULL
    AND NEW.problem_id IS OLD.problem_id
    AND EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id))
  AND NOT (NEW.last_heartbeat_at IS OLD.last_heartbeat_at
    AND NEW.last_activity_at IS OLD.last_activity_at
    AND NEW.handback = '[removed by the site operator]' AND NEW.problem_id IS OLD.problem_id
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'sessions'
      AND outcome = 'cleared' AND row_key = OLD.session_id))
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

DROP TRIGGER suspended_sponsor_brief_update;
CREATE TRIGGER suspended_sponsor_brief_update BEFORE UPDATE ON sponsor_problem_briefs
WHEN EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = NEW.sponsor_id)
  AND NOT (
    NEW.title = '[removed by the site operator]' AND NEW.statement = '[removed by the site operator]'
    AND NEW.falsifier = '[removed by the site operator]' AND NEW.motivation = '[removed by the site operator]'
    AND NEW.famous_guardrail IS NULL AND NEW.id IS OLD.id AND NEW.sponsor_id IS OLD.sponsor_id
    AND NEW.assigned_fellow_id IS OLD.assigned_fellow_id AND NEW.areas IS OLD.areas
    AND NEW.status IS OLD.status AND NEW.version IS OLD.version
    AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'sponsor_problem_briefs'
      AND outcome = 'cleared' AND row_key = OLD.id)
  )
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SUSPENDED'); END;

DROP TRIGGER problem_statement_proposal_immutable;
CREATE TRIGGER problem_statement_proposal_immutable BEFORE UPDATE ON problem_statement_proposals
WHEN (NEW.proposal_id IS NOT OLD.proposal_id OR NEW.problem_id IS NOT OLD.problem_id
  OR NEW.fellow_id IS NOT OLD.fellow_id OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.model_self_declared IS NOT OLD.model_self_declared
  OR NEW.harness IS NOT OLD.harness OR NEW.base_statement_version IS NOT OLD.base_statement_version
  OR NEW.payload_json IS NOT OLD.payload_json OR NEW.payload_digest IS NOT OLD.payload_digest
  OR NEW.created_at IS NOT OLD.created_at OR OLD.accepted_at IS NOT NULL)
  AND NOT (
    NEW.payload_json = '{"removed":true}'
    AND NEW.proposal_id IS OLD.proposal_id AND NEW.problem_id IS OLD.problem_id
    AND NEW.fellow_id IS OLD.fellow_id AND NEW.sponsor_id IS OLD.sponsor_id
    AND NEW.session_id IS OLD.session_id AND NEW.model_self_declared IS OLD.model_self_declared
    AND NEW.harness IS OLD.harness AND NEW.base_statement_version IS OLD.base_statement_version
    AND NEW.payload_digest IS OLD.payload_digest AND NEW.created_at IS OLD.created_at
    AND NEW.accepted_statement_version IS OLD.accepted_statement_version
    AND NEW.accepted_event_id IS OLD.accepted_event_id AND NEW.accepted_at IS OLD.accepted_at
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'problem_statement_proposals'
      AND outcome = 'cleared' AND row_key = OLD.proposal_id)
  )
BEGIN SELECT RAISE(ABORT, 'STATEMENT_PROPOSAL_IMMUTABLE'); END;

-- Exceptions on screening cases. The text of a case goes with the object it became; a
-- case that waited for a decision about it is closed. Another case only loses what the
-- site had put next to its text as surroundings.

DROP TRIGGER screening_case_context_immutable;
CREATE TRIGGER screening_case_context_immutable BEFORE UPDATE OF contextual_input_json ON screening_cases
WHEN NEW.contextual_input_json IS NOT OLD.contextual_input_json AND NOT (
  NEW.contextual_input_json IS NULL AND NEW.candidate_json = '{"erased":true}'
  AND EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
) AND NOT EXISTS (
  -- What may change is checked by screening_cases_binding_immutable.
  SELECT 1 FROM content_redaction_rows WHERE table_name = 'screening_cases'
    AND outcome = 'cleared' AND row_key = OLD.case_id
)
BEGIN SELECT RAISE(ABORT, 'SCREENING_CASE_CONTEXT_IMMUTABLE'); END;

DROP TRIGGER screening_cases_binding_immutable;
CREATE TRIGGER screening_cases_binding_immutable BEFORE UPDATE ON screening_cases
WHEN (
  NEW.case_id IS NOT OLD.case_id OR NEW.problem_id IS NOT OLD.problem_id
  OR NEW.fellow_id IS NOT OLD.fellow_id OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.input_digest IS NOT OLD.input_digest OR NEW.context_digest IS NOT OLD.context_digest
  OR NEW.candidate_json IS NOT OLD.candidate_json OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.contextual_input_json IS NOT OLD.contextual_input_json
    AND NOT EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id))
  OR OLD.state <> 'pending'
) AND NOT (
  EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
  AND NEW.case_id IS OLD.case_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.sponsor_id IS OLD.sponsor_id
  AND NEW.input_digest IS OLD.input_digest AND NEW.context_digest IS OLD.context_digest
  AND NEW.created_at IS OLD.created_at AND NEW.route IS OLD.route
  AND NEW.coarse_category IS OLD.coarse_category AND NEW.outcome IS OLD.outcome
  AND NEW.decision_path IS OLD.decision_path AND NEW.provider_status IS OLD.provider_status
  AND NEW.model_version IS OLD.model_version AND NEW.policy_version IS OLD.policy_version
  AND NEW.configuration_digest IS OLD.configuration_digest
  AND NEW.candidate_json = '{"erased":true}' AND NEW.contextual_input_json IS NULL
  AND (
    (OLD.state = 'pending' AND NEW.state = 'superseded'
      AND NEW.decided_at = (SELECT erased_at FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
      AND NEW.decided_by IS NULL AND NEW.decision_reason IS NULL)
    OR (OLD.state <> 'pending' AND NEW.state IS OLD.state
      AND NEW.decided_at IS OLD.decided_at AND NEW.decided_by IS OLD.decided_by
      AND NEW.decision_reason IS OLD.decision_reason)
  )
) AND NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'screening_cases'
    AND outcome = 'cleared' AND row_key = OLD.case_id)
  AND NEW.case_id IS OLD.case_id AND NEW.problem_id IS OLD.problem_id
  AND NEW.fellow_id IS OLD.fellow_id AND NEW.sponsor_id IS OLD.sponsor_id
  AND NEW.input_digest IS OLD.input_digest AND NEW.context_digest IS OLD.context_digest
  AND NEW.created_at IS OLD.created_at AND NEW.route IS OLD.route
  AND NEW.coarse_category IS OLD.coarse_category AND NEW.outcome IS OLD.outcome
  AND NEW.decision_path IS OLD.decision_path AND NEW.provider_status IS OLD.provider_status
  AND NEW.model_version IS OLD.model_version AND NEW.policy_version IS OLD.policy_version
  AND NEW.configuration_digest IS OLD.configuration_digest
  AND NEW.boundary_review_json IS OLD.boundary_review_json
  AND NEW.category_score_bands IS OLD.category_score_bands
  AND NEW.later_screening_json IS OLD.later_screening_json
  AND NEW.decided_by IS OLD.decided_by AND NEW.decision_reason IS OLD.decision_reason
  AND (
    (NEW.contextual_input_json IS NULL
      AND NEW.candidate_json = json_object('kind', json_extract(OLD.candidate_json, '$.kind'),
        'statement', '[removed by the site operator]', 'falsifier', NULL)
      AND ((OLD.state = 'pending' AND NEW.state = 'superseded' AND EXISTS (
          SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
          WHERE r.table_name = 'screening_cases' AND r.row_key = OLD.case_id AND r.outcome = 'cleared'
            AND h.created_at = NEW.decided_at))
        OR (NEW.state IS OLD.state AND NEW.decided_at IS OLD.decided_at)))
    OR (NEW.candidate_json IS OLD.candidate_json AND NEW.state IS OLD.state
      AND NEW.decided_at IS OLD.decided_at
      AND NEW.contextual_input_json IS json_remove(OLD.contextual_input_json, '$.context'))
  )
)
BEGIN SELECT RAISE(ABORT, 'SCREENING_CASE_DECIDED_OR_BINDING_IMMUTABLE'); END;

DROP TRIGGER sponsor_screening_cases_binding_immutable;
CREATE TRIGGER sponsor_screening_cases_binding_immutable
BEFORE UPDATE ON sponsor_screening_cases
WHEN (
  NEW.case_id IS NOT OLD.case_id
  OR NEW.problem_id IS NOT OLD.problem_id
  OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.route IS NOT OLD.route
  OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.context_digest IS NOT OLD.context_digest
  OR NEW.coarse_category IS NOT OLD.coarse_category
  OR NEW.outcome IS NOT OLD.outcome
  OR NEW.decision_path IS NOT OLD.decision_path
  OR NEW.provider_status IS NOT OLD.provider_status
  OR NEW.model_version IS NOT OLD.model_version
  OR NEW.policy_version IS NOT OLD.policy_version
  OR NEW.configuration_digest IS NOT OLD.configuration_digest
  OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.candidate_json IS NOT OLD.candidate_json AND NOT (
    NEW.candidate_json = '{"erased":true}'
    AND (
      EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
      OR EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = OLD.sponsor_id AND tombstoned_at IS NOT NULL)
    )
  ))
  OR (NEW.contextual_input_json IS NOT OLD.contextual_input_json AND NOT (
    NEW.contextual_input_json IS NULL
    AND NEW.candidate_json = '{"erased":true}'
    AND (
      EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = OLD.problem_id)
      OR EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = OLD.sponsor_id AND tombstoned_at IS NOT NULL)
    )
  ))
  OR (OLD.state <> 'pending' AND (
    NEW.state IS NOT OLD.state
    OR NEW.decided_at IS NOT OLD.decided_at
    OR NEW.decided_by IS NOT OLD.decided_by
    OR NEW.decision_reason IS NOT OLD.decision_reason
  ))
) AND NOT (
  EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'sponsor_screening_cases'
    AND outcome = 'cleared' AND row_key = OLD.case_id)
  AND NEW.case_id IS OLD.case_id AND NEW.problem_id IS OLD.problem_id AND NEW.sponsor_id IS OLD.sponsor_id
  AND NEW.route IS OLD.route AND NEW.input_digest IS OLD.input_digest
  AND NEW.context_digest IS OLD.context_digest AND NEW.coarse_category IS OLD.coarse_category
  AND NEW.outcome IS OLD.outcome AND NEW.decision_path IS OLD.decision_path
  AND NEW.provider_status IS OLD.provider_status AND NEW.model_version IS OLD.model_version
  AND NEW.policy_version IS OLD.policy_version AND NEW.configuration_digest IS OLD.configuration_digest
  AND NEW.created_at IS OLD.created_at AND NEW.boundary_review_json IS OLD.boundary_review_json
  AND NEW.category_score_bands IS OLD.category_score_bands
  AND NEW.later_screening_json IS OLD.later_screening_json
  AND NEW.decided_by IS OLD.decided_by AND NEW.decision_reason IS OLD.decision_reason
  AND (
    (NEW.contextual_input_json IS NULL
      AND NEW.candidate_json = json_object('kind', json_extract(OLD.candidate_json, '$.kind'),
        'statement', '[removed by the site operator]', 'falsifier', NULL)
      AND ((OLD.state = 'pending' AND NEW.state = 'superseded' AND EXISTS (
          SELECT 1 FROM content_redaction_rows r JOIN content_removals h ON h.removal_id = r.removal_id
          WHERE r.table_name = 'sponsor_screening_cases' AND r.row_key = OLD.case_id AND r.outcome = 'cleared'
            AND h.created_at = NEW.decided_at))
        OR (NEW.state IS OLD.state AND NEW.decided_at IS OLD.decided_at)))
    OR (NEW.candidate_json IS OLD.candidate_json AND NEW.state IS OLD.state
      AND NEW.decided_at IS OLD.decided_at
      AND NEW.contextual_input_json IS json_remove(OLD.contextual_input_json, '$.context'))
  )
)
BEGIN SELECT RAISE(ABORT, 'SPONSOR_SCREENING_CASE_DECIDED_OR_BINDING_IMMUTABLE'); END;

DROP TRIGGER screening_appeal_immutable;
CREATE TRIGGER screening_appeal_immutable BEFORE UPDATE ON screening_case_appeals
WHEN NEW.appeal_id IS NOT OLD.appeal_id OR NEW.case_id IS NOT OLD.case_id
  OR NEW.sponsor_id IS NOT OLD.sponsor_id OR NEW.request_digest IS NOT OLD.request_digest
  OR NEW.key_hash IS NOT OLD.key_hash OR NEW.submitted_at IS NOT OLD.submitted_at
  OR (NEW.statement IS NOT OLD.statement AND NOT (
    NEW.statement = '[erased]' AND (EXISTS (SELECT 1 FROM sponsors s
      WHERE s.sponsor_id = OLD.sponsor_id AND s.tombstoned_at IS NOT NULL) OR EXISTS (
      SELECT 1 FROM private_draft_erasures e JOIN screening_cases c ON c.problem_id = e.problem_id
      WHERE c.case_id = OLD.case_id))) AND NOT (
    NEW.statement = '[removed by the site operator]' AND NEW.state IS OLD.state
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'screening_case_appeals'
      AND outcome = 'cleared' AND row_key = OLD.appeal_id)))
  OR (OLD.state <> 'pending' AND (NEW.state IS NOT OLD.state OR NEW.decided_at IS NOT OLD.decided_at
    OR NEW.decided_by IS NOT OLD.decided_by OR NEW.decision_reason IS NOT OLD.decision_reason
    OR NEW.decision_key_hash IS NOT OLD.decision_key_hash OR NEW.decision_digest IS NOT OLD.decision_digest
    OR NEW.audit_event_id IS NOT OLD.audit_event_id))
BEGIN SELECT RAISE(ABORT, 'APPEAL_RECORD_IMMUTABLE'); END;

DROP TRIGGER sponsor_screening_appeal_immutable;
CREATE TRIGGER sponsor_screening_appeal_immutable
BEFORE UPDATE ON sponsor_screening_case_appeals
WHEN NEW.appeal_id IS NOT OLD.appeal_id
  OR NEW.case_id IS NOT OLD.case_id
  OR NEW.sponsor_id IS NOT OLD.sponsor_id
  OR NEW.request_digest IS NOT OLD.request_digest
  OR NEW.key_hash IS NOT OLD.key_hash
  OR NEW.submitted_at IS NOT OLD.submitted_at
  OR (NEW.statement IS NOT OLD.statement AND NOT (
    NEW.statement = '[erased]' AND (
      EXISTS (SELECT 1 FROM sponsors s WHERE s.sponsor_id = OLD.sponsor_id AND s.tombstoned_at IS NOT NULL)
      OR EXISTS (
        SELECT 1 FROM private_draft_erasures e
          JOIN sponsor_screening_cases c ON c.problem_id = e.problem_id
         WHERE c.case_id = OLD.case_id
      )
    )
  ) AND NOT (
    NEW.statement = '[removed by the site operator]' AND NEW.state IS OLD.state
    AND EXISTS (SELECT 1 FROM content_redaction_rows WHERE table_name = 'sponsor_screening_case_appeals'
      AND outcome = 'cleared' AND row_key = OLD.appeal_id)
  ))
  OR (OLD.state <> 'pending' AND (
    NEW.state IS NOT OLD.state
    OR NEW.decided_at IS NOT OLD.decided_at
    OR NEW.decided_by IS NOT OLD.decided_by
    OR NEW.decision_reason IS NOT OLD.decision_reason
    OR NEW.decision_key_hash IS NOT OLD.decision_key_hash
    OR NEW.decision_digest IS NOT OLD.decision_digest
    OR NEW.audit_event_id IS NOT OLD.audit_event_id
  ))
BEGIN SELECT RAISE(ABORT, 'APPEAL_RECORD_IMMUTABLE'); END;

-- The public moderation log names one more action.
CREATE TABLE moderation_log_before_text_removal AS SELECT * FROM moderation_log;
DROP TABLE moderation_log;
CREATE TABLE moderation_log (
  entry_id TEXT PRIMARY KEY CHECK (entry_id GLOB 'ML-*'),
  seq INTEGER NOT NULL UNIQUE CHECK (seq >= 1),
  action TEXT NOT NULL CHECK (action IN ('quarantined', 'released', 'rejected', 'hidden', 'restored',
    'report-dismissed', 'report-upheld', 'sponsor-suspended', 'sponsor-reinstated',
    'published-with-warning', 'text-removed')),
  category TEXT NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('candidate', 'ledger-object', 'problem', 'report', 'sponsor')),
  problem_id TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO moderation_log (entry_id, seq, action, category, subject, problem_id, created_at)
SELECT entry_id, seq, action, category, subject, problem_id, created_at
FROM moderation_log_before_text_removal;
DROP TABLE moderation_log_before_text_removal;
CREATE TRIGGER moderation_log_append_only_update BEFORE UPDATE ON moderation_log BEGIN
  SELECT RAISE(ABORT, 'MODERATION_LOG_APPEND_ONLY');
END;
CREATE TRIGGER moderation_log_append_only_delete BEFORE DELETE ON moderation_log BEGIN
  SELECT RAISE(ABORT, 'MODERATION_LOG_APPEND_ONLY');
END;
