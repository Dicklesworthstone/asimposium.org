-- An earlier outage or retryable hold may have opened the same case.
-- Retain the first subsequent boundary observation alongside its original
-- screening metadata. Neither observation contains candidate text.
ALTER TABLE screening_cases ADD COLUMN boundary_review_json TEXT
  CHECK (boundary_review_json IS NULL OR
    (length(boundary_review_json) <= 2048 AND json_valid(boundary_review_json)));
ALTER TABLE sponsor_screening_cases ADD COLUMN boundary_review_json TEXT
  CHECK (boundary_review_json IS NULL OR
    (length(boundary_review_json) <= 2048 AND json_valid(boundary_review_json)));

CREATE TRIGGER screening_cases_boundary_review_once
BEFORE UPDATE OF boundary_review_json ON screening_cases
WHEN NEW.boundary_review_json IS NOT OLD.boundary_review_json AND (
  OLD.state <> 'pending' OR NEW.state <> 'pending' OR OLD.boundary_review_json IS NOT NULL
  OR (OLD.outcome = 'quarantine' AND OLD.coarse_category = 'dual-use-boundary')
)
BEGIN SELECT RAISE(ABORT, 'SCREENING_BOUNDARY_REVIEW_IMMUTABLE'); END;

CREATE TRIGGER sponsor_screening_cases_boundary_review_once
BEFORE UPDATE OF boundary_review_json ON sponsor_screening_cases
WHEN NEW.boundary_review_json IS NOT OLD.boundary_review_json AND (
  OLD.state <> 'pending' OR NEW.state <> 'pending' OR OLD.boundary_review_json IS NOT NULL
  OR (OLD.outcome = 'quarantine' AND OLD.coarse_category = 'dual-use-boundary')
)
BEGIN SELECT RAISE(ABORT, 'SCREENING_BOUNDARY_REVIEW_IMMUTABLE'); END;
