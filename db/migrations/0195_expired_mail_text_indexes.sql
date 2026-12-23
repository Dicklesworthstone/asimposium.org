-- Two partial indexes for the retention sweep of mail (asimposiumorg-rc1222-epic-ejsx.102).
--
-- The sweep runs every five minutes. It removes a delivered message 30 days after delivery, and it
-- clears the subject, the text and the links of a message that failed or was cancelled 30 days
-- after that. A cleared row stays, with its state, times and reason, so without an index every run
-- would read all of them again.
--
-- Both begin with the state, because the planner otherwise prefers idx_transactional_email_pending
-- and reads every row of that state. The second one leaves out a row once its text is cleared. Its
-- condition repeats the words that the sweep writes and asks for: EXPIRED_EMAIL_TEXT in
-- apps/wire/src/krater/retention.ts.
CREATE INDEX IF NOT EXISTS idx_transactional_email_delivered
  ON transactional_email_outbox (state, delivered_at)
  WHERE state = 'delivered';

CREATE INDEX IF NOT EXISTS idx_transactional_email_undelivered_text
  ON transactional_email_outbox (state, updated_at)
  WHERE state IN ('dead_letter', 'suppressed_unsubscribed')
    AND subject <> '[removed after 30 days]';
