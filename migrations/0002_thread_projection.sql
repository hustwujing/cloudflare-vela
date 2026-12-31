CREATE TABLE thread_projection (
  thread_id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active_turn_id TEXT,
  event_id INTEGER NOT NULL
);
CREATE INDEX threads_by_owner ON thread_projection(owner_id, updated_at DESC, thread_id);

-- A Turn UUID does not encode its Thread. Resolve the route only through its owned projection.
CREATE TABLE turn_locator (
  turn_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES thread_projection(thread_id) ON DELETE CASCADE
);
CREATE INDEX turns_by_thread ON turn_locator(thread_id);
