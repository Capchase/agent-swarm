-- migrate:no-transaction
-- Range index for the opt-in TASK_CONTEXT_SNAPSHOT_RETENTION_DAYS sweep, which
-- deletes task_context_snapshots rows by "createdAt". Same index as the SQLite
-- file of this ordinal. Built CONCURRENTLY so snapshot writes keep flowing; a
-- failed build leaves an INVALID index, so drop it first and a rerun is safe
-- (see 434).
DROP INDEX CONCURRENTLY IF EXISTS "idx_task_context_snapshots_createdAt";
CREATE INDEX CONCURRENTLY "idx_task_context_snapshots_createdAt"
  ON "task_context_snapshots" ("createdAt");
