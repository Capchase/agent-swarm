-- task_context_snapshots grows without bound (670,381 rows over five months on
-- one live instance). The opt-in TASK_CONTEXT_SNAPSHOT_RETENTION_DAYS sweep
-- deletes by createdAt; this index gives that DELETE and its backlog COUNT a
-- range seek instead of a table scan. Name follows idx_<table>_createdAt, as on
-- the other age-retention tables.
CREATE INDEX IF NOT EXISTS idx_task_context_snapshots_createdAt
  ON task_context_snapshots(createdAt);
