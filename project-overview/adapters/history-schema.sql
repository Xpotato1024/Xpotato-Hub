CREATE TABLE IF NOT EXISTS history_events (
  project_id TEXT NOT NULL CHECK (project_id <> '*' AND length(trim(project_id)) BETWEEN 1 AND 160),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  at INTEGER NOT NULL CHECK (at BETWEEN 0 AND 8640000000000000),
  kind TEXT NOT NULL CHECK (kind IN ('change', 'handoff', 'approval', 'review', 'dependency')),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 1024),
  target_json TEXT,
  PRIMARY KEY (project_id, seq),
  CHECK (kind <> 'approval' OR target_json IS NOT NULL),
  CHECK (target_json IS NULL OR json_valid(target_json))
);

CREATE INDEX IF NOT EXISTS history_events_project_page
  ON history_events (project_id, at DESC, seq DESC);

CREATE TABLE IF NOT EXISTS history_event_tasks (
  project_id TEXT NOT NULL CHECK (project_id <> '*' AND length(trim(project_id)) BETWEEN 1 AND 160),
  task_id TEXT NOT NULL CHECK (length(trim(task_id)) BETWEEN 1 AND 160),
  at INTEGER NOT NULL CHECK (at BETWEEN 0 AND 8640000000000000),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (project_id, seq, task_id),
  FOREIGN KEY (project_id, seq)
    REFERENCES history_events (project_id, seq)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS history_event_tasks_task_page
  ON history_event_tasks (project_id, task_id, at DESC, seq DESC);

CREATE TRIGGER IF NOT EXISTS history_event_tasks_match_event
BEFORE INSERT ON history_event_tasks
WHEN NOT EXISTS (
  SELECT 1 FROM history_events
  WHERE project_id = NEW.project_id AND seq = NEW.seq AND at = NEW.at
)
BEGIN
  SELECT RAISE(ABORT, 'history task association must match its event');
END;

CREATE TRIGGER IF NOT EXISTS history_event_tasks_limit
BEFORE INSERT ON history_event_tasks
WHEN EXISTS (
  SELECT 1 FROM history_event_tasks
  WHERE project_id = NEW.project_id AND seq = NEW.seq
  LIMIT 1 OFFSET 7
)
BEGIN
  SELECT RAISE(ABORT, 'history event has more than eight task associations');
END;

CREATE TRIGGER IF NOT EXISTS history_events_are_immutable_update
BEFORE UPDATE ON history_events
BEGIN
  SELECT RAISE(ABORT, 'history events are immutable');
END;

CREATE TRIGGER IF NOT EXISTS history_events_are_immutable_delete
BEFORE DELETE ON history_events
BEGIN
  SELECT RAISE(ABORT, 'history events are immutable');
END;

CREATE TRIGGER IF NOT EXISTS history_event_tasks_are_immutable_update
BEFORE UPDATE ON history_event_tasks
BEGIN
  SELECT RAISE(ABORT, 'history event associations are immutable');
END;

CREATE TRIGGER IF NOT EXISTS history_event_tasks_are_immutable_delete
BEFORE DELETE ON history_event_tasks
BEGIN
  SELECT RAISE(ABORT, 'history event associations are immutable');
END;
