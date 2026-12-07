-- CaseBridge shared database schema (PostgreSQL / Supabase).
-- Paste this whole file into the Supabase SQL editor and run it once.
-- It is safe to run again: nothing is dropped and existing rows are kept.
--
-- Every table has row level security switched on with no policies, so the
-- tables cannot be read through Supabase's public data API. Only the
-- CaseBridge server functions (which connect with DATABASE_URL) can use them.

CREATE TABLE IF NOT EXISTS cb_staff_users (
  id            text PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  full_name     text NOT NULL,
  role          text NOT NULL CHECK (role IN ('COMMITTEE_MEMBER', 'COMMITTEE_LEAD', 'SYSTEM_ADMIN')),
  department    text NOT NULL DEFAULT '',
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE IF NOT EXISTS cb_login_otps (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES cb_staff_users (id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  is_used    boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cb_login_otps_user_idx ON cb_login_otps (user_id, is_used);

CREATE TABLE IF NOT EXISTS cb_categories (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  sla_days    integer NOT NULL CHECK (sla_days > 0),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cb_settings (
  id         integer PRIMARY KEY CHECK (id = 1),
  data       jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cb_cases (
  id               text PRIMARY KEY,
  case_ref         text NOT NULL UNIQUE,
  code_hash        text NOT NULL UNIQUE,
  category_id      text NOT NULL,
  category_name    text NOT NULL,
  priority         text NOT NULL CHECK (priority IN ('Low', 'Medium', 'High', 'Critical')),
  status           text NOT NULL CHECK (status IN ('Received', 'Assigned', 'In Review', 'Action Required', 'Resolved', 'Closed')),
  subject          text NOT NULL,
  narrative        text NOT NULL,
  location         text,
  incident_date    text,
  assigned_to_id   text REFERENCES cb_staff_users (id),
  assigned_to_name text,
  deadline_at      timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  escalated_at     timestamptz,
  overdue_alert_at timestamptz
);
-- Added 2026-12-07 (overdue email alert, sent once per case). Harmless when the column already exists.
ALTER TABLE cb_cases ADD COLUMN IF NOT EXISTS overdue_alert_at timestamptz;
CREATE INDEX IF NOT EXISTS cb_cases_assigned_idx ON cb_cases (assigned_to_id);
CREATE INDEX IF NOT EXISTS cb_cases_created_idx ON cb_cases (created_at DESC);

CREATE TABLE IF NOT EXISTS cb_messages (
  id               text PRIMARY KEY,
  case_id          text NOT NULL REFERENCES cb_cases (id) ON DELETE CASCADE,
  sender_type      text NOT NULL CHECK (sender_type IN ('STUDENT', 'COMMITTEE')),
  sender_user_id   text,
  sender_name      text,
  message_body     text NOT NULL,
  is_internal_note boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  seq              bigserial
);
CREATE INDEX IF NOT EXISTS cb_messages_case_idx ON cb_messages (case_id, created_at);

CREATE TABLE IF NOT EXISTS cb_attachments (
  id              text PRIMARY KEY,
  case_id         text NOT NULL REFERENCES cb_cases (id) ON DELETE CASCADE,
  file_name       text NOT NULL,
  file_size_bytes integer NOT NULL,
  mime_type       text NOT NULL,
  received_bytes  integer NOT NULL DEFAULT 0,
  is_complete     boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cb_attachments_case_idx ON cb_attachments (case_id);

-- File content is kept in the database in pieces, never at a public web address.
CREATE TABLE IF NOT EXISTS cb_attachment_chunks (
  attachment_id text NOT NULL REFERENCES cb_attachments (id) ON DELETE CASCADE,
  seq           integer NOT NULL,
  data          bytea NOT NULL,
  PRIMARY KEY (attachment_id, seq)
);

CREATE TABLE IF NOT EXISTS cb_audit_logs (
  id          text PRIMARY KEY,
  case_id     text,
  case_ref    text,
  action_type text NOT NULL,
  actor_role  text NOT NULL,
  actor_name  text NOT NULL,
  details     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  seq         bigserial
);
CREATE INDEX IF NOT EXISTS cb_audit_logs_created_idx ON cb_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS cb_audit_logs_case_idx ON cb_audit_logs (case_id);

-- Abuse protection counters. The key is a keyed hash, never a raw address.
CREATE TABLE IF NOT EXISTS cb_rate_limits (
  key           text PRIMARY KEY,
  attempts      integer NOT NULL DEFAULT 0,
  window_start  timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz
);

ALTER TABLE cb_staff_users       ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_login_otps        ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_categories        ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_settings          ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_cases             ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_messages          ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_attachments       ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_attachment_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_audit_logs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE cb_rate_limits       ENABLE ROW LEVEL SECURITY;

-- Starting data: the 8 categories and the default settings.
INSERT INTO cb_categories (id, name, description, sla_days, is_active, sort_order) VALUES
  ('cat-1', 'Harassment', 'Unwanted verbal, physical, sexual, or visual conduct violating dignity.', 3, true, 1),
  ('cat-2', 'Bullying', 'Persistent intimidation, humiliation, or psychological distress by peers or faculty.', 5, true, 2),
  ('cat-3', 'Corruption', 'Misuse of authority, bribery, financial fraud, or grade altering for favors.', 5, true, 3),
  ('cat-4', 'Discrimination', 'Unfavorable treatment based on race, gender, disability, religion, or origin.', 5, true, 4),
  ('cat-5', 'Unfair Treatment', 'Arbitrary grading, procedural bias, or violation of student handbook policies.', 7, true, 5),
  ('cat-6', 'Academic Issue', 'Plagiarism disputes, exam misconduct allegations, or advisor neglect.', 7, true, 6),
  ('cat-7', 'Administrative Issue', 'Fee mismanagement, enrollment obstacles, or delayed transcript services.', 10, true, 7),
  ('cat-8', 'Other', 'Other institutional grievances not captured in predefined categories.', 7, true, 8)
ON CONFLICT (id) DO NOTHING;

INSERT INTO cb_settings (id, data) VALUES (1, '{
  "institutionName": "Metropolitan University Integrity & Case Office",
  "supportEmail": "integrity-helpdesk@university.edu",
  "emergencyPhone": "555-0199",
  "dataRetentionDays": 180,
  "slaDaysLow": 14,
  "slaDaysMedium": 7,
  "slaDaysHigh": 3,
  "slaDaysCriticalHours": 24,
  "allowFileUploads": true,
  "maxUploadSizeBytes": 5242880
}'::jsonb)
ON CONFLICT (id) DO NOTHING;
