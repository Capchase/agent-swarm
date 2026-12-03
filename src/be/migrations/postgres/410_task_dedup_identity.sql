-- Store the send-task identity before task creation fills in inherited fields.
ALTER TABLE agent_tasks ADD COLUMN dedup_identity TEXT;
