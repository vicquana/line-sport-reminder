CREATE TABLE safety_members (
  user_id TEXT PRIMARY KEY,
  display_name TEXT,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  changed_at INTEGER NOT NULL
);

CREATE TABLE safety_checkins (
  local_date TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES safety_members(user_id),
  retry_key TEXT NOT NULL,
  sent_at INTEGER,
  confirmed_at INTEGER,
  PRIMARY KEY (local_date, user_id)
);
