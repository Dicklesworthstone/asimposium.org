PRAGMA foreign_keys = ON;

-- Pairing completions are bounded per rolling hour per source IP (10/hour/IP,
-- Fable §14.2 / W6.7 / asimposiumorg-irg). The bucket is a domain-separated
-- keyed HMAC-SHA-256 of the Cloudflare-authenticated client address; raw IP
-- addresses never enter D1 or logs through this path.
CREATE TABLE fellow_claim_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_bucket TEXT NOT NULL
    CHECK (length(client_bucket) = 64 AND client_bucket NOT GLOB '*[^0-9a-f]*'),
  attempted_at INTEGER NOT NULL
);

CREATE INDEX fellow_claim_attempts_bucket_time
  ON fellow_claim_attempts (client_bucket, attempted_at);
