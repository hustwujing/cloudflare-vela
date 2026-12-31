CREATE TABLE users (
  user_id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  iterations INTEGER NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE login_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  renewed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX login_sessions_expiry ON login_sessions(expires_at);
CREATE INDEX login_sessions_user ON login_sessions(user_id);
