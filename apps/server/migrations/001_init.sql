-- 001_init.sql — initial Spin schema.
-- Timestamps are ISO-8601 UTC strings so SQLite text sorting matches time order.

CREATE TABLE buildings (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  floor TEXT NOT NULL
);

CREATE INDEX idx_rooms_building ON rooms(building_id);

CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('washer', 'dryer')),
  label TEXT NOT NULL,
  cycle_minutes INTEGER NOT NULL CHECK (cycle_minutes > 0),
  external_id TEXT,
  position_x INTEGER NOT NULL DEFAULT 0,
  position_y INTEGER NOT NULL DEFAULT 0,
  UNIQUE (room_id, label)
);

CREATE INDEX idx_machines_room ON machines(room_id);
CREATE INDEX idx_machines_external ON machines(external_id);

-- Append-only observation history, pruned to the last 7 days by the poller.
CREATE TABLE observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('free', 'in_use', 'finishing', 'broken', 'unknown')),
  estimated_end_at TEXT,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1)
);

CREATE INDEX idx_observations_machine_observed
  ON observations(machine_id, observed_at DESC);
CREATE INDEX idx_observations_source_observed
  ON observations(machine_id, source, observed_at DESC);
CREATE INDEX idx_observations_observed_at
  ON observations(observed_at);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('started', 'wrong', 'broken', 'fixed')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_reports_machine_created ON reports(machine_id, created_at DESC);
CREATE INDEX idx_reports_device_created ON reports(device_id, created_at DESC);

CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  keys TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_push_subscriptions_device ON push_subscriptions(device_id);

-- A next_free watch targets a room + machine type.
-- A cycle_done watch targets one machine.
CREATE TABLE watches (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,
  machine_type TEXT CHECK (machine_type IN ('washer', 'dryer')),
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('next_free', 'cycle_done')),
  created_at TEXT NOT NULL,
  fired_at TEXT,
  CHECK (
    (kind = 'next_free' AND room_id IS NOT NULL AND machine_type IS NOT NULL AND machine_id IS NULL)
    OR
    (kind = 'cycle_done' AND machine_id IS NOT NULL AND room_id IS NULL AND machine_type IS NULL)
  )
);

CREATE INDEX idx_watches_unfired ON watches(fired_at) WHERE fired_at IS NULL;
CREATE INDEX idx_watches_device ON watches(device_id);
