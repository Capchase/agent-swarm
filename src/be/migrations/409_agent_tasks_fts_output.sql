-- No-op on SQLite. This ordinal adds a Postgres full-text index on
-- agent_tasks.output (src/be/migrations/postgres/409_agent_tasks_fts_output.sql,
-- SAV-7321), for db-query searches of task output.
SELECT 1;
