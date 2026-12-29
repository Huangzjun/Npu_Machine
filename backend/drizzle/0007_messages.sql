CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  name TEXT NOT NULL,
  team TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  key_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_at ON messages (at);
CREATE INDEX IF NOT EXISTS messages_key_at ON messages (key_hash, at);
