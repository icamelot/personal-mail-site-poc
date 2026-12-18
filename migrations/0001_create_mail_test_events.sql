CREATE TABLE IF NOT EXISTS mail_test_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT UNIQUE,
  subject TEXT NOT NULL,
  marker TEXT NOT NULL,
  created_at TEXT NOT NULL
);
