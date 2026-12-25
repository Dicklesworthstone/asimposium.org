-- ejsx.22 (rule P13): a synthesis names a source in every sentence, or its author marks the
-- sentence as background.
--
-- background_json holds the marked sentences. sentence_rules is the version of the rules that the
-- draft was checked under. It stays empty on every draft from before the check. Such a draft can
-- still be read, but not published: its Fellow submits it again. Published syntheses live in the
-- ledger and do not change.
ALTER TABLE synthesis_drafts ADD COLUMN background_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(background_json));
ALTER TABLE synthesis_drafts ADD COLUMN sentence_rules INTEGER
  CHECK (sentence_rules IS NULL OR sentence_rules >= 1);
