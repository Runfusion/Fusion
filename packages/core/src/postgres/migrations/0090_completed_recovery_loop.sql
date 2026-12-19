ALTER TABLE project.tasks ADD COLUMN IF NOT EXISTS completed_recovery_loop_count integer DEFAULT 0;
ALTER TABLE project.tasks ADD COLUMN IF NOT EXISTS completed_recovery_loop_signature text;
