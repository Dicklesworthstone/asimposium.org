-- asimposium:allow-destructive
-- An exhausted dispatch with no recorded classifier result still needs human
-- review. Preserve the absent provider observation, exact bytes, paid budget,
-- original consent and quota. Only audited approval plus fresh owner consent
-- can authorize delivery. No tables or historical rows are replaced.
DROP TRIGGER artifact_publication_review_bound;
CREATE TRIGGER artifact_publication_review_bound BEFORE INSERT ON artifact_publication_reviews
WHEN NOT EXISTS (
  SELECT 1 FROM artifact_publications b JOIN artifact_publication_jobs j USING(publication_id)
  JOIN screening_cases c ON c.case_id=NEW.case_id
  WHERE b.publication_id=NEW.publication_id AND j.state='held'
    AND j.failure_code IN ('screening-held','dependency-unavailable')
    AND j.screen_receipt_json IS NULL AND j.released_at IS NULL
    AND c.fellow_id=b.fellow_id AND c.sponsor_id=b.sponsor_id AND c.problem_id=b.problem_id
    AND c.route='artifact-publications' AND c.input_digest=NEW.input_digest AND c.context_digest=NEW.context_digest
    AND c.contextual_input_json IS NULL AND json_extract(c.candidate_json,'$.kind')='artifact-publication'
    AND json_type(c.candidate_json,'$.statement')='text'
    AND length(CAST(json_extract(c.candidate_json,'$.statement') AS BLOB)) BETWEEN 1 AND 65536
    AND json_type(c.candidate_json,'$.falsifier')='null'
    AND json_extract(NEW.observation_json,'$.publication_id')=b.publication_id
    AND json_extract(NEW.observation_json,'$.artifact_sha256')=b.sha256
    AND json_extract(NEW.observation_json,'$.screening_sha256')=b.screening_sha256
    AND json_extract(NEW.observation_json,'$.evidence_sha256')=b.evidence_sha256
    AND json_extract(NEW.observation_json,'$.context_digest')='sha256:' || NEW.context_digest
    AND (
      (j.last_screen_json IS NEW.observation_json
        AND json_extract(NEW.observation_json,'$.version')='artifact-publication-policy-v1'
        AND c.provider_status=json_extract(NEW.observation_json,'$.provider_status')
        AND c.model_version=json_extract(NEW.observation_json,'$.model_version')
        AND c.policy_version=json_extract(NEW.observation_json,'$.policy_version')
        AND c.configuration_digest=substr(json_extract(NEW.observation_json,'$.configuration_digest'),8)
        AND c.coarse_category=json_extract(NEW.observation_json,'$.coarse_category')
        AND json_extract(NEW.observation_json,'$.provider_status') IN ('ok','error','timeout')
        AND json_extract(NEW.observation_json,'$.decision') IN ('pass','allow-with-warning','quarantine','reject')
        AND (json_extract(NEW.observation_json,'$.provider_status')<>'ok'
          OR json_extract(NEW.observation_json,'$.decision')<>'pass'))
      OR (j.last_screen_json IS NULL AND j.screen_attempts=3 AND j.failure_code='dependency-unavailable'
        AND j.lease_token IS NULL AND j.lease_until IS NULL
        AND j.published_at IS NULL AND j.delivery_cursor IS NULL AND NEW.created_at>=j.updated_at
        AND json_extract(NEW.observation_json,'$.version')='artifact-publication-interruption-v1'
        AND json_extract(NEW.observation_json,'$.screen_attempts')=3
        AND json_extract(NEW.observation_json,'$.result')='not-recorded'
        AND (SELECT COUNT(*) FROM json_each(NEW.observation_json))=8
        AND c.outcome='provider-unavailable' AND c.coarse_category='not-recorded'
        AND c.decision_path='artifact-screening-interrupted' AND c.provider_status='not-recorded'
        AND c.model_version='not-recorded' AND c.policy_version='not-recorded'
        AND c.configuration_digest='not-recorded')
    )
) BEGIN SELECT RAISE(ABORT,'ARTIFACT_PUBLICATION_REVIEW_REFUSED'); END;

-- prior_last_screen_json is a non-null JSON snapshot. JSON null represents an
-- absent original provider result; it must never replace the job's SQL NULL.
DROP TRIGGER artifact_publication_review_authorized;
CREATE TRIGGER artifact_publication_review_authorized BEFORE INSERT ON artifact_publication_review_releases
WHEN NOT EXISTS (
  SELECT 1 FROM artifact_publication_jobs j
  JOIN artifact_publications b USING(publication_id)
  JOIN artifact_uploads u ON u.upload_id = b.upload_id AND u.state = 'verified'
    AND u.fellow_id = b.fellow_id AND u.sponsor_id = b.sponsor_id AND u.problem_id = b.problem_id
    AND u.sha256 = b.sha256 AND u.size_bytes = b.size_bytes AND u.encoding = b.encoding AND u.content_type = b.content_type
  JOIN artifact_upload_write_authority a ON a.credential_id = NEW.credential_id
    AND a.fellow_id = b.fellow_id AND a.sponsor_id = b.sponsor_id
    AND a.problem_id = b.problem_id AND a.session_id = NEW.session_id
  JOIN fellow_tokens t ON t.credential_id = a.credential_id
  JOIN artifact_publication_evidence v ON v.problem_id = b.problem_id AND v.evidence_id = b.evidence_id
    AND v.evidence_event_id = b.evidence_event_id AND v.evidence_sha256 = b.evidence_sha256
    AND v.fellow_id = b.fellow_id AND v.sponsor_id = b.sponsor_id
    AND v.target_event_id = NEW.target_event_id AND v.target_sha256 = NEW.target_sha256
  JOIN events e ON e.id = b.event_id AND e.problem_id = b.problem_id
    AND e.object_id = b.publication_id AND e.object_kind = 'artifact' AND e.object_version = 1
    AND e.type = 'artifact.publication-requested' AND e.payload_sha256 = b.event_sha256
    AND e.actor_fellow_id = b.fellow_id AND e.actor_sponsor_id = b.sponsor_id
  JOIN problems p ON p.id = e.problem_id AND p.status <> 'private-draft' AND e.seq <= p.public_seq
  JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
  WHERE (j.publication_id = NEW.publication_id AND b.fellow_id = NEW.fellow_id AND b.sponsor_id = NEW.sponsor_id
    AND j.state = 'held' AND j.failure_code IN ('screening-held','dependency-unavailable')
    AND NEW.retry_generation = j.retry_generation
    AND j.updated_at = NEW.held_at AND j.attempts = NEW.prior_attempts
    AND j.screen_attempts = NEW.prior_screen_attempts
    AND COALESCE(j.last_screen_json,'null') IS NEW.prior_last_screen_json
    AND j.released_at IS NULL AND j.screen_receipt_json IS NULL AND j.published_at IS NULL
    AND j.delivery_cursor IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL)
    AND EXISTS (SELECT 1 FROM artifact_publication_review_decisions d
      JOIN screening_cases sc ON sc.case_id=d.case_id
      JOIN enrollment_fellows f ON f.fellow_id=sc.fellow_id AND f.sponsor_id=sc.sponsor_id
      JOIN sponsors sp ON sp.sponsor_id=f.sponsor_id AND sp.tombstoned_at IS NULL
      WHERE (d.publication_id=b.publication_id AND d.case_id=NEW.case_id
        AND d.decision_kind=NEW.decision_kind AND d.audit_event_id=NEW.audit_event_id
        AND sc.fellow_id=b.fellow_id AND sc.sponsor_id=b.sponsor_id AND sc.problem_id=b.problem_id
        AND sc.contextual_input_json IS NULL)
        AND (d.observation_json IS NEW.prior_last_screen_json
          OR (NEW.prior_last_screen_json='null' AND j.last_screen_json IS NULL
            AND j.screen_attempts=3 AND j.failure_code='dependency-unavailable'
            AND json_extract(d.observation_json,'$.version')='artifact-publication-interruption-v1'
            AND json_extract(d.observation_json,'$.screen_attempts')=3
            AND json_extract(d.observation_json,'$.result')='not-recorded'))
        AND (json_extract(sc.candidate_json,'$.kind')='artifact-publication'
        AND length(CAST(json_extract(sc.candidate_json,'$.statement') AS BLOB)) BETWEEN 1 AND 65536
        AND NOT EXISTS (SELECT 1 FROM private_draft_erasures er WHERE er.problem_id=b.problem_id))
        AND (json_extract(NEW.release_receipt_json,'$.version')='artifact-publication-operator-review-v1'
        AND json_extract(NEW.release_receipt_json,'$.publication_id')=b.publication_id
        AND json_extract(NEW.release_receipt_json,'$.artifact_sha256')=b.sha256
        AND json_extract(NEW.release_receipt_json,'$.screening_sha256')=b.screening_sha256
        AND json_extract(NEW.release_receipt_json,'$.evidence_sha256')=b.evidence_sha256)
        AND (json_extract(NEW.release_receipt_json,'$.context_digest')='sha256:' || d.context_digest
        AND json_extract(NEW.release_receipt_json,'$.case_id')=NEW.case_id
        AND json_extract(NEW.release_receipt_json,'$.input_digest')='sha256:' || d.input_digest
        AND json_extract(NEW.release_receipt_json,'$.candidate_digest')='sha256:' || d.candidate_digest)
        AND (json_extract(NEW.release_receipt_json,'$.decision_kind')=d.decision_kind
        AND json_extract(NEW.release_receipt_json,'$.audit_event_id')=d.audit_event_id
        AND json_extract(NEW.release_receipt_json,'$.decision_digest')='sha256:' || NEW.decision_digest
        AND json_extract(NEW.release_receipt_json,'$.consent_retry_id')=NEW.retry_id
        AND json_extract(NEW.release_receipt_json,'$.consented_at')=NEW.created_at))
    AND (json_valid(t.granted_scopes_json) AND json_type(t.granted_scopes_json) = 'array'
    AND json_valid(a.granted_resources_json) AND json_type(a.granted_resources_json) = 'object'
    AND EXISTS (SELECT 1 FROM json_each(t.granted_scopes_json) scope WHERE scope.value = 'promote'))
    AND (a.issued_at <= NEW.created_at AND a.expires_at > NEW.created_at
    AND a.opened_at <= strftime('%Y-%m-%dT%H:%M:%fZ',NEW.created_at / 1000.0,'unixepoch')
    AND a.idle_close_at > strftime('%Y-%m-%dT%H:%M:%fZ',NEW.created_at / 1000.0,'unixepoch'))
    AND (json_extract(a.granted_resources_json,'$.fellowGrantExpiresAt') IS NULL
      OR (json_type(a.granted_resources_json,'$.fellowGrantExpiresAt') = 'integer'
        AND json_extract(a.granted_resources_json,'$.fellowGrantExpiresAt') > NEW.created_at))
    AND (json_extract(a.granted_resources_json,'$.eventBudget') IS NULL
      OR (json_type(a.granted_resources_json,'$.eventBudget') = 'integer'
        AND (SELECT COUNT(*) FROM events used WHERE used.writer_credential_id = a.credential_id)
          <= json_extract(a.granted_resources_json,'$.eventBudget')))
    AND (json_extract(a.granted_resources_json,'$.artifactBudgetBytes') IS NULL
      OR (json_type(a.granted_resources_json,'$.artifactBudgetBytes') = 'integer'
        AND (SELECT COALESCE(SUM(size_bytes),0) FROM artifact_uploads used WHERE used.fellow_id = a.fellow_id)
          <= json_extract(a.granted_resources_json,'$.artifactBudgetBytes')))
    AND NOT EXISTS (SELECT 1 FROM content_controls cc WHERE cc.problem_id = e.problem_id
      AND cc.target_ref IN ('problem',e.object_id,e.object_id || '@' || e.object_version,'#' || e.seq)
      AND cc.visibility = 'hidden' AND cc.version = (
        SELECT MAX(latest.version) FROM content_controls latest
        WHERE latest.problem_id = cc.problem_id AND latest.target_ref = cc.target_ref))
) BEGIN SELECT RAISE(ABORT,'ARTIFACT_PUBLICATION_RETRY_REFUSED'); END;

DROP TRIGGER artifact_publication_job_transition;
CREATE TRIGGER artifact_publication_job_transition BEFORE UPDATE ON artifact_publication_jobs
WHEN NEW.publication_id IS NOT OLD.publication_id OR NEW.updated_at < OLD.updated_at
  OR NEW.attempts < OLD.attempts OR NEW.screen_attempts < OLD.screen_attempts
  OR OLD.state = 'published'
  OR (OLD.state <> 'held' AND NEW.retry_generation IS NOT OLD.retry_generation)
  OR (OLD.state = 'release-authorized' AND (NEW.state NOT IN ('release-authorized','published')
    OR NEW.screen_receipt_json IS NOT OLD.screen_receipt_json OR NEW.released_at IS NOT OLD.released_at))
  OR (OLD.state = 'queued' AND NEW.state NOT IN ('queued','held','release-authorized'))
  OR (OLD.state = 'held' AND NOT (
    (NEW.state='queued' AND NEW.retry_generation=OLD.retry_generation+1
      AND NEW.attempts IS OLD.attempts AND NEW.screen_attempts IS OLD.screen_attempts
      AND NEW.last_screen_json IS OLD.last_screen_json AND NEW.failure_code IS NULL
      AND NEW.lease_token IS NULL AND NEW.lease_until IS NULL
      AND NEW.released_at IS NULL AND NEW.screen_receipt_json IS NULL
      AND NEW.published_at IS NULL AND NEW.delivery_cursor IS NULL
      AND EXISTS (SELECT 1 FROM artifact_publication_retries r WHERE r.publication_id=OLD.publication_id
        AND r.retry_generation=NEW.retry_generation AND r.held_at=OLD.updated_at
        AND r.created_at=NEW.updated_at AND r.created_at=NEW.next_attempt_at
        AND r.prior_attempts=OLD.attempts AND r.prior_screen_attempts=OLD.screen_attempts
        AND r.prior_last_screen_json IS OLD.last_screen_json))
    OR (NEW.state='release-authorized' AND NEW.retry_generation IS OLD.retry_generation
      AND NEW.attempts IS OLD.attempts AND NEW.screen_attempts IS OLD.screen_attempts
      AND NEW.last_screen_json IS OLD.last_screen_json AND NEW.failure_code IS NULL
      AND NEW.lease_token IS NULL AND NEW.lease_until IS NULL
      AND NEW.released_at IS NEW.updated_at AND NEW.published_at IS NULL AND NEW.delivery_cursor IS NULL
      AND EXISTS (SELECT 1 FROM artifact_publication_review_releases r
        WHERE r.publication_id=OLD.publication_id AND r.retry_generation=OLD.retry_generation
          AND r.held_at=OLD.updated_at AND r.created_at=NEW.updated_at AND r.created_at=NEW.next_attempt_at
          AND r.prior_attempts=OLD.attempts AND r.prior_screen_attempts=OLD.screen_attempts
          AND r.prior_last_screen_json IS COALESCE(OLD.last_screen_json,'null')
          AND r.release_receipt_json IS NEW.screen_receipt_json))
  ))
BEGIN SELECT RAISE(ABORT,'ARTIFACT_PUBLICATION_STATE_CONFLICT'); END;
