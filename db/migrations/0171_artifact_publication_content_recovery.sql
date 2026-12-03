-- asimposium:allow-destructive
-- Restored private bytes may recover the original unreleased publication.
-- The Worker verifies the original content and screening digests before this
-- admission. The outbox repeats inspection and the full remaining screen
-- before release; this trigger preserves every ownership, budget and source
-- guard from 0107. Policy holds still require the separate reviewed release.
DROP TRIGGER artifact_publication_retry_authorized;
CREATE TRIGGER artifact_publication_retry_authorized BEFORE INSERT ON artifact_publication_retries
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
  WHERE j.publication_id = NEW.publication_id AND b.fellow_id = NEW.fellow_id AND b.sponsor_id = NEW.sponsor_id
    AND j.state = 'held' AND j.failure_code IN ('binding-unavailable','content-unavailable') AND j.screen_attempts < 3
    AND j.retry_generation < 8 AND NEW.retry_generation = j.retry_generation + 1
    AND j.updated_at = NEW.held_at AND j.attempts = NEW.prior_attempts
    AND j.screen_attempts = NEW.prior_screen_attempts AND j.last_screen_json IS NEW.prior_last_screen_json
    AND j.released_at IS NULL AND j.screen_receipt_json IS NULL AND j.published_at IS NULL
    AND j.delivery_cursor IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL
    AND (j.last_screen_json IS NULL OR (json_type(j.last_screen_json) = 'object'
      AND json_extract(j.last_screen_json,'$.provider_status') IN ('ok','error','timeout')
      AND json_extract(j.last_screen_json,'$.decision') IN ('pass','allow-with-warning','quarantine','reject')
      AND (json_extract(j.last_screen_json,'$.provider_status') <> 'ok'
        OR json_extract(j.last_screen_json,'$.decision') = 'pass')))
    AND json_valid(t.granted_scopes_json) AND json_type(t.granted_scopes_json) = 'array'
    AND json_valid(a.granted_resources_json) AND json_type(a.granted_resources_json) = 'object'
    AND EXISTS (SELECT 1 FROM json_each(t.granted_scopes_json) scope WHERE scope.value = 'promote')
    AND a.issued_at <= NEW.created_at AND a.expires_at > NEW.created_at
    AND a.opened_at <= strftime('%Y-%m-%dT%H:%M:%fZ',NEW.created_at / 1000.0,'unixepoch')
    AND a.idle_close_at > strftime('%Y-%m-%dT%H:%M:%fZ',NEW.created_at / 1000.0,'unixepoch')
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
