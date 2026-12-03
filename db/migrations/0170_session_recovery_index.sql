-- Recover a Fellow's prior sessions without scanning other Fellows' work.
-- Opening coordinates remain stable when a session heartbeats or closes.
CREATE INDEX sessions_fellow_recovery_idx
  ON sessions (fellow_id, opened_at DESC, session_id DESC);
