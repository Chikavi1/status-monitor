-- Fresh installations only. Existing installations must back up and import separately.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS monitor_runtime (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lease_owner TEXT,
  committed_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0 CHECK (lease_until >= 0),
  last_slot INTEGER NOT NULL DEFAULT -1,
  last_pruned_hour INTEGER NOT NULL DEFAULT -1,
  last_completed INTEGER
);
INSERT OR IGNORE INTO monitor_runtime (id) VALUES (1);

CREATE TABLE IF NOT EXISTS monitor_state (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('UNKNOWN','UP','DEGRADED','DOWN','RECOVERING')),
  state_since INTEGER NOT NULL,
  last_checked INTEGER NOT NULL,
  last_scheduled_slot INTEGER NOT NULL DEFAULT -1,
  last_success INTEGER,
  observed TEXT NOT NULL CHECK (observed IN ('healthy','slow','failure','unknown')),
  http_status INTEGER,
  latency INTEGER,
  error TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  recoveries INTEGER NOT NULL DEFAULT 0,
  degraded_checks INTEGER NOT NULL DEFAULT 0,
  first_failure INTEGER,
  incident_id TEXT,
  sample_hour INTEGER NOT NULL,
  bucket_slot INTEGER NOT NULL,
  bucket_checks INTEGER NOT NULL DEFAULT 0,
  bucket_operational INTEGER NOT NULL DEFAULT 0,
  bucket_unknown INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  monitor_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  peak_state TEXT NOT NULL CHECK (peak_state IN ('DEGRADED','DOWN')),
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS incidents_monitor_time ON incidents(monitor_id, started_at);

CREATE TABLE IF NOT EXISTS transitions (
  id TEXT PRIMARY KEY,
  monitor_id TEXT NOT NULL,
  incident_id TEXT REFERENCES incidents(id),
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS transitions_time ON transitions(occurred_at);
CREATE INDEX IF NOT EXISTS transitions_monitor_time ON transitions(monitor_id, occurred_at);

CREATE TABLE IF NOT EXISTS notification_outbox (
  event_id TEXT PRIMARY KEY REFERENCES transitions(id),
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER,
  dead INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0,1)),
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_due ON notification_outbox(finished_at, dead, next_attempt);

CREATE TABLE IF NOT EXISTS history_buckets (
  monitor_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  checks INTEGER NOT NULL,
  operational INTEGER NOT NULL,
  unknown INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (monitor_id, slot)
);
