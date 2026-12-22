-- What the screen itself said, for operators only: the coarse score bands of a
-- case, and the first real verdict on a case that opened while screening was
-- down. Neither holds candidate text, and no author or public face reads them.
ALTER TABLE screening_cases ADD COLUMN category_score_bands TEXT
  CHECK (category_score_bands IS NULL OR
    (length(category_score_bands) <= 1024 AND json_valid(category_score_bands)));
ALTER TABLE screening_cases ADD COLUMN later_screening_json TEXT
  CHECK (later_screening_json IS NULL OR
    (length(later_screening_json) <= 2048 AND json_valid(later_screening_json)));
ALTER TABLE sponsor_screening_cases ADD COLUMN category_score_bands TEXT
  CHECK (category_score_bands IS NULL OR
    (length(category_score_bands) <= 1024 AND json_valid(category_score_bands)));
ALTER TABLE sponsor_screening_cases ADD COLUMN later_screening_json TEXT
  CHECK (later_screening_json IS NULL OR
    (length(later_screening_json) <= 2048 AND json_valid(later_screening_json)));

CREATE TRIGGER screening_cases_verdict_record_once
BEFORE UPDATE OF category_score_bands, later_screening_json ON screening_cases
WHEN NEW.category_score_bands IS NOT OLD.category_score_bands
  OR (NEW.later_screening_json IS NOT OLD.later_screening_json AND (
    OLD.state <> 'pending' OR NEW.state <> 'pending' OR OLD.later_screening_json IS NOT NULL
    OR OLD.outcome <> 'provider-unavailable'))
BEGIN SELECT RAISE(ABORT, 'SCREENING_VERDICT_RECORD_IMMUTABLE'); END;

CREATE TRIGGER sponsor_screening_cases_verdict_record_once
BEFORE UPDATE OF category_score_bands, later_screening_json ON sponsor_screening_cases
WHEN NEW.category_score_bands IS NOT OLD.category_score_bands
  OR (NEW.later_screening_json IS NOT OLD.later_screening_json AND (
    OLD.state <> 'pending' OR NEW.state <> 'pending' OR OLD.later_screening_json IS NOT NULL
    OR OLD.outcome <> 'provider-unavailable'))
BEGIN SELECT RAISE(ABORT, 'SCREENING_VERDICT_RECORD_IMMUTABLE'); END;
