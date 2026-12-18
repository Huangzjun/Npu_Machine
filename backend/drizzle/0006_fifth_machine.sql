-- SQLite requires a table rebuild to widen a CHECK constraint.
CREATE TABLE snapshots_v6 (
  machine_id INTEGER PRIMARY KEY CHECK (machine_id BETWEEN 1 AND 5),
  received_at INTEGER NOT NULL,
  sample TEXT NOT NULL CHECK (json_valid(sample))
);
INSERT INTO snapshots_v6 SELECT machine_id, received_at, sample FROM snapshots;
DROP TABLE snapshots;
ALTER TABLE snapshots_v6 RENAME TO snapshots;

CREATE TABLE reservations_v6 (
  id TEXT PRIMARY KEY,
  machine_id INTEGER NOT NULL CHECK (machine_id BETWEEN 1 AND 5),
  team TEXT NOT NULL,
  cards TEXT NOT NULL CHECK (json_valid(cards)),
  key_hash TEXT NOT NULL,
  ends_at INTEGER NOT NULL,
  employee_suffix TEXT,
  employee TEXT,
  name TEXT
);
INSERT INTO reservations_v6 SELECT id, machine_id, team, cards, key_hash, ends_at, employee_suffix, employee, name FROM reservations;
DROP TABLE reservations;
ALTER TABLE reservations_v6 RENAME TO reservations;
CREATE INDEX reservations_expiry ON reservations (ends_at);
CREATE INDEX reservations_machine_expiry ON reservations (machine_id, ends_at);

CREATE TABLE events_v6 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  machine_id INTEGER NOT NULL CHECK (machine_id BETWEEN 1 AND 5),
  type TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data))
);
INSERT INTO events_v6 SELECT id, at, machine_id, type, data FROM events;
UPDATE sqlite_sequence
  SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0))
  WHERE name = 'events_v6';
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'events_v6', seq FROM sqlite_sequence
  WHERE name = 'events' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'events_v6');
DROP TABLE events;
ALTER TABLE events_v6 RENAME TO events;
CREATE INDEX events_at ON events (at);

CREATE TABLE samples_v6 (
  at INTEGER NOT NULL,
  machine_id INTEGER NOT NULL CHECK (machine_id BETWEEN 1 AND 5),
  utilization INTEGER,
  hbm INTEGER,
  busy INTEGER,
  PRIMARY KEY (at, machine_id)
);
INSERT INTO samples_v6 SELECT at, machine_id, utilization, hbm, busy FROM samples;
DROP TABLE samples;
ALTER TABLE samples_v6 RENAME TO samples;
