-- 002_self_report_v1.sql — self-reporting v1 schema updates.
-- Adds done_awaiting_pickup to observation states, per-report cycle_minutes
-- and the 'collected' report kind, and collect_nudge watches with due_at.

CREATE TABLE observations_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (
    state IN ('free', 'in_use', 'finishing', 'done_awaiting_pickup', 'broken', 'unknown')
  ),
  estimated_end_at TEXT,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1)
);

INSERT INTO observations_new
  (id, machine_id, state, estimated_end_at, observed_at, source, confidence)
SELECT id, machine_id, state, estimated_end_at, observed_at, source, confidence
FROM observations;

DROP TABLE observations;
ALTER TABLE observations_new RENAME TO observations;

CREATE INDEX idx_observations_machine_observed
  ON observations(machine_id, observed_at DESC);
CREATE INDEX idx_observations_source_observed
  ON observations(machine_id, source, observed_at DESC);
CREATE INDEX idx_observations_observed_at
  ON observations(observed_at);

CREATE TABLE reports_new (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('started', 'wrong', 'broken', 'fixed', 'collected')),
  cycle_minutes INTEGER CHECK (cycle_minutes IS NULL OR (cycle_minutes > 0 AND cycle_minutes <= 240)),
  created_at TEXT NOT NULL
);

INSERT INTO reports_new (id, machine_id, device_id, kind, cycle_minutes, created_at)
SELECT id, machine_id, device_id, kind, NULL, created_at
FROM reports;

DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

CREATE INDEX idx_reports_machine_created ON reports(machine_id, created_at DESC);
CREATE INDEX idx_reports_device_created ON reports(device_id, created_at DESC);

CREATE TABLE watches_new (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,
  machine_type TEXT CHECK (machine_type IN ('washer', 'dryer')),
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('next_free', 'cycle_done', 'collect_nudge')),
  due_at TEXT,
  created_at TEXT NOT NULL,
  fired_at TEXT,
  CHECK (
    (kind = 'next_free' AND room_id IS NOT NULL AND machine_type IS NOT NULL AND machine_id IS NULL)
    OR
    (kind IN ('cycle_done', 'collect_nudge') AND machine_id IS NOT NULL AND room_id IS NULL AND machine_type IS NULL)
  )
);

INSERT INTO watches_new
  (id, device_id, room_id, machine_type, machine_id, kind, due_at, created_at, fired_at)
SELECT id, device_id, room_id, machine_type, machine_id, kind, NULL, created_at, fired_at
FROM watches;

DROP TABLE watches;
ALTER TABLE watches_new RENAME TO watches;

CREATE INDEX idx_watches_unfired ON watches(fired_at) WHERE fired_at IS NULL;
CREATE INDEX idx_watches_device ON watches(device_id);
