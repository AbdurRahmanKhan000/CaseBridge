-- CaseBridge update, 2026-12-07: overdue email alerts.
-- Paste into the Supabase SQL editor and press Run. Safe to run more than once.
-- Adds one column that remembers when the overdue alert for a case was emailed, so it is sent once only.
ALTER TABLE cb_cases ADD COLUMN IF NOT EXISTS overdue_alert_at timestamptz;
