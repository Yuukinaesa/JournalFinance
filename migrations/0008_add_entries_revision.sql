-- Migration: Per-user monotonic entries revision for collision-free ETags
ALTER TABLE users ADD COLUMN entries_rev INTEGER NOT NULL DEFAULT 0;
