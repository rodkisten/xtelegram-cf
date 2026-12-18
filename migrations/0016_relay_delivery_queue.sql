CREATE TABLE IF NOT EXISTS relay_delivery_jobs (
  id TEXT PRIMARY KEY,
  identity TEXT NOT NULL UNIQUE,
  source_url TEXT NOT NULL,
  destination TEXT NOT NULL,
  action TEXT NOT NULL
    CHECK (action IN ('like', 'retweet', 'bookmark', 'manual')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued',
      'processing',
      'retry',
      'uncertain',
      'sent',
      'failed',
      'cancelled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_token TEXT,
  lease_until INTEGER,
  last_error TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  sent_at INTEGER
);

CREATE INDEX IF NOT EXISTS relay_jobs_schedule_idx
  ON relay_delivery_jobs (status, next_at, created_at);

CREATE INDEX IF NOT EXISTS relay_jobs_destination_idx
  ON relay_delivery_jobs (destination, status, created_at);

CREATE INDEX IF NOT EXISTS relay_jobs_lease_idx
  ON relay_delivery_jobs (status, lease_until);

CREATE TABLE IF NOT EXISTS relay_delivery_outbox (
  job_id TEXT PRIMARY KEY
    REFERENCES relay_delivery_jobs(id) ON DELETE CASCADE,
  available_at INTEGER NOT NULL DEFAULT (unixepoch()),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS relay_outbox_schedule_idx
  ON relay_delivery_outbox (available_at, created_at);
