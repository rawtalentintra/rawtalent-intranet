-- Postgres schema for the RawTalent Knowledge Base, migrated from Turso/SQLite.
-- Run once against a fresh Supabase project (Phase 1 of the Turso -> Supabase
-- migration). Existing data is imported separately in Phase 2; blob columns
-- (photo/file/audio data) are intentionally NOT included here — those move to
-- Supabase Storage in Phase 4, replaced by a `*_storage_path` reference.
--
-- Translated from db/database.js's SQLite schema:
--   INTEGER PRIMARY KEY AUTOINCREMENT -> SERIAL PRIMARY KEY
--   TEXT PRIMARY KEY (app-generated UUIDs) -> unchanged
--   datetime('now') defaults          -> now()
--   INTEGER 0/1 booleans              -> BOOLEAN
--   JSON-in-TEXT columns              -> JSONB
--   FTS5 virtual tables + triggers    -> generated tsvector columns + GIN indexes
--
-- No new foreign-key constraints are added here on purpose — this migration
-- preserves current (lack of) referential integrity to minimize risk; FKs can
-- be layered in later once the CRM data model work begins.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email CITEXT UNIQUE NOT NULL,
  password_hash TEXT,
  name TEXT,
  role TEXT DEFAULT 'user',
  google_id TEXT,
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now(),
  last_login TIMESTAMPTZ
);
-- Per-user grant, not a role — Build Training needs to be handed to one
-- specific person (e.g. Sophia) without opening it to every admin.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_build_training BOOLEAN DEFAULT false;
-- Same pattern, for the Educator Outreach list builder (Decision Area 1,
-- 2026-08-22) — named ops staff (Adzi/Laurie/Vicky) build outreach lists
-- without being promoted off qa_view. admin/super_admin always have access
-- regardless of this flag (see requireOutreachListBuilder).
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_create_outreach_lists BOOLEAN DEFAULT false;
-- Same pattern again — posting the real staff-wide Announcement generated
-- by an article's "Announce Changes" flow (POST /api/admin/articles/:id/
-- announce-changes) used to require full admin, which blocked Lorie/Adzi
-- (both qa_view, already trusted to edit articles via articleAccess) with
-- a 403. Joy, 2026-09-15: "Allow Lorie and Adzi to announce changes in
-- articles." Deliberately narrower than admin's general POST
-- /api/notifications/announcements (the plain "Send Announcement"
-- composer) — this flag only unlocks the article-change route, not
-- broadcasting an arbitrary company-wide announcement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_announce_article_changes BOOLEAN DEFAULT false;
-- Ties a workforce_partner login to their existing free-text
-- leads.assigned_workforce_partner label (a bare first name, e.g. 'Gwen'
-- — territory suffixes dropped 2026-09-21, Liam/Justine/Gwen can now work
-- in any territory) so My Centres/My Dashboard can default to that
-- person's own portfolio. Not a
-- foreign key — assigned_workforce_partner has always been a plain label,
-- not a users.id reference, and changing that now would touch every
-- existing leads row; matching on the label string is the smaller change.
ALTER TABLE users ADD COLUMN IF NOT EXISTS wfp_label TEXT;

-- Per-user task-department restriction (Joy, 2026-08-30) — same "one
-- specific person, not a role tier" pattern as can_build_training above,
-- just a restriction instead of a grant. NULL = no restriction (falls
-- through to routes/tasks.js's role-based department-visibility rule).
-- Set = this person sees/can act on ONLY this one department's tasks,
-- full stop — overrides even an admin/super_admin/qa_view role that
-- would otherwise see everything (Prince is 'admin' but restricted to
-- 'app_dev' only; see routes/tasks.js's canAccessDepartment()).
ALTER TABLE users ADD COLUMN IF NOT EXISTS restricted_task_department_id TEXT;
UPDATE users SET restricted_task_department_id = 'app_dev'
  WHERE LOWER(email) = 'prince@rawtalent.com.au' AND restricted_task_department_id IS NULL;

-- Same idea, one level up (Joy, 2026-09-11): Nancy (accounts@rawtalent.com.au,
-- role='user' — no admin access at all) should see NOTHING in the main app
-- shell (views/index.html) except the Tasks tab — not Home, Search Articles,
-- Ask AI, any of it. restricted_app_section names the ONE sidebar mode she's
-- allowed into; index.html hides every other tab and forces setMode() back
-- to this one no matter what's requested (mirrors admin.html's
-- RESTRICTED_ROLE_SECTIONS/showSection guard, just for the general app shell
-- instead of the admin panel, and per-user instead of per-role since this is
-- one specific person's grant, not a whole tier). Combined with the existing
-- restricted_task_department_id = 'payroll' below, "Tasks, Payroll
-- department only" is fully covered by two already-existing mechanisms.
ALTER TABLE users ADD COLUMN IF NOT EXISTS restricted_app_section TEXT;
UPDATE users SET restricted_app_section = 'tasks'
  WHERE LOWER(email) = 'accounts@rawtalent.com.au' AND restricted_app_section IS NULL;
UPDATE users SET restricted_task_department_id = 'payroll'
  WHERE LOWER(email) = 'accounts@rawtalent.com.au' AND restricted_task_department_id IS NULL;

-- Same per-person grant pattern again, for the Workforce Partner PWA
-- (Aug 26 meeting) — Liam needs access despite being admin/super_admin,
-- not every workforce_partner-role login automatically (Joy: "whoever I
-- give it to"), so this is a grant independent of role, same as
-- can_build_training above. admin/super_admin always pass regardless
-- (see requirePwaAccess in middleware/authMiddleware.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_use_wfp_pwa BOOLEAN DEFAULT false;

-- DEPRECATED 2026-09-04, no longer read anywhere. Was meant to let one
-- workforce_partner login (Liam) see every territory's data on /wfp
-- despite having their own wfp_label. Joy corrected this directly the
-- next day, having actually seen it live on Liam's phone: "for their own
-- territories, they should only see automatically filtered for their OWN
-- territories only. For Liam, Justine, and Gwen" — no per-account
-- override, ever. The real rule now: NO wfp_label at all (Joy, or any
-- other admin not personally tied to a territory) = full cross-territory
-- access; HAS a wfp_label = locked to just that (+ additional_wfp_
-- territories below, still only their own). See
-- views/wfp.html's wfpFilterOptionsForCurrentUser() and routes/leads.js|
-- centres.js|routePlanner.js's canUsePartnerLabel(). Column left in place
-- (unread, harmless) rather than dropped — no UI sets it any more.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_all_wfp_territories BOOLEAN DEFAULT false;

-- Gwen's account used to genuinely cover two real territories — SA and QLD
-- (Liam, 2026-09-03: "she can see two, which is SA and QLD") via two
-- distinct wfp_label values ('Gwen Stocks (SA)' / 'Gwen Stocks (QLD)').
-- Retired 2026-09-21: Liam/Justine/Gwen can now work in any territory, so
-- every wfp_label is a single bare-name identity (e.g. 'Gwen') with
-- nothing left to hold a second label to. Column left in place (unread,
-- harmless, always '[]' going forward) rather than dropped.
ALTER TABLE users ADD COLUMN IF NOT EXISTS additional_wfp_territories JSONB DEFAULT '[]'::jsonb;

-- Self-service, not an admin grant — "that's always going to be the
-- starting point 90% of the time" (Joy, 2026-09-04). A Workforce Partner
-- sets their own home address once (from /wfp's Plan a Route screen,
-- "Save as Home Address"); routes/routePlanner.js's home-address
-- endpoint lets any authenticated user set only their OWN row (no
-- separate permission needed beyond already being logged in). Lat/lng
-- cached alongside the text so opening Plan a Route doesn't need to
-- re-geocode the same address every single time — see
-- views/wfp.html's openPlanRoute().
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_address TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_lat DOUBLE PRECISION;
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_lng DOUBLE PRECISION;

-- A Workforce Partner's Monday-planned Tue/Wed/Thu route, so /wfp's Today
-- screen can show "Your Route Today" instead of just a live-attention feed.
-- One row per (partner, day) — rebuilding a day's route overwrites it
-- rather than versioning, since only the current plan for a given day is
-- ever useful. stops/itinerary are the exact objects
-- routes/routePlanner.js's computeOptimizedItinerary() already returns
-- (order, lat/lng, timeline blocks) — cached here so Today doesn't need to
-- re-hit Mapbox just to redisplay a plan someone already built.
CREATE TABLE IF NOT EXISTS wfp_planned_routes (
  id TEXT PRIMARY KEY,
  wfp_label TEXT NOT NULL,
  route_date DATE NOT NULL,
  start_address TEXT,
  departure_time TIMESTAMPTZ,
  stops JSONB NOT NULL,
  itinerary JSONB,
  created_by_email CITEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(wfp_label, route_date)
);

CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT,
  content TEXT,
  category TEXT,
  tags JSONB DEFAULT '[]'::jsonb,
  related_ids JSONB DEFAULT '[]'::jsonb,
  author_email TEXT,
  published BOOLEAN DEFAULT true,
  drive_file_id TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(summary, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'C') ||
    setweight(to_tsvector('english', coalesce(category, '')), 'D')
  ) STORED
);
CREATE INDEX IF NOT EXISTS idx_articles_search ON articles USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS glossary (
  id SERIAL PRIMARY KEY,
  term TEXT UNIQUE NOT NULL,
  definition TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feedback (
  id SERIAL PRIMARY KEY,
  article_id TEXT NOT NULL,
  article_title TEXT NOT NULL,
  suggested_changes TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  admin_comments TEXT DEFAULT '',
  submitted_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS article_logs (
  id SERIAL PRIMARY KEY,
  article_id TEXT NOT NULL,
  article_title TEXT NOT NULL,
  action TEXT NOT NULL,
  changes_summary TEXT DEFAULT '',
  changed_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- `data` (base64 blob) is replaced by `storage_path` — populated in Phase 4
-- when existing file attachments are uploaded to the `article-files` bucket.
CREATE TABLE IF NOT EXISTS article_files (
  id SERIAL PRIMARY KEY,
  article_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  display_mode TEXT DEFAULT 'download',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS knowledge_sources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  origin TEXT,
  content TEXT NOT NULL,
  added_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'B')
  ) STORED
);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_search ON knowledge_sources USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS ai_query_log (
  id SERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT,
  sources_used JSONB DEFAULT '[]'::jsonb,
  asked_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS system_logs (
  id SERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_label TEXT NOT NULL,
  action TEXT NOT NULL,
  changes_summary TEXT DEFAULT '',
  changed_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Slack and Fathom conversations are never used as AI sources directly. Every
-- scanned conversation lands here — including ones Claude auto-rejected — so a
-- super_admin has full visibility into what was looked at. Only a 'pending' row
-- that a super_admin explicitly approves becomes a real, visible FAQ.
-- suggested_question/suggested_answer are null when Claude auto-rejects.
CREATE TABLE IF NOT EXISTS faq_candidates (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_channel TEXT,
  source_ref TEXT,
  source_date TEXT,
  raw_excerpt TEXT,
  suggested_question TEXT,
  suggested_answer TEXT,
  classification_reason TEXT,
  status TEXT DEFAULT 'pending',
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS faqs (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  source TEXT,
  source_date TEXT,
  approved_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(question, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(answer, '')), 'B')
  ) STORED
);
CREATE INDEX IF NOT EXISTS idx_faqs_search ON faqs USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS slack_scan_state (
  channel_id TEXT PRIMARY KEY,
  channel_name TEXT,
  last_ts TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Singleton row (id = 1), upserted via ON CONFLICT — not a SERIAL, the app
-- always addresses it by a fixed id.
CREATE TABLE IF NOT EXISTS fathom_scan_state (
  id INTEGER PRIMARY KEY,
  last_synced_at TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- One row per AI-graded call, feeding the future Call Quality Reporting dashboard.
-- category_scores is a JSON array of {category, weight, score, notes}.
CREATE TABLE IF NOT EXISTS call_evaluations (
  id TEXT PRIMARY KEY,
  recording_id TEXT NOT NULL,
  rep_name TEXT,
  call_type TEXT,
  rubric_type TEXT NOT NULL,
  call_date TEXT,
  duration_seconds INTEGER,
  category_scores JSONB NOT NULL,
  overall_score REAL NOT NULL,
  outcome TEXT NOT NULL,
  summary TEXT,
  evaluated_by TEXT,
  source TEXT DEFAULT 'ai',
  reviewer_feedback TEXT,
  reviewer_feedback_category TEXT,
  reviewer_feedback_categories JSONB,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ
);
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS reviewer_feedback_categories JSONB;

-- "OMs Only" (2026-09-07, Joy) — lets Joy/Sophia restrict a single
-- evaluation to just the two of them (e.g. a sensitive escalation not meant
-- for wider QA visibility), without deleting it. Named for what it does in
-- the UI, not "hide" — see routes/calls.js's OMS_EMAILS/isOms and the
-- exclusion added to GET /evaluations, GET /evaluations/:id, and
-- fetchFilteredEvaluations (report/Ask AI) so a restricted call is
-- invisible end-to-end to everyone else, not just absent from the list.
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS oms_only BOOLEAN DEFAULT false;
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS oms_only_by CITEXT;
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS oms_only_at TIMESTAMPTZ;

-- Every piece of feedback ever given on an evaluation via "Give Feedback &
-- Re-grade" — an append-only conversation thread. Re-grading updates the
-- evaluation's scores/notes in place (never inserts a new call_evaluations
-- row), but every round of feedback is preserved here so a reviewer can see
-- the full back-and-forth, no matter how many times a call was re-graded.
-- category_keys holds every category a single round of feedback targeted
-- (a reviewer can tag more than one at once); empty/null means general.
CREATE TABLE IF NOT EXISTS call_evaluation_feedback (
  id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL,
  category_key TEXT,
  category_keys JSONB,
  feedback_text TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE call_evaluation_feedback ADD COLUMN IF NOT EXISTS category_keys JSONB;
CREATE INDEX IF NOT EXISTS idx_call_evaluation_feedback_eval_id ON call_evaluation_feedback(evaluation_id);
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS reviewer_feedback_category TEXT;

-- Blind multi-grader calibration exercise (Joy, 2026-09-02) — distinct from
-- the older per-evaluation "Calibration Only"/"Calibration Done" outcome
-- override above (that one just excludes a single already-existing eval
-- from a rep's real quality stats; this is a whole separate workflow: one
-- call gets nominated as "the call to calibrate this week", and a fixed
-- panel of QA staff (Sophia/Joy/Lorie/Adzi/Vicky — see users.
-- can_calibrate_calls below) each independently grade that SAME call,
-- blind to each other's scores until Joy reveals them for the calibration
-- meeting. A calibration submission is still just a normal call_evaluations
-- row (reuses gradeCall/gradeManual/computeResult as-is) — calibration_id
-- links it back here, and its outcome is always forced to the existing
-- 'calibration_only' value so it's automatically excluded from the Call
-- Quality Dashboard/report exactly like that older mechanism already is,
-- with zero new exclusion logic needed.
CREATE TABLE IF NOT EXISTS call_calibrations (
  id TEXT PRIMARY KEY,
  recording_id TEXT NOT NULL,
  added_by CITEXT,
  added_at TIMESTAMPTZ DEFAULT now(),
  revealed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_call_calibrations_recording ON call_calibrations(recording_id);

-- Links a call_evaluations row to the calibration exercise it belongs to.
-- One panelist has at most one evaluation per calibration_id (re-grading
-- updates that same row in place — see routes/calls.js's calibration
-- endpoints) so "everyone's score" is unambiguous once revealed.
ALTER TABLE call_evaluations ADD COLUMN IF NOT EXISTS calibration_id TEXT;
CREATE INDEX IF NOT EXISTS idx_call_evaluations_calibration ON call_evaluations(calibration_id);

-- Per-person grant (Sophia/Lorie/Adzi/Vicky) for the calibration panel,
-- same boolean-column pattern as can_build_training — super_admin (Joy)
-- always has access regardless, checked in code, not stored here.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_calibrate_calls BOOLEAN DEFAULT false;

-- Standing calibration notes from a reviewer, persisted so every future AI
-- grading call applies the same corrections — not just the one call the
-- feedback was given on. rubric_type/category_key are nullable: a note tied
-- to a specific category (e.g. "opening" on the educator rubric) is only
-- injected into that category's grading instructions; a note with a
-- rubric_type but no category applies to every category of that rubric;
-- a note with neither is a fully general standing rule (the original
-- behaviour, kept for backwards compatibility with existing notes).
CREATE TABLE IF NOT EXISTS call_grading_calibration (
  id TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  rubric_type TEXT,
  category_key TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE call_grading_calibration ADD COLUMN IF NOT EXISTS rubric_type TEXT;
ALTER TABLE call_grading_calibration ADD COLUMN IF NOT EXISTS category_key TEXT;

-- Per-category overrides on top of the built-in rubric: "description" is the
-- short bullet-point summary shown in the reference table (a JSON array of
-- strings), kept in sync automatically by AI whenever "instructions" (longer,
-- admin-authored grading guidance fed straight into the AI's system prompt)
-- changes.
CREATE TABLE IF NOT EXISTS call_rubric_customizations (
  id TEXT PRIMARY KEY,
  rubric_type TEXT NOT NULL,
  category_key TEXT NOT NULL,
  description JSONB,
  instructions TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(rubric_type, category_key)
);

-- Local cache of Dubber recording metadata, fetched eagerly at sync time
-- along with the transcript — so browsing never has to hit Dubber's
-- rate-limited API, and a call is ready to evaluate the moment it's synced.
-- has_audio is a fast flag for list display; the audio itself lives in
-- call_recording_audio (kept separate so listing/filtering never has to
-- touch large blobs), mirroring how article attachments are stored.
-- start_time/start_time_iso stay TEXT (not timestamptz) since they're
-- passed through verbatim from Dubber's API and aren't guaranteed to be a
-- format Postgres can parse without risk of import failures.
CREATE TABLE IF NOT EXISTS call_recordings (
  id TEXT PRIMARY KEY,
  to_number TEXT,
  from_number TEXT,
  to_label TEXT,
  from_label TEXT,
  rep_name TEXT,
  call_type TEXT,
  duration_seconds INTEGER,
  start_time TEXT,
  start_time_iso TEXT,
  status TEXT,
  sentiment_score REAL,
  transcript TEXT,
  has_audio BOOLEAN DEFAULT false,
  content_synced BOOLEAN DEFAULT false,
  meta_tags JSONB,
  synced_at TIMESTAMPTZ DEFAULT now(),
  detected_rubric_type TEXT,
  detected_rubric_reasoning TEXT
);
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS detected_rubric_type TEXT;
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS detected_rubric_reasoning TEXT;
-- Dubber's AI-info endpoint (the same one that supplies the transcript) also
-- returns a genuine audio-derived emotion breakdown when the account's AI
-- config has it enabled — document_emotion is call-level (7 dimensions:
-- analytical/anger/confident/fear/joy/sadness/tentative), sentence_emotion is
-- per-sentence (same dimensions + that sentence's own sentiment score), so
-- the grader can point to specific moments rather than one aggregate number.
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS document_emotion JSONB;
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS sentence_emotion JSONB;
-- Webex call -> lead/centre Call Notes (2026-11-23): cached AI summary from
-- the transcript, plus last-9-digit phone indexes for matching.
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS call_summary TEXT;
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS call_summary_outcome TEXT;
ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS call_summary_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_call_recordings_to_last9 ON call_recordings ((right(regexp_replace(coalesce(to_number,''), '[^0-9]', '', 'g'), 9)));
CREATE INDEX IF NOT EXISTS idx_call_recordings_from_last9 ON call_recordings ((right(regexp_replace(coalesce(from_number,''), '[^0-9]', '', 'g'), 9)));

-- `data` (base64 audio blob) is replaced by `storage_path` — populated in
-- Phase 4 when existing call audio is uploaded to the `call-recordings` bucket.
CREATE TABLE IF NOT EXISTS call_recording_audio (
  recording_id TEXT PRIMARY KEY,
  storage_path TEXT,
  mimetype TEXT DEFAULT 'audio/mpeg',
  filesize INTEGER,
  fetched_at TIMESTAMPTZ DEFAULT now()
);

-- Singleton row (id = 1), upserted via ON CONFLICT.
CREATE TABLE IF NOT EXISTS dubber_sync_state (
  id INTEGER PRIMARY KEY,
  last_synced_at TEXT,
  total_synced INTEGER DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Express session store, backed by the same Supabase Postgres DB as
-- everything else — logins survive redeploys instead of resetting every
-- time the container restarts (the default in-memory session store).
-- expires is epoch milliseconds — must be BIGINT, not INTEGER (32-bit
-- INTEGER overflows for a millisecond timestamp).
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires BIGINT
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);

-- "Our Team" HR directory — org chart (via manager_id) plus a personal
-- profile per person. Contains real PII (address, birthdate, home setup),
-- so this whole feature is super_admin only, same gate as Users.
-- `photo` (base64) is replaced by `photo_storage_path` — populated in
-- Phase 4 when existing photos are uploaded to the `team-photos` bucket.
CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  legal_name TEXT,
  position TEXT,
  team TEXT,
  manager_id TEXT,
  sort_order INTEGER DEFAULT 0,
  photo_storage_path TEXT,
  employment_date TEXT,
  address TEXT,
  birthdate TEXT,
  phone TEXT,
  whatsapp TEXT,
  email TEXT,
  emergency_contact_name TEXT,
  emergency_contact_number TEXT,
  device_name TEXT,
  headset TEXT,
  internet_connection TEXT,
  backup_available TEXT,
  backup_types JSONB DEFAULT '[]'::jsonb,
  status TEXT DEFAULT 'active',
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Freely-draggable position on the Our Team org canvas. NULL until someone
-- drags a box for the first time, at which point it locks that person's
-- position in place instead of following the auto-arranged grid default.
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS chart_x DOUBLE PRECISION;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS chart_y DOUBLE PRECISION;
-- Manual override for where the horizontal segment of this person's
-- hierarchy-line elbow (from their manager down to them) sits, in org
-- canvas Y coordinates. NULL until dragged, at which point it overrides
-- the auto-computed midpoint bend — lets a crowded chart be untangled by
-- hand instead of relying purely on the automatic layout.
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS chart_line_bend_y DOUBLE PRECISION;

-- Fun team-culture feature: birthday/work-anniversary greetings between
-- logged-in users. Upcoming-date reminders themselves are computed live from
-- team_members.birthdate/employment_date (not stored) — this table only
-- holds the greetings people actually send each other, so the recipient's
-- notification bell has something to show ("Shienna sent you a Birthday
-- Greeting!"). team_member_id is matched to a logged-in user by email at
-- read time, not a hard foreign key (not every team member has a login).
CREATE TABLE IF NOT EXISTS team_greetings (
  id TEXT PRIMARY KEY,
  team_member_id TEXT NOT NULL,
  greeting_type TEXT NOT NULL,
  message TEXT NOT NULL,
  sent_by_email TEXT,
  sent_by_name TEXT,
  is_read BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_team_greetings_team_member_id ON team_greetings(team_member_id);

-- Admin-authored broadcast announcements — visible to every signed-in user
-- via the same notification bell as birthday/anniversary greetings.
-- send_at lets an admin schedule one for a future moment; a row simply
-- doesn't show up (and isn't counted unread) until send_at has passed —
-- no background job needed, the 5-minute notification poll picks it up.
CREATE TABLE IF NOT EXISTS announcements (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  send_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_email TEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_announcements_send_at ON announcements(send_at);

CREATE TABLE IF NOT EXISTS announcement_files (
  id SERIAL PRIMARY KEY,
  announcement_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  display_mode TEXT DEFAULT 'download',
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Per-user read state — every signed-in user (not just team_members rows)
-- can read an announcement, so this keys on email rather than a FK.
CREATE TABLE IF NOT EXISTS announcement_reads (
  announcement_id TEXT NOT NULL,
  user_email TEXT NOT NULL,
  read_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (announcement_id, user_email)
);

-- Every one of these backs a WHERE/ORDER BY that route handlers run on every
-- request (call browsing/filtering, article listing, team lookups, session/
-- login checks) — without an index each is a full table scan that gets
-- slower as the table grows.
CREATE INDEX IF NOT EXISTS idx_call_recordings_start_time ON call_recordings(start_time_iso);
CREATE INDEX IF NOT EXISTS idx_call_recordings_rep_name ON call_recordings(rep_name);
CREATE INDEX IF NOT EXISTS idx_call_evaluations_created_at ON call_evaluations(created_at);
CREATE INDEX IF NOT EXISTS idx_call_evaluations_recording_id ON call_evaluations(recording_id);
CREATE INDEX IF NOT EXISTS idx_team_members_manager_id ON team_members(manager_id);
CREATE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id);
CREATE INDEX IF NOT EXISTS idx_feedback_article_id ON feedback(article_id);
CREATE INDEX IF NOT EXISTS idx_article_logs_article_id ON article_logs(article_id);
CREATE INDEX IF NOT EXISTS idx_articles_published_category ON articles(published, category);
CREATE INDEX IF NOT EXISTS idx_article_files_article_id ON article_files(article_id);
CREATE INDEX IF NOT EXISTS idx_announcement_files_announcement_id ON announcement_files(announcement_id);

-- Single-row token store for the Webex Service App (Workforce Management).
-- Access tokens last 14 days and refresh tokens rotate (a new one is issued)
-- on every refresh, so both must be persisted here rather than left as a
-- static env var — WEBEX_REFRESH_TOKEN in .env only seeds this table once,
-- on first boot.
CREATE TABLE IF NOT EXISTS webex_auth_state (
  id INTEGER PRIMARY KEY,
  access_token TEXT,
  refresh_token TEXT,
  access_token_expires_at BIGINT,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Single-row token store for the JobAdder integration (Sync candidates/
-- placements into HeartBeat — application registered 2026-09-11). Unlike
-- webex_auth_state above (seeded from a refresh token obtained manually
-- outside this app), this one is populated by a real, in-app OAuth2
-- authorization-code round trip — GET /auth/jobadder redirects a HeartBeat
-- admin to JobAdder's own login+consent screen, and GET /auth/jobadder/
-- callback (services/jobAdderService.js) exchanges the resulting code for
-- tokens here. api_base_url/instance/account come back in that same token
-- response and are specific to the JobAdder account that granted access
-- (JobAdder's own docs: "api — The base URL to use for API access") — kept
-- alongside the tokens rather than hardcoded, since a future reconnection
-- (different account, different region) could change them.
CREATE TABLE IF NOT EXISTS jobadder_auth_state (
  id INTEGER PRIMARY KEY,
  access_token TEXT,
  refresh_token TEXT,
  access_token_expires_at BIGINT,
  api_base_url TEXT,
  instance TEXT,
  account TEXT,
  connected_by CITEXT,
  connected_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Joy's own review of a JobAdder application (2026-09-28) — separate from
-- JobAdder's own status/workflow (which just tracks "Applied" / stage in
-- their hiring pipeline), this is RT's own "did someone here actually look
-- at this and what did they decide" — classification + when they were
-- called + free-text notes (e.g. "already has an RT profile, keen to
-- complete it, placement isn't until February"). Keyed by JobAdder's own
-- applicationId since that's stable and unique per application; no FK to
-- a local table since applications live entirely in JobAdder, not here.
CREATE TABLE IF NOT EXISTS jobadder_application_reviews (
  application_id BIGINT PRIMARY KEY,
  classification TEXT NOT NULL DEFAULT 'not_reviewed', -- 'not_reviewed' | 'move_forward' | 'not_a_fit'
  call_date DATE,
  notes TEXT,
  updated_by CITEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- How long each agent has held their current Webex status — Webex's API has
-- no such field, so this is derived from our own poll history and must be
-- persisted (not kept in memory) so a deploy/restart doesn't reset every
-- agent's duration back to zero.
CREATE TABLE IF NOT EXISTS webex_agent_status_state (
  email CITEXT PRIMARY KEY,
  status TEXT NOT NULL,
  since BIGINT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- ── Training Hub (LMS) ──────────────────────────────────────────────
-- A course is generated from source material (pasted or uploaded), broken
-- into modules with a short comprehension check after each one, plus a
-- final graded assessment. super_admin only for now — access is gated at
-- the route level, not the schema.
CREATE TABLE IF NOT EXISTS training_courses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'live'
  source_material TEXT,
  pass_threshold INTEGER NOT NULL DEFAULT 80, -- % correct on the final assessment required to pass
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS training_modules (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_training_modules_course_id ON training_modules(course_id);

-- module_id is NULL for final-assessment questions, set for a per-module
-- comprehension check. question_type is 'multiple_choice' (options +
-- correct_answer, auto-graded) or 'free_text' (options NULL; correct_answer
-- holds a reference/model answer for a human reviewer, not shown to the
-- learner and never auto-graded — see training_answers.reviewed_by).
CREATE TABLE IF NOT EXISTS training_questions (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  module_id TEXT,
  question_type TEXT NOT NULL DEFAULT 'multiple_choice',
  question_text TEXT NOT NULL,
  options JSONB,
  correct_answer TEXT,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_training_questions_course_id ON training_questions(course_id);
CREATE INDEX IF NOT EXISTS idx_training_questions_module_id ON training_questions(module_id);

CREATE TABLE IF NOT EXISTS training_attempts (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  user_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress', -- 'in_progress' | 'pending_review' | 'completed'
  current_module_index INTEGER NOT NULL DEFAULT 0,
  module_results JSONB DEFAULT '[]',
  final_score REAL,
  final_passed BOOLEAN,
  started_at TIMESTAMPTZ DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_training_attempts_course_id ON training_attempts(course_id);
CREATE INDEX IF NOT EXISTS idx_training_attempts_user_email ON training_attempts(user_email);

-- is_correct is NULL for a free_text answer until a reviewer ticks it (see
-- reviewed_by/reviewed_at) — that's what marks it "pending review" rather
-- than "wrong". multiple_choice answers are graded immediately and never
-- go through reviewed_by/reviewed_at.
CREATE TABLE IF NOT EXISTS training_answers (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  selected_answer TEXT,
  is_correct BOOLEAN,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  answered_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_training_answers_attempt_id ON training_answers(attempt_id);

-- Pushing a course to specific people. One row per (course, person) — a
-- re-assignment (e.g. changing the due date) upserts rather than
-- duplicating. Shows up on that person's Training Dashboard and as a
-- pending item in their notification bell until their attempt is completed.
CREATE TABLE IF NOT EXISTS training_assignments (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  user_email TEXT NOT NULL,
  due_date DATE,
  assigned_by_email TEXT,
  assigned_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(course_id, user_email)
);
CREATE INDEX IF NOT EXISTS idx_training_assignments_user_email ON training_assignments(user_email);

-- Internal projects (Client Relationship Management, Educator Engagement,
-- etc.) — a lightweight status/owner/timeline/SOP tracker for admins, not a
-- full task-management tool. name is UNIQUE so the starter set below can be
-- seeded idempotently.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  icon TEXT DEFAULT '🚀',
  color TEXT DEFAULT '#3d6fff',
  description TEXT,
  status TEXT NOT NULL DEFAULT 'on_track', -- 'planning' | 'on_track' | 'at_risk' | 'off_track' | 'on_hold' | 'completed'
  owner_name TEXT,
  owner_email TEXT,
  start_date DATE,
  target_date DATE,
  success_criteria TEXT,
  sop_content TEXT DEFAULT '',
  created_by_email TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Manual override for the Projects dashboard's priority badge/sort, which
-- otherwise computes purely from target_date (soonest deadline = most
-- urgent). NULL = auto; 'top'/'high'/'normal'/'low' pins the badge (and
-- sort position) regardless of what the deadline alone would suggest —
-- e.g. a project with no near-term deadline that still needs to jump the
-- queue, or a soon-due one that's actually fine to leave be.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS priority_override TEXT;

-- Multiple owners (2026-08-26) — a project is very often co-owned in
-- practice (real owner_name data before this: "Sophia & Joy", "Yuv, Gwen,
-- Justine, Sophia & Joy", etc., already free-text-listing several people).
-- Same non-destructive pattern as tasks.assigned_to -> assigned_to_emails:
-- owner_name/owner_email are frozen in place, not dropped, just no longer
-- written to. The mechanical backfill here only captures owner_email
-- (a single address, when one happened to be set) — it can't reliably
-- parse "Yuv, Gwen, Justine, Sophia & Joy" into real user emails, so a
-- one-off manual data-repair pass (not a recurring migration) reconciled
-- the real multi-owner projects separately; new projects going forward
-- only ever populate owner_emails via the picker.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_emails JSONB DEFAULT '[]';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_emails_migrated BOOLEAN DEFAULT true;
ALTER TABLE projects ALTER COLUMN owner_emails_migrated SET DEFAULT true;
UPDATE projects SET
  owner_emails = CASE WHEN owner_email IS NOT NULL AND owner_email != '' AND COALESCE(owner_emails, '[]'::jsonb) = '[]'::jsonb
    THEN jsonb_build_array(LOWER(owner_email::text)) ELSE COALESCE(owner_emails, '[]'::jsonb) END,
  owner_emails_migrated = true
WHERE owner_emails_migrated = false;
CREATE INDEX IF NOT EXISTS idx_projects_owner_emails ON projects USING gin(owner_emails);

CREATE TABLE IF NOT EXISTS project_files (
  id SERIAL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_files_project_id ON project_files(project_id);

-- ON CONFLICT targets id (the real primary key), not name — name is
-- user-editable in the app, so a seed row whose name has since been changed
-- must still be recognized as "already seeded" by id, not re-inserted.
INSERT INTO projects (id, name, icon, color, description, status)
VALUES
  ('proj-crm', 'Client Relationship Management', '🤝', '#3d6fff', 'Managing and growing relationships with client centres.', 'on_track'),
  ('proj-educator-engagement', 'Educator Engagement', '🎓', '#22c55e', 'Keeping educators supported, informed, and engaged.', 'on_track'),
  ('proj-call-quality', 'Quality Call Evaluation', '📞', '#f59e0b', 'Grading and improving the quality of recruitment/sales calls.', 'on_track'),
  ('proj-document-checker', 'Document Checker', '📋', '#7c3aed', 'Verifying compliance documents (WWCC, certificates, etc.) are valid and current.', 'on_track')
ON CONFLICT (id) DO NOTHING;

-- Full Fathom meeting transcripts, persisted so the team (and AI analysis of
-- meeting content, e.g. SOP generation from Liam's instructions) never needs
-- to re-hit the Fathom API for meetings already seen. Distinct from
-- faq_candidates (which only keeps a 4000-char excerpt per meeting for FAQ
-- detection) — this keeps the FULL transcript with per-line speaker
-- attribution, since that's what's needed to reliably attribute who said
-- what. recording_id is Fathom's own id, used as the natural key.
CREATE TABLE IF NOT EXISTS fathom_meetings (
  recording_id BIGINT PRIMARY KEY,
  title TEXT,
  meeting_url TEXT,
  share_url TEXT,
  fathom_created_at TIMESTAMPTZ,
  recording_start_time TIMESTAMPTZ,
  recording_end_time TIMESTAMPTZ,
  transcript JSONB,          -- full array of {speaker:{display_name,...}, text, timestamp}
  transcript_text TEXT,      -- flattened "Speaker: line" text, computed at sync time — feeds search_vector and is what gets fed to Claude for Q&A
  speakers TEXT[],           -- denormalized distinct speaker display names, for fast filtering
  calendar_invitees JSONB,
  default_summary TEXT,
  action_items JSONB,
  highlights JSONB,
  synced_at TIMESTAMPTZ DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(transcript_text, '')), 'B')
  ) STORED
);
-- transcript_text/search_vector were added after fathom_meetings already
-- shipped, so existing databases need these as explicit ALTERs (a bare
-- CREATE TABLE IF NOT EXISTS above is a no-op once the table exists).
ALTER TABLE fathom_meetings ADD COLUMN IF NOT EXISTS transcript_text TEXT;
ALTER TABLE fathom_meetings ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(transcript_text, '')), 'B')
) STORED;

CREATE INDEX IF NOT EXISTS idx_fathom_meetings_start_time ON fathom_meetings(recording_start_time);
CREATE INDEX IF NOT EXISTS idx_fathom_meetings_speakers ON fathom_meetings USING GIN(speakers);
CREATE INDEX IF NOT EXISTS idx_fathom_meetings_search ON fathom_meetings USING GIN(search_vector);

-- Tracks how far the full-transcript sync has progressed, same pattern as
-- fathom_scan_state (which drives the separate FAQ-candidate scan) — kept
-- separate so the two sync jobs can run independently.
CREATE TABLE IF NOT EXISTS fathom_transcript_sync_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  last_synced_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Milestones within a project's overall timeline — the "where are we right
-- now" view the Projects table shows, distinct from the project's own
-- start/target date range (the outer bar). Display order is manual
-- (order_index, drag-to-reorder in the UI) rather than derived from
-- start_date, since milestones don't always have dates yet and the team
-- may want to sequence them before dates are confirmed; "which milestone
-- are we currently at" is still computed from actual dates at render time.
CREATE TABLE IF NOT EXISTS project_milestones (
  id SERIAL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_date DATE,
  end_date DATE,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_milestones_project_id ON project_milestones(project_id);

-- order_index was added after project_milestones already shipped.
ALTER TABLE project_milestones ADD COLUMN IF NOT EXISTS order_index INTEGER NOT NULL DEFAULT 0;

-- "Mark all read" in the notification bell needs somewhere to record that a
-- user dismissed an item from their bell/badge — deliberately NOT the same
-- as announcement_reads (the tickbox "I have read and understood this"
-- acknowledgment used for compliance reporting on the Announcements tab).
-- Dismissing from the bell clears the badge; it is never treated as a
-- genuine acknowledgment. notification_key is namespaced per type, e.g.
-- 'announcement:<uuid>', so this table can cover future bell item types
-- without a schema change.
CREATE TABLE IF NOT EXISTS notification_dismissals (
  user_email TEXT NOT NULL,
  notification_key TEXT NOT NULL,
  dismissed_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (user_email, notification_key)
);

-- Webex Calling Detailed Call History (CDRs), synced the same way as
-- fathom_meetings: pulled incrementally and persisted so the Workforce
-- Management Dashboard never needs to re-hit the Webex API to recompute
-- stats. Webex's CDR feed has no single globally-unique id per row, so
-- dedup on a composite key of the fields that together uniquely identify a
-- call leg.
CREATE TABLE IF NOT EXISTS webex_cdrs (
  id SERIAL PRIMARY KEY,
  start_time TIMESTAMPTZ NOT NULL,
  answer_time TIMESTAMPTZ,
  duration INTEGER,             -- seconds
  ring_duration INTEGER,        -- seconds between start_time and answer/abandon, if Webex provides it — nullable until confirmed against real data
  calling_number TEXT,
  called_number TEXT,
  user_name TEXT,                -- Webex "User" field — whose call leg this is
  user_email TEXT,                -- resolved against users table where possible
  direction TEXT,                 -- ORIGINATING | TERMINATING
  call_type TEXT,
  answered BOOLEAN,
  correlation_id TEXT,            -- links legs of the same call session together
  client_type TEXT,
  location TEXT,
  raw JSONB,                      -- full raw record, so new fields can be mined later without a re-sync
  synced_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (start_time, calling_number, called_number, user_name)
);
CREATE INDEX IF NOT EXISTS idx_webex_cdrs_start_time ON webex_cdrs(start_time);
CREATE INDEX IF NOT EXISTS idx_webex_cdrs_user_email ON webex_cdrs(user_email);
-- Latest call per person (Workforce Queue, polled every 20s). Without this the
-- query scanned all ~70k calls and took over a minute, piling up (16 Oct 2026).
CREATE INDEX IF NOT EXISTS idx_webex_cdrs_user_start ON webex_cdrs(user_email, start_time DESC);

CREATE TABLE IF NOT EXISTS webex_cdr_sync_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  last_synced_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- webex_agent_status_state (above) only ever holds each person's CURRENT
-- status — every poll overwrites it, so there is no way to ask "was this
-- person 'on a call' between 2pm and 2:15pm last Tuesday". This table adds
-- that history: one row per status period, closed off (ended_at set) the
-- moment the status changes, so the Workforce Management Dashboard can
-- compare "on a call" periods against actual CDR call windows and flag
-- gaps. Necessarily prospective only — it only has data from whenever this
-- table started being written to, since Webex's own API doesn't expose
-- historical presence.
CREATE TABLE IF NOT EXISTS webex_agent_status_history (
  id SERIAL PRIMARY KEY,
  email CITEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_webex_agent_status_history_email ON webex_agent_status_history(email);
CREATE INDEX IF NOT EXISTS idx_webex_agent_status_history_open ON webex_agent_status_history(email) WHERE ended_at IS NULL;

-- Two-stage leave approval: the requester's direct Team Manager (resolved
-- from team_members.manager_id at submit time, cached here rather than
-- re-resolved live so a later org-chart change never rewrites history)
-- approves first, then either Operations Manager (Sophia or Joy — a fixed
-- pool, not derived from the chart) gives final approval. A request whose
-- resolved level-1 approver has no login, or IS already one of the level-2
-- approvers (e.g. Lorie/Adzi's own leave), skips straight to 'pending_final'
-- since a separate level-1 step would just be the same person/pool twice.
CREATE TABLE IF NOT EXISTS leave_requests (
  id TEXT PRIMARY KEY,
  user_email CITEXT NOT NULL,
  user_name TEXT,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_manager', -- 'pending_manager' | 'pending_final' | 'approved' | 'rejected'
  level1_approver_email CITEXT,
  level1_approver_name TEXT,
  level1_decided_by CITEXT,
  level1_decided_at TIMESTAMPTZ,
  level2_decided_by CITEXT,
  level2_decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leave_requests_user_email ON leave_requests(user_email);
CREATE INDEX IF NOT EXISTS idx_leave_requests_status ON leave_requests(status);
CREATE INDEX IF NOT EXISTS idx_leave_requests_dates ON leave_requests(start_date, end_date);

-- "Log My Hours" — one row per person per Sun-Sat week. Mirrors
-- leave_requests' two-stage status machine, with one deviation: a
-- rejected week is NOT terminal — it returns to 'draft' with
-- rejection_note set, so the employee can fix the day and resubmit,
-- since timesheet data is correctable, unlike a one-shot leave request.
-- Routing is scoped to team_members.team IN ('AM Team','PM Team') ONLY —
-- deliberately NOT leave_requests' generic manager_id walk, since several
-- people (Vicky, Gwen, Justine, Sophia, Joy) resolve to a manager via the
-- org chart (often Liam) who must NOT get timesheet-approval rights from
-- that relationship. See services/timesheetService.js's
-- TEAM_APPROVAL_CONFIG for the actual routing.
CREATE TABLE IF NOT EXISTS timesheet_weeks (
  id TEXT PRIMARY KEY,
  user_email CITEXT NOT NULL,
  user_name TEXT,
  week_start_date DATE NOT NULL,   -- always a Sunday
  week_end_date DATE NOT NULL,     -- always the following Saturday
  status TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'pending_l1' | 'pending_final' | 'approved'
  total_hours NUMERIC(6,2) NOT NULL DEFAULT 0, -- cached SUM(timesheet_entries.hours), recomputed on every entry write
  notes TEXT,                      -- optional note attached at submit time
  l1_approver_email CITEXT,
  l1_approver_name TEXT,
  l1_decided_by CITEXT,
  l1_decided_at TIMESTAMPTZ,
  final_approver_email CITEXT,     -- specific required approver (e.g. sophia for AM Team); NULL = either of FINAL_APPROVERS suffices
  final_decided_by CITEXT,
  final_decided_at TIMESTAMPTZ,
  rejection_note TEXT,
  submitted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (user_email, week_start_date)
);
CREATE INDEX IF NOT EXISTS idx_timesheet_weeks_status ON timesheet_weeks(status);
CREATE INDEX IF NOT EXISTS idx_timesheet_weeks_l1 ON timesheet_weeks(l1_approver_email) WHERE status = 'pending_l1';
CREATE INDEX IF NOT EXISTS idx_timesheet_weeks_final ON timesheet_weeks(final_approver_email) WHERE status = 'pending_final';

-- Daily entries. user_email + entry_date denormalized off week_id (same
-- denormalization leave_requests uses for user_email) so the company-wide
-- summary can SUM(hours) GROUP BY user_email over an arbitrary date range
-- without joining through timesheet_weeks per row.
-- start_time/end_time were the original input (a shift's clock-in/out) —
-- simplified 2026-08-26 to a single directly-entered "total hours for the
-- day" instead, per Joy's ask to make logging simpler. Left as nullable
-- rather than dropped so historical entries logged the old way keep their
-- values (harmless, just unused going forward) — nothing reads them
-- anymore, only `hours`.
CREATE TABLE IF NOT EXISTS timesheet_entries (
  id TEXT PRIMARY KEY,
  week_id TEXT NOT NULL REFERENCES timesheet_weeks(id) ON DELETE CASCADE,
  user_email CITEXT NOT NULL,
  entry_date DATE NOT NULL,
  start_time TEXT, -- legacy, unused — see comment above
  end_time TEXT,   -- legacy, unused — see comment above
  hours NUMERIC(5,2) NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (user_email, entry_date)
);
-- CREATE TABLE ... IF NOT EXISTS won't relax an already-existing
-- production table's NOT NULL constraint — this covers that case.
ALTER TABLE timesheet_entries ALTER COLUMN start_time DROP NOT NULL;
ALTER TABLE timesheet_entries ALTER COLUMN end_time DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_timesheet_entries_week_id ON timesheet_entries(week_id);
CREATE INDEX IF NOT EXISTS idx_timesheet_entries_user_date ON timesheet_entries(user_email, entry_date);

-- Payroll-sensitive employee data (hourly rate, bank details, PHP flag).
-- Deliberately its OWN table, not columns on team_members — team_members
-- is read via a blind SELECT * for the public "Our Team" org chart
-- (routes/team.js), visible to every signed-in user. Putting bank account
-- numbers in that table would be one future SELECT * away from leaking
-- into a public-facing view. This table is touched ONLY by
-- routes/payslips.js, gated to the same Sophia/Joy pool as everything
-- else payroll-related (services/leaveService.js's isFinalApprover).
-- Matched to team_members/users by email, not an FK, same convention as
-- timesheet_weeks.
CREATE TABLE IF NOT EXISTS employee_payroll_profiles (
  id TEXT PRIMARY KEY,
  user_email CITEXT NOT NULL UNIQUE,
  user_name TEXT,
  hourly_rate_aud NUMERIC(8,2),
  pays_in_php BOOLEAN NOT NULL DEFAULT false,
  bank_name TEXT,
  bank_account_name TEXT,
  bank_account_number TEXT,
  bank_swift_code TEXT,
  updated_by CITEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Fixed-fortnightly-salary pay type (Joy/Sophia, 2026-09-25) — an
-- alternative to hourly_rate_aud, not an addition to it.
-- fortnightly_rate_aud non-null is what services/payslipService.js's
-- buildLineItemsFromTimesheets() actually branches on to decide which
-- formula applies to a given profile; hourly_rate_aud stays untouched
-- (and unused) for anyone switched onto this. overtime_rate_aud is the
-- $/hr paid on hours over the (currently hardcoded, 80) fortnightly
-- threshold — null here just means no excess-hours bonus is computed,
-- same as if it were $0.
ALTER TABLE employee_payroll_profiles ADD COLUMN IF NOT EXISTS fortnightly_rate_aud NUMERIC(8,2);
ALTER TABLE employee_payroll_profiles ADD COLUMN IF NOT EXISTS overtime_rate_aud NUMERIC(8,2);

-- One row per employee per pay period issued. invoice_number is a plain
-- integer, NOT a Postgres SERIAL/sequence — the real external numbering
-- (from before this app existed) is already in the 40s, and a DB
-- sequence starting at 1 would collide with it. It's also NOT unique per
-- row — confirmed with Joy 2026-08-27: RawTalent issues one invoice
-- number per PAY RUN, shared by every employee's payslip generated in
-- that run (e.g. everyone paid in the 2026-08-16 period gets invoice
-- 0050), not one per person. The service suggests MAX(invoice_number)+1
-- (or 1 if none exist) as a default at generate-form time; Sophia/Joy can
-- type over it, and it's expected to repeat across every payslip in the
-- same run. Reference/PO is derived from it at render time as
-- "RawTalent" + the number zero-padded to 4 digits (e.g. "RawTalent0050")
-- — see services/payslipService.js — not a separately stored field.
-- published_at mirrors announcements.send_at: NULL = draft (admin-only
-- preview), set = visible to the employee — no separate status enum.
CREATE TABLE IF NOT EXISTS payslips (
  id TEXT PRIMARY KEY,
  invoice_number INTEGER NOT NULL,
  user_email CITEXT NOT NULL,
  user_name TEXT,
  pay_period_start DATE NOT NULL,
  pay_period_end DATE NOT NULL,
  date_paid DATE NOT NULL,
  worked_days NUMERIC(4,1) NOT NULL DEFAULT 0,
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_earnings_aud NUMERIC(10,2) NOT NULL,
  exchange_rate NUMERIC(10,4),
  total_earnings_php NUMERIC(12,2),
  storage_path TEXT,
  published_at TIMESTAMPTZ,
  created_by CITEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (user_email, pay_period_start)
);
-- Dropped 2026-08-27 — invoice_number is shared across every payslip in
-- the same pay run (see the comment above), so it can no longer be
-- unique per row. user_email+pay_period_start above is still the real
-- one-payslip-per-person-per-period guard and is untouched.
ALTER TABLE payslips DROP CONSTRAINT IF EXISTS payslips_invoice_number_key;
CREATE INDEX IF NOT EXISTS idx_payslips_user_email ON payslips(user_email);
CREATE INDEX IF NOT EXISTS idx_payslips_published_at ON payslips(published_at);

-- Team suggestion box. Deliberately flat — one status field admins move
-- along, one feedback field for their response — no voting/comments,
-- kept simple on purpose.
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  submitted_by_email CITEXT NOT NULL,
  submitted_by_name TEXT,
  status TEXT NOT NULL DEFAULT 'new', -- 'new' | 'in_review' | 'in_progress' | 'implemented' | 'not_planned'
  admin_feedback TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ideas_status ON ideas(status);
CREATE INDEX IF NOT EXISTS idx_ideas_submitted_by ON ideas(submitted_by_email);

-- Screenshots reps paste/attach when submitting an idea — always shown
-- inline (unlike article_files/announcement_files there's no display_mode
-- choice, since these are always images illustrating the idea, not
-- downloadable documents).
CREATE TABLE IF NOT EXISTS idea_files (
  id SERIAL PRIMARY KEY,
  idea_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_idea_files_idea_id ON idea_files(idea_id);

-- Seeded once so the policy is discoverable in the knowledge base the moment
-- the Leave Request feature ships — DO NOTHING on conflict since an admin
-- may have since edited it via the normal Articles UI.
INSERT INTO articles (id, title, summary, content, category, tags, author_email, published)
VALUES (
  'policy-leave-request',
  'Leave Request Policy & Procedure',
  'How to request leave, the 2-week notice requirement, and the approval process.',
  '<h2>1. Purpose</h2><p>This policy sets out how RawTalent team members request leave, how requests are approved, and what happens if leave isn''t requested properly. It applies to all staff.</p><h2>2. Advance Notice — 2 Weeks, No Exceptions</h2><p><strong>Leave must be requested at least two (2) weeks before the first day off.</strong> This gives the team enough time to plan around your absence — reassign calls, cover shifts, and keep things running smoothly for clients and educators.</p><p>The Leave Request calendar in the intranet enforces this automatically: any date within the next two weeks is greyed out and cannot be selected.</p><h2>3. Unapproved Absence Is Unpaid</h2><p>If you don''t come in and haven''t had leave approved in advance through the proper process, that day is treated as <strong>unpaid</strong>. Submitting a request doesn''t guarantee time off until it''s actually approved — check your request status before making other plans.</p><h2>4. How to Apply</h2><ol><li>Go to the intranet and click <strong>🏖️ Leave Request</strong> in the main menu.</li><li>Click <strong>+ Request Leave</strong>.</li><li>Select your dates on the calendar. Anything within the next two weeks is greyed out and can''t be picked.</li><li>Enter a reason for your leave.</li><li>Submit. You''ll be able to track its status on the same page.</li></ol><h2>5. Approval Process</h2><p>Every leave request goes through two levels of approval:</p><ol><li><strong>Level 1 — Your Team Manager.</strong> Lorie approves requests from her direct reports (AM Team); Adzi approves requests from her direct reports (PM Team). This is resolved automatically from the team structure — you don''t need to pick an approver yourself.</li><li><strong>Level 2 — Final Approval.</strong> Once your Team Manager approves, both Sophia and Joy are notified. Either one approving finalises the request.</li></ol><p>If either level rejects the request, it stops there and you''ll be notified with a reason.</p><h2>6. Notifications & the Team Calendar</h2><ul><li>Approvers are notified in-app the moment a request needs their decision.</li><li>Once fully approved, you''ll get a notification confirming your leave.</li><li>Your name is automatically added to the shared <strong>Team Leave Calendar</strong> on your approved dates (e.g. "Dona on Leave"), so everyone can see who''s out and when.</li></ul><h2>7. Questions</h2><p>If you''re unsure whether your leave qualifies, or you have an urgent/short-notice situation, speak to your Team Manager (Lorie or Adzi) directly before submitting.</p>',
  'Policies',
  '["leave", "policy", "HR", "SOP"]'::jsonb,
  'joy@rawtalent.com.au',
  true
) ON CONFLICT (id) DO NOTHING;

-- A short, distinct title separate from the message body — added so the
-- notification bell can show a one-line summary instead of the entire
-- announcement text. Nullable because existing announcements were written
-- before this existed; the app falls back to the first line of the message
-- for those.
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS title TEXT;

-- Leads gathered during educator vetting calls (see the Lead Extraction
-- Process article) — replaces the ClickUp Lead Form. Suburb/state are kept
-- as their own columns (not folded into the street address) so the admin
-- table can filter/display them directly without parsing free text.
-- assigned_workforce_partner is a plain label, not a foreign key — neither
-- current Workforce Partner (Gwen, Justine) has a login in this app, so
-- there's no user account to reference; it's just what the admin sets.
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  centre_name TEXT NOT NULL,
  street_address TEXT,
  suburb TEXT,
  state TEXT,
  centre_phone TEXT,
  educator_name TEXT,
  agency_name TEXT,
  number_of_shifts TEXT,
  agency_usage TEXT, -- 'target_temp' | 'high_agency_user'
  position TEXT,
  contact_first_name TEXT,
  contact_last_name TEXT,
  contact_email TEXT,
  submitted_by_email CITEXT NOT NULL,
  submitted_by_name TEXT,
  assigned_workforce_partner TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Distinguishes a consultant's vetting-call submission from a centre a
-- Workforce Partner/Admin added directly via the Leads table's "Add Centre"
-- button — same table and downstream workflow either way, but not a lead
-- in the pipeline-performance sense, so the UI badges it differently.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS entry_type TEXT NOT NULL DEFAULT 'lead'; -- 'lead' | 'centre'
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at);
CREATE INDEX IF NOT EXISTS idx_leads_submitted_by ON leads(submitted_by_email);

-- Trigram indexes back the fuzzy duplicate-check on the lead submission
-- form (GET /api/leads/check-duplicate) — reps type centre names and
-- addresses inconsistently, so exact matches would miss most duplicates.
CREATE INDEX IF NOT EXISTS idx_leads_centre_name_trgm ON leads USING gin (centre_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_leads_street_address_trgm ON leads USING gin (street_address gin_trgm_ops);

-- Follow-up tracking, admin-editable. Each stage has a status plus an
-- optional date/time — 'scheduled' uses that date/time as the scheduled
-- moment, 'done' uses it as when it actually happened.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_called_status TEXT DEFAULT 'to_schedule';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_called_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS centre_visited_status TEXT DEFAULT 'to_schedule';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS centre_visited_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS signed_status TEXT DEFAULT 'pending';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ;

-- Geocoding cache for Smart Routing (route-planner service) — populated
-- lazily the first time a lead is included in a route, not eagerly for
-- every lead on submission, since most leads are never routed.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

-- Metro-vs-regional classification (Liam 2026-08-24: "for the leads, we
-- want to remove the ones that are regional... at some stage we might
-- start going out to regional areas" — archive, don't delete, so they're
-- recoverable then). See services/leadRegionService.js for the actual
-- classification logic. is_regional is nullable rather than a plain
-- boolean — NULL specifically means "not yet classified" (no coordinates
-- yet, or created before this feature existed), distinct from `false`
-- (checked, confirmed metro) so a backfill pass knows exactly which rows
-- still need geocoding+classifying without re-touching ones already
-- decided — including a lead a human manually unarchived, which keeps
-- is_regional=true (still "yes, technically regional") with archived_at
-- cleared, so it won't silently get re-archived by the next backfill run.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_regional BOOLEAN;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived_reason TEXT; -- 'regional' today; room for other reasons later without a schema change
CREATE INDEX IF NOT EXISTS idx_leads_archived_at ON leads(archived_at);

-- Links a signed centre (entry_type='centre') to its real RT record, for My
-- Centres/Centre 360 (health, booking performance, educator relationships —
-- see services/centreHealthService.js). RT has no field connecting a
-- centre back to "the lead/centre row that created it", so this has to be
-- matched after the fact (services/centreMatchService.js), either
-- automatically (high-confidence name/phone/suburb match) or manually via
-- Centre 360's "Link this centre" picker when nothing matches confidently.
-- rt_location_id (RT's clientsLocationId, matches a Booking's locationId —
-- see the RT API Data Reference page) is the real join key for booking
-- data, not rt_client_id — one RT client can have multiple locations/
-- centres, each a separate leads row here.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS rt_client_id BIGINT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS rt_location_id BIGINT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS rt_link_source TEXT; -- 'auto' | 'manual'
ALTER TABLE leads ADD COLUMN IF NOT EXISTS rt_linked_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_rt_location_id ON leads(rt_location_id) WHERE rt_location_id IS NOT NULL;

-- "Close out" a lead independently of the Lead Called/Centre Visited/
-- Profile Created pipeline — covers both "fully done, nothing left to
-- track" and "this one's dead, stop chasing it". NULL = still active
-- (the default, shown in the pipeline); set = hidden from the default
-- view but still visible/reopenable via the Closed filter. Deliberately
-- not a boolean — closed_at doubles as "when", closed_by_email as "who".
ALTER TABLE leads ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS closed_by_email TEXT;
-- Why a lead was closed as lost — distinct from closed_at/closed_by_email
-- (when/who). Only meaningful for a genuine "this one's dead" close, not
-- the auto-close that already happens on signed_status='signed' (routes/
-- leads.js) — that path is a win, not a loss, and never asks for a reason.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS closed_reason TEXT;

-- Set by services/leadAutoSignService.js when it signs a lead on its own,
-- from an RT centre creation, with nobody having touched the lead. Drives
-- a banner/badge in the UI telling the Workforce Partner this was a
-- machine-detected win, not something they logged themselves — they still
-- need to go fill in Lead Called/Centre Visited/recording/notes for real,
-- since the auto-signer only ever sets those to N/A as a safe default, not
-- because a call or visit genuinely didn't happen. auto_signed itself is
-- permanent (the badge always shows how a lead was signed); the
-- reviewed_at/by pair is what clears the "needs attention" state once a
-- Workforce Partner has actually looked at it.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS auto_signed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS auto_signed_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS auto_signed_reviewed_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS auto_signed_reviewed_by CITEXT;

-- A running thread rather than a single overwritable field, since more
-- than one person (a consultant, an admin, eventually a Workforce Partner)
-- may add notes on the same lead over time — a single field would let one
-- author silently clobber another's note. No FK to leads, matching this
-- table's existing (lack of) referential integrity.
CREATE TABLE IF NOT EXISTS lead_notes (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  note TEXT NOT NULL,
  author_name TEXT,
  author_email TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_notes_lead_id ON lead_notes(lead_id);

-- Structured pre-sign call/visit log for leads — the /wfp mobile app's
-- "Log a phone call"/"Log a visit" (2026-09-03), mirroring centre_visits'
-- own shape below (same 4-part post-contact prompt: who/outcome/market
-- intelligence/next-step) rather than leaving leads with only the plain
-- lead_called_status/at + centre_visited_status/at pair and a flat
-- lead_notes thread. FK to leads (unlike centre_visits, which can't FK to
-- leads — see that table's own comment) since every lead genuinely has a
-- leads row to key off, no equivalent "most rows predate this app" problem.
CREATE TABLE IF NOT EXISTS lead_activities (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  channel TEXT NOT NULL, -- 'call' | 'visit'
  contact_name TEXT,     -- who they spoke with
  outcome TEXT,          -- 'positive' | 'neutral' | 'concern' | 'issue_raised'
  notes TEXT,
  opportunity_notes TEXT, -- market intelligence
  next_step TEXT,
  next_step_due_date DATE,
  created_by_email CITEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_activities_lead_id ON lead_activities(lead_id);

-- Structured post-sign visit records — distinct from the single
-- centre_visited_status/at pair above, which is the one-time pre-sign
-- pipeline transition ("has this lead been visited yet"). A signed centre
-- gets many visits over its lifetime as an ongoing account, each with its
-- own purpose/outcome/next-step, which centre_visited_at (overwritten on
-- every status change) can't represent.
--
-- Keyed by centre_key, not lead_id: "My Centres" is RawTalent's real,
-- live RT client base (~1,100 clients, most predating this app entirely),
-- not just the leads that happen to close through this pipeline — RT's
-- own reporting confirmed 0 leads have ever reached signed_status='signed'
-- in production, so keying visits to a leads row would leave almost every
-- real centre unable to have a visit logged at all. centre_key is
-- 'loc:<clientsLocationId>' for an RT client location, or
-- 'client:<clientId>' for the rarer client with no locations[] on file —
-- see services/centreKeyService.js. No FK anywhere, matching this table
-- family's existing (lack of) referential integrity.
CREATE TABLE IF NOT EXISTS centre_visits (
  id TEXT PRIMARY KEY,
  centre_key TEXT NOT NULL,
  visit_date TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned', -- 'planned' | 'completed' | 'rescheduled' — shown to users as "Planned"/"Called / Visited"/"Rescheduled"; 'completed' keeps its original DB value (still an accurate internal name) even though its label changed
  purpose TEXT,
  pre_visit_brief TEXT,
  outcome TEXT, -- 'positive' | 'neutral' | 'concern' | 'issue_raised'
  notes TEXT,
  next_step TEXT,
  next_step_due_date DATE,
  created_by_email CITEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Decision Area 6 — Activity Logging (2026-08-24). NOT YET DISCUSSED LIVE
-- — the meeting hasn't reached this decision area, so these are best-
-- guess defaults built from the fields the spec listed, not a locked
-- design; see services/centreActivityTypeService.js for the full
-- reasoning and the taxonomy lists. Additive columns on the existing
-- table rather than a new one — a call and a visit are still fundamentally
-- "one contact with a centre, on one day", which is exactly what this
-- table already models; splitting them into separate tables would just
-- duplicate the shared fields (outcome/notes/next_step/...) for no gain.
-- All nullable — every existing row predates this and stays valid as-is.
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS channel TEXT DEFAULT 'visit'; -- 'call' | 'visit' — ASSUMED default 'visit' for pre-existing rows (this table's original name/purpose), not a confirmed backfill decision
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS activity_type TEXT; -- one of centreActivityTypeService.js's CALL_ACTIVITY_TYPES / VISIT_ACTIVITY_TYPES
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS contact_name TEXT; -- who at the centre this contact was with — "Centre and contact" required field
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS opportunity_notes TEXT; -- "Opportunity, risk or issue identified" — deliberately separate from `outcome`, which centreHealthService.js's escalation logic already depends on ('issue_raised')
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS commitment TEXT; -- "Commitment made" — distinct from next_step, which is closer to "next action"
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS next_step_owner CITEXT; -- users.email; defaults to the logger themselves in the UI, not enforced here
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS attendees TEXT; -- visit-only ("Centre and attendees") — free text, no attendee taxonomy defined yet
ALTER TABLE centre_visits ADD COLUMN IF NOT EXISTS checklist_completed BOOLEAN; -- visit-only — a plain yes/no for now; the spec's own "Decisions required" list asks what the checklist items even are, so there's nothing to check off yet
CREATE INDEX IF NOT EXISTS idx_centre_visits_centre_key ON centre_visits(centre_key);
-- Backs the "overdue next step" signal both Centre 360 and the My
-- Dashboard attention queue need to surface.
CREATE INDEX IF NOT EXISTS idx_centre_visits_next_step_due ON centre_visits(next_step_due_date) WHERE next_step_due_date IS NOT NULL;

-- Site-visit/call recordings & transcripts attached from Centre 360 — same
-- shape as lead_recordings, keyed by centre_key instead of a lead id (see
-- the centre_visits comment above for why centres can't be keyed to a
-- leads row). visit_id links a recording back to the centre_visits row
-- services/centreRecordingService.js auto-creates for it (one visit per
-- upload batch, not per file — dropping a recording and its transcript
-- together documents ONE call/visit) so attaching evidence of contact is
-- itself what gets a centre recognized as called/visited, not a separate
-- manual step. detected_at is the timestamp parsed out of the transcript
-- content when one was found (see transcriptDateService.js) — null means
-- no confident date was found in the file, so the visit fell back to
-- upload time instead.
CREATE TABLE IF NOT EXISTS centre_recordings (
  id SERIAL PRIMARY KEY,
  centre_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  detected_at TIMESTAMPTZ,
  visit_id TEXT,
  uploaded_by_email CITEXT,
  uploaded_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_centre_recordings_centre_key ON centre_recordings(centre_key);
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS transcript TEXT;
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS transcribed_at TIMESTAMPTZ;
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS transcription_error TEXT;

-- "Delete centre" on My Centres — a centre isn't a local row, it's RT
-- client/location data pulled live, so there's nothing in our own DB to
-- actually delete. Real deletion would mean mutating RT itself, which this
-- app has no business doing on a "get this junk off my list" click. This
-- table just excludes a centreKey from every My Centres/WFP Dashboard
-- query going forward — reversible with a single DELETE from this table,
-- never destroys anything in RT.
CREATE TABLE IF NOT EXISTS hidden_centres (
  centre_key TEXT PRIMARY KEY,
  reason TEXT,
  hidden_by_email CITEXT,
  hidden_by_name TEXT,
  hidden_at TIMESTAMPTZ DEFAULT now()
);

-- Manual per-centre assignment to a Workforce Partner — My Centres isn't
-- split by territory otherwise (see the comment on that section's page
-- header in admin.html), but Liam (RawTalent's owner, no login of his own)
-- wanted his own filtered view of centres he personally visits, alongside
-- Justine/Gwen's existing state-based VIC/SA toggle. Modeled directly on
-- hidden_centres above — tiny, queried fresh each time, reversible.
-- workforce_partner is free text, same permissive convention as
-- leads.assigned_workforce_partner — the frontend dropdown (built from
-- WORKFORCE_PARTNER_OPTIONS) is what actually constrains the choices.
CREATE TABLE IF NOT EXISTS centre_partner_assignments (
  centre_key TEXT PRIMARY KEY,
  workforce_partner TEXT NOT NULL,
  assigned_by_email CITEXT,
  assigned_by_name TEXT,
  assigned_at TIMESTAMPTZ DEFAULT now()
);

-- Workforce Partner PWA (Aug 26 meeting) — "attach educators where our
-- market intelligence shows an existing relationship with that centre."
-- RT has no such concept at all (bookings are the only educator<->centre
-- link RT exposes), so this is pure HeartBeat metadata, same posture as
-- centre_visits. relationship_type is deliberately just 'favourite' /
-- 'known_to_centre' — per Liam's email, "known to centre" must NEVER be
-- presented as "previously worked here through Raw Talent" (that's a real
-- distinct claim this table doesn't make), so the label is enforced in the
-- UI copy, not just here. note carries the actual market-intelligence
-- source as free text (who said what, e.g. a centre manager mentioning an
-- educator covered there via another agency).
CREATE TABLE IF NOT EXISTS centre_educator_relationships (
  id TEXT PRIMARY KEY,
  centre_key TEXT NOT NULL,
  candidate_user_id TEXT NOT NULL, -- rt_candidates_cache.user_id
  relationship_type TEXT NOT NULL, -- 'favourite' | 'known_to_centre'
  note TEXT,
  created_by CITEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cer_centre ON centre_educator_relationships(centre_key);
CREATE INDEX IF NOT EXISTS idx_cer_candidate ON centre_educator_relationships(candidate_user_id);

-- Territory Strategy (Micropods demand overlay) — RT client/location
-- records have no lat/lng of their own (unlike rt_candidates_cache's
-- addresses, which RT pre-geocodes — see routes/micropods.js), so centres
-- get geocoded here via Mapbox the same way routePlanner.js caches
-- leads.latitude/longitude. A real street address rarely moves, so this is
-- a permanent cache keyed by centreKey, topped up lazily for any centre
-- not yet seen rather than a batch job.
CREATE TABLE IF NOT EXISTS centre_geocodes (
  centre_key TEXT PRIMARY KEY,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  geocoded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Same permanent-cache shape as centre_geocodes above, for JobAdder
-- candidates (Find Applicants Near Centres, 2026-09-11) — JobAdder's own
-- API returns a candidate's address as street/city/state/postcode text
-- only, no coordinates, so each one has to be geocoded via Mapbox exactly
-- once here before real distance-to-centre can be computed. Keyed by
-- candidateId + a hash of the address text (not just candidateId alone)
-- so a candidate whose address genuinely changes in JobAdder re-geocodes
-- instead of silently keeping a stale pin forever.
CREATE TABLE IF NOT EXISTS jobadder_candidate_geocodes (
  candidate_id INTEGER NOT NULL,
  address_hash TEXT NOT NULL,
  address_text TEXT,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  geocoded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_id, address_hash)
);

-- Google Calendar sync (Workforce Partner scheduling) ──────────────
-- Links a lead to the calendar event representing its scheduled call or
-- visit, in either direction: 'app' = HeartBeat created/updated the
-- event when a status was set to "scheduled"; 'calendar' = a Workforce
-- Partner created the event by hand and it was fuzzy-matched back to
-- this lead. The unique index is what makes outbound sync idempotent —
-- re-syncing the same lead's same event type updates the existing
-- Google event instead of creating a duplicate.
CREATE TABLE IF NOT EXISTS lead_calendar_events (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  event_type TEXT NOT NULL, -- 'call' | 'visit'
  google_event_id TEXT NOT NULL,
  calendar_owner_email CITEXT NOT NULL,
  source TEXT NOT NULL, -- 'app' | 'calendar'
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_calendar_events_google_id ON lead_calendar_events(google_event_id, calendar_owner_email);
CREATE INDEX IF NOT EXISTS idx_lead_calendar_events_lead_id ON lead_calendar_events(lead_id);

-- Site-visit recordings a Workforce Partner attaches to a lead — any file
-- format (audio, video, whatever they actually captured), stored the same
-- way project_files stores SOP attachments: metadata row here, real bytes
-- in Supabase Storage (BUCKETS.leadRecordings, see storageService.js).
CREATE TABLE IF NOT EXISTS lead_recordings (
  id SERIAL PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  uploaded_by_email CITEXT,
  uploaded_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_recordings_lead_id ON lead_recordings(lead_id);
-- Transcript + short summary of each voice note, filled in by
-- services/recordingTranscriptService.js (2026-10-12). transcription_error is
-- set when a file could not be transcribed, so the background job skips it.
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS transcript TEXT;
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS transcribed_at TIMESTAMPTZ;
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS transcription_error TEXT;

-- One row per Workforce Partner calendar being watched — the sync_token
-- is the incremental-fetch cursor Google's events.list returns, so a
-- push notification only has to ask "what changed since sync_token",
-- never re-scan the whole calendar. channel_id/resource_id/expires_at
-- track the active push-notification subscription so it can be renewed
-- before Google expires it.
CREATE TABLE IF NOT EXISTS calendar_watch_state (
  calendar_owner_email CITEXT PRIMARY KEY,
  sync_token TEXT,
  channel_id TEXT,
  resource_id TEXT,
  channel_expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Per-partner Google Calendar OAuth (services/googleCalendarClient.js's
-- CALENDAR_AUTH_MODE=oauth path — the "not implemented yet" note that used
-- to sit here). Built as a deliberate workaround (2026-09-01, Joy: "really
-- going to be very complicated" to do the Workspace Admin domain-wide-
-- delegation dance) — each partner does one ordinary "Sign in with
-- Google"-style consent click instead, reusing the SAME OAuth client
-- already registered for HeartBeat's own Google login
-- (GOOGLE_CLIENT_ID/SECRET) — no new Google Cloud app registration, no
-- Workspace Admin console step, at all.
-- refresh_token is stored in plain text — same trust boundary as every
-- other secret already living in this Postgres instance (there's no
-- encryption-at-rest precedent anywhere else in this schema either), but
-- flag this specifically to Raj's upcoming security review: it's a new
-- class of stored credential (ongoing access to a real person's calendar),
-- not just app data.
CREATE TABLE IF NOT EXISTS calendar_oauth_connections (
  partner_label TEXT PRIMARY KEY, -- matches WORKFORCE_PARTNER_OPTIONS / users.wfp_label
  google_email CITEXT NOT NULL,   -- whichever Google account this partner actually connected
  refresh_token TEXT NOT NULL,
  access_token TEXT,               -- short-lived; refreshed automatically and re-persisted on use
  token_expiry TIMESTAMPTZ,
  connected_by_email CITEXT,
  connected_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_oauth_google_email ON calendar_oauth_connections(google_email);

-- Inbound calendar events that couldn't be confidently matched to a
-- lead (below the fuzzy-match threshold, or two leads scored almost
-- identically) land here instead of guessing — resolved manually via
-- the admin panel once that UI exists.
CREATE TABLE IF NOT EXISTS calendar_sync_review_queue (
  id TEXT PRIMARY KEY,
  google_event_id TEXT NOT NULL,
  calendar_owner_email CITEXT NOT NULL,
  event_title TEXT,
  event_type TEXT,
  candidate_lead_id TEXT,
  candidate_score REAL,
  reason TEXT,
  resolved BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Document Checker — deterministic (no AI) validation of compliance
-- documents (Police Check first; more document types get their own rule
-- set in services/documentCheckerService.js over time) against the actual
-- SOPs in our Articles. Documents come from the RT API — a candidate's own
-- attachedRequirements[] (documentPath is a fetchable URL, e.g. an S3
-- link) — never uploaded manually. extracted_fields/flags/reasons are the
-- checker's output, kept so a reviewer can see exactly why something was
-- flagged without re-running the check. extracted_text is capped in the
-- app layer before insert. One row per check RUN (append-only, like RT's
-- own Recheck concept) — the UI shows the latest row per
-- user_document_detail_id; reviewed/review_notes belong to that specific
-- automated result, not the requirement in general, so re-checking a
-- document naturally starts its review state fresh.
CREATE TABLE IF NOT EXISTS document_checks (
  id TEXT PRIMARY KEY,
  document_type TEXT NOT NULL, -- 'police_check' (more types added over time)
  filename TEXT NOT NULL,
  storage_path TEXT,
  extraction_method TEXT, -- 'pdf-text-layer' | 'tesseract-ocr'
  ocr_confidence INTEGER, -- 0-100, only set for tesseract-ocr; null for a real PDF text layer
  candidate_name_input TEXT,
  outcome TEXT NOT NULL, -- 'valid' | 'needs_review' | 'invalid'
  flags JSONB DEFAULT '[]',
  reasons JSONB DEFAULT '[]',
  extracted_fields JSONB DEFAULT '{}',
  extracted_text TEXT,
  checked_by_email CITEXT NOT NULL,
  checked_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
-- RT-sourced context — nullable so the table also still supports a
-- freestanding check with no candidate context if that's ever needed again.
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS candidate_id BIGINT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS user_document_detail_id BIGINT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS requirement_name TEXT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS document_source_url TEXT;
-- Human review layer on top of the automated result.
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS reviewed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS review_notes TEXT;
CREATE INDEX IF NOT EXISTS idx_document_checks_created_at ON document_checks(created_at);
CREATE INDEX IF NOT EXISTS idx_document_checks_outcome ON document_checks(outcome);
CREATE INDEX IF NOT EXISTS idx_document_checks_candidate ON document_checks(candidate_id);
CREATE INDEX IF NOT EXISTS idx_document_checks_requirement ON document_checks(user_document_detail_id);
-- Phase 4 (2026-09-09) — cross-candidate duplicate-file detection, the
-- fake-document heuristic that actually held up: the same exact file
-- (SHA-256 of its raw bytes) turning up under two different candidates is a
-- strong, 100% deterministic signal worth flagging on its own, unlike two
-- image-forensics approaches that WERE tried and rejected after testing
-- against real documents — see documentCheckerService.js's Phase 4 comment
-- for what didn't hold up and why. Builds up value going forward as real
-- checks accumulate; there's no historical backfill.
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS file_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_document_checks_file_hash ON document_checks(file_hash);

-- Phase 5 (2026-09-09) — bulk automation. One row per bulk sweep run,
-- mirroring rt_candidates_sync_state's own singleton-job pattern (status/
-- started_at/finished_at/error_message/triggered_by, a stale-running
-- timeout) but NOT a singleton — bulk runs happen periodically over time,
-- each worth its own history row, not overwritten in place.
CREATE TABLE IF NOT EXISTS document_check_bulk_runs (
  id TEXT PRIMARY KEY,
  state_filter TEXT NOT NULL DEFAULT 'ALL', -- an AU state code, or 'ALL'
  status TEXT NOT NULL DEFAULT 'running', -- 'running' | 'success' | 'failed'
  candidates_total INTEGER NOT NULL DEFAULT 0,
  candidates_processed INTEGER NOT NULL DEFAULT 0,
  documents_checked INTEGER NOT NULL DEFAULT 0,
  documents_flagged INTEGER NOT NULL DEFAULT 0, -- needs_review + invalid, combined
  error_message TEXT,
  triggered_by CITEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_document_check_bulk_runs_started_at ON document_check_bulk_runs(started_at);
-- Real bug (found 2026-09-09, stress-testing): the route's own
-- getLatestBulkRun()+isBulkRunning() check-then-insert guard has a genuine
-- race — reproduced empirically, two concurrent "start a sweep" calls both
-- read "nothing currently running" before either had committed its own
-- 'running' row, so BOTH started a real sweep at once (double the RT/OCR
-- load, competing writes). A partial unique index makes this impossible at
-- the database level instead of merely unlikely at the application level —
-- only ever one row with status='running' can exist; a second concurrent
-- INSERT fails outright with a unique-violation instead of silently
-- succeeding. The application-level check stays too (services/
-- documentCheckerBulkService.js) as the fast, friendly path for the
-- ordinary (non-racing) case; this index is what actually guarantees it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_check_bulk_runs_one_running ON document_check_bulk_runs ((status)) WHERE status = 'running';
-- Which bulk run (if any) produced this check — nullable, since most checks
-- are still a human clicking "Check Document" on one candidate. Lets a
-- reviewer pull up everything one specific sweep found.
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS bulk_run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_document_checks_bulk_run ON document_checks(bulk_run_id);

-- AI fallback extraction (2026-09-12, services/documentCheckerAiFallbackService.js)
-- — explicit, per-check, human-clicked opt-in ONLY, never run automatically.
-- This whole feature's founding principle (this file's own header comment:
-- "The whole point of this feature is avoiding AI credits") stays true for
-- every check by default; these columns exist purely to record when a
-- reviewer specifically chose to spend AI credit on the small minority of
-- documents the deterministic rules genuinely couldn't read (no name/date
-- found, or document type unconfirmed) — additive only, next to the
-- original deterministic outcome/flags/reasons above, never overwriting
-- them. See that service's own comment for why this is a last resort, not
-- a first pass.
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS ai_assist_used BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS ai_extracted_fields JSONB;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS ai_note TEXT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS ai_requested_by CITEXT;
ALTER TABLE document_checks ADD COLUMN IF NOT EXISTS ai_requested_at TIMESTAMPTZ;

-- VEVO check automation (2026-09-12, services/vevoCheckService.js) — runs
-- the same public "Visa Entitlement Verification Online: Visa holder
-- enquiry" form (online.immi.gov.au/evo/firstParty) the real "Compliance
-- Documents – Visa (VEVO Check)" Article already documents as a manual,
-- step-by-step staff process, via Playwright instead of a human clicking
-- through it. Explicit, deliberate choice (Joy, 2026-09-12): that specific
-- tool's own Terms and Conditions state twice that it's "only" for making
-- inquiries about "your own immigration status" — built for the visa
-- holder to self-check, not for a third party checking on their behalf.
-- The actually-sanctioned path for an employer is registering RT as an
-- organisation for VEVO via ImmiAccount (free, ABN-based, "Work
-- entitlements" category) — flagged clearly, but Joy chose to keep using
-- the individual tool for now rather than set up organisation access
-- first. Every row here is real, human-triggered, one candidate at a time
-- — never a batch/background sweep — same restraint as everything else
-- touching this specific government service.
CREATE TABLE IF NOT EXISTS vevo_checks (
  id TEXT PRIMARY KEY,
  candidate_id BIGINT,
  candidate_name_input TEXT,
  document_type TEXT NOT NULL, -- 'passport' | 'immicard'
  reference_type TEXT NOT NULL, -- 'trn' | 'visa_evidence_number' | 'visa_grant_number'
  -- Real government reference numbers/DOB — same sensitivity tier this app
  -- already stores elsewhere (document_checks' own extracted_text already
  -- holds real passport/visa document content). No separate passport/
  -- document-number column: confirmed live (2026-09-12) the real VEVO
  -- form has only ONE number-entry field, and it takes whichever number
  -- matches reference_type (the TRN/Visa Evidence/Visa Grant Number
  -- itself) — RT's own Article SOP reads like a distinct second field
  -- ("Add Document Number (or Passport Number)") but the real form
  -- doesn't have one.
  reference_number TEXT NOT NULL,
  date_of_birth DATE NOT NULL,
  country TEXT NOT NULL,
  outcome TEXT NOT NULL, -- 'success' | 'no_match' | 'error'
  result JSONB, -- visa class/subclass, grant/expiry dates, work/study rights, conditions — whatever the results page actually returned
  raw_result_text TEXT, -- full scraped page text as a fallback if structured parsing misses a field the real results page turns out to use different wording for
  error_message TEXT,
  checked_by_email CITEXT NOT NULL,
  checked_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vevo_checks_candidate ON vevo_checks(candidate_id);
CREATE INDEX IF NOT EXISTS idx_vevo_checks_created_at ON vevo_checks(created_at);

-- Document Checker Phase 0 (2026-09-09, Joy): a structured, admin-editable
-- rule set — which document types are required per state, how their expiry
-- works, and which real source (a HeartBeat Article, an AI Source, or RT's
-- own stated policy) justifies each row — so documentCheckerService.js's
-- actual per-document checks can read validity periods etc. as DATA instead
-- of hardcoded JS constants, without ever calling AI to do it. This is the
-- foundation every later document-type checker builds on.
--
-- state = 'ALL' for a requirement that's the same everywhere (Police Check
-- today — a Raw Talent internal policy, not government-mandated, so it
-- doesn't vary by state) or a real state/territory code for one that does
-- (WWCC-equivalent schemes genuinely differ VIC/NSW/QLD/SA/WA/TAS/NT/ACT).
-- document_type is our own internal key (matches documentCheckerService.js's
-- CHECKERS map — e.g. 'police_check'), not RT's requirementName/documentId
-- directly, so multiple RT-side labels for the same real-world document
-- can map onto one requirement row.
--
-- `verified` is the important safety valve: false means this row is a
-- best-effort starting draft (seeded from general knowledge, not a
-- confirmed-current government source) and must NOT be trusted as an
-- authoritative compliance decision until a human — Joy or someone on the
-- compliance/RT side — has actually checked it against the real current
-- rule and flipped it to true. The Document Checker UI surfaces this
-- distinction rather than hiding it.
CREATE TABLE IF NOT EXISTS compliance_requirements (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  document_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  required BOOLEAN NOT NULL DEFAULT true,
  expiry_source TEXT NOT NULL DEFAULT 'computed', -- 'computed' (issue date + validity_days) | 'printed_on_document' (extract a real expiry date straight off the document) | 'no_expiry'
  validity_days INTEGER, -- only meaningful when expiry_source = 'computed'
  verified BOOLEAN NOT NULL DEFAULT false,
  source_note TEXT, -- free-text citation — which Article/AI Source/policy this came from
  source_url TEXT,
  notes TEXT,
  created_by CITEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_by CITEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_compliance_requirements_state_doctype ON compliance_requirements(state, document_type);

-- Seeded once, never overwritten on a later boot (ON CONFLICT DO NOTHING) —
-- once someone edits a row through the admin UI, schema.sql re-running on
-- every deploy must never silently revert it back to this starting draft.
-- Police Check is the one row seeded as verified=true: it's RT's own stated
-- internal policy (see documentCheckerService.js's existing comment/
-- constant, migrated to read from this table in the same change that adds
-- it), not something that needed research. Every other row here is a
-- best-effort DRAFT from general knowledge of how each state's WWCC-
-- equivalent scheme typically works — genuinely useful as a starting point
-- for Onboarding/compliance to react to, but explicitly NOT confirmed
-- against each state's actual current legislation, and marked verified=false
-- for exactly that reason. Nothing downstream should treat an unverified
-- row's validity_days as ground truth for a real pass/fail decision without
-- a human first reviewing it.
INSERT INTO compliance_requirements (id, state, document_type, display_name, required, expiry_source, validity_days, verified, source_note) VALUES
  ('cr-all-police-check', 'ALL', 'police_check', 'National Police Check', true, 'computed', 365, true,
   'Raw Talent internal policy, not government-mandated — renewed annually. See "Compliance Documents – Police Check (VIC)" and "VIT-Registered Teachers – WWCC & Police Check Requirements" Articles.'),
  ('cr-vic-wwcc', 'VIC', 'wwcc', 'Working with Children Check (VIC)', true, 'printed_on_document', NULL, false,
   'DRAFT — Victoria''s WWCC card historically states its own expiry (commonly issued for 5 years for a volunteer/employee check), but Victoria has also moved parts of its scheme towards ongoing monitoring rather than a fixed reissue date. Needs confirming against the current Working with Children Check Victoria scheme before this is relied on.'),
  ('cr-nsw-wwcc', 'NSW', 'wwcc', 'Working with Children Check (NSW)', true, 'printed_on_document', NULL, false,
   'DRAFT — NSW WWCC clearances are commonly issued for around 5 years and the expiry is printed on the clearance itself. Needs confirming against the current NSW Office of the Children''s Guardian requirements.'),
  ('cr-qld-blue-card', 'QLD', 'blue_card', 'Blue Card (QLD)', true, 'printed_on_document', NULL, false,
   'DRAFT — Queensland uses the Blue Card system (Blue Card Services) rather than a "WWCC" — historically a fixed-term card (commonly cited around 3 years) that has also been moving towards continuous/no-card renewal models. Needs confirming against Blue Card Services'' current requirements.'),
  ('cr-sa-wwcc', 'SA', 'wwcc', 'Working with Children Check / DHS Screening (SA)', true, 'printed_on_document', NULL, false,
   'DRAFT — South Australia''s child-related and DHS screening checks have commonly been valid around 5 years historically, with ongoing-monitoring changes also introduced in recent years. Needs confirming against the current SA DHS Screening Unit requirements.'),
  ('cr-wa-wwcc', 'WA', 'wwcc', 'Working with Children Check (WA)', true, 'printed_on_document', NULL, false,
   'DRAFT — WA''s Working with Children Card has commonly been issued for around 3 years. Needs confirming against the current WA Working with Children Screening Unit requirements.'),
  ('cr-tas-wwvp', 'TAS', 'wwcc', 'Registration to Work with Vulnerable People (TAS)', true, 'printed_on_document', NULL, false,
   'DRAFT — Tasmania''s Working with Vulnerable People registration has commonly been issued for around 3 years. Needs confirming against the current Tasmanian WWVP scheme requirements.'),
  ('cr-nt-ochre', 'NT', 'wwcc', 'Ochre Card (NT)', true, 'printed_on_document', NULL, false,
   'DRAFT — the NT Working with Children Clearance ("Ochre Card") has commonly been issued for around 3 years. Needs confirming against the current NT Screening Authority requirements.'),
  ('cr-act-wwvp', 'ACT', 'wwcc', 'Working with Vulnerable People Registration (ACT)', true, 'printed_on_document', NULL, false,
   'DRAFT — the ACT''s Working with Vulnerable People registration has commonly been issued for around 3 years. Needs confirming against the current Access Canberra requirements.'),
  ('cr-all-first-aid', 'ALL', 'first_aid', 'First Aid Certificate (HLTAID011 or equivalent)', true, 'printed_on_document', NULL, false,
   'DRAFT — nationally, the full First Aid unit is commonly cited as valid ~3 years, with the CPR component alone needing a ~12-month refresher — these are two different expiries on the same broad requirement, which this single row doesn''t yet distinguish. Needs confirming against current national First Aid currency guidelines and how Raw Talent wants the CPR-vs-full-certificate distinction handled.'),
  ('cr-all-child-safety', 'ALL', 'child_safety_training', 'Child Safety Training', true, 'no_expiry', NULL, false,
   'DRAFT — assumed one-off/no fixed expiry pending confirmation; several states have been moving towards mandatory periodic refreshers for child-safe standards training. Needs confirming against current requirements and whether Raw Talent wants a refresher cadence applied regardless. Covers BOTH of RT''s real requirement names for this — "Foundations of Child Safety Training" and "Advanced Child Safety Training" — as one row/one internal type, since neither Raw Talent policy nor state legislation currently distinguishes a different expiry rule between the two levels; split into two rows later if that changes.')
ON CONFLICT (state, document_type) DO NOTHING;

-- Phase 1 (2026-09-09) correction — queried RT's own real attachedRequirements
-- data directly, then went one step further and actually opened a real
-- candidate's real "Protecting Children Certificate (VIC Only)" file rather
-- than assuming from the name alone. It reads "Certificate of Completion...
-- Protecting Children - Mandatory Reporting and other Obligations for the
-- Early Childhood Sector" — this is a MANDATORY-REPORTER TRAINING CERTIFICATE,
-- not Victoria's government Working with Children Check card at all. Mapping
-- it to the 'wwcc' type (as first assumed, before actually opening the file)
-- would have applied the wrong compliance rule and expiry logic to it.
-- cr-vic-wwcc below stays a placeholder for VIC's actual (government) WWCC
-- scheme, unconnected to this — see the new cr-vic-protecting-children-
-- training row instead, which reflects what this RT requirement actually is.
UPDATE compliance_requirements
SET display_name = 'Working with Children Check (VIC)',
    source_note = source_note || ' [2026-09-09: confirmed RT does NOT track this specific card under any of its real requirementName values seen so far — VIC candidates'' real WWCC document, if tracked at all in RT, would need identifying under one of the generic "Working with Children''s Check (WwCC)"/"Working with Children Check" labels instead. This row stays unconnected to any automated check until that''s confirmed.]'
WHERE id = 'cr-vic-wwcc' AND display_name = 'Protecting Children Certificate (VIC Only)';

INSERT INTO compliance_requirements (id, state, document_type, display_name, required, expiry_source, validity_days, verified, source_note) VALUES
  ('cr-vic-protecting-children-training', 'VIC', 'protecting_children_training', 'Protecting Children Certificate (VIC Only)', true, 'no_expiry', NULL, false,
   'DRAFT — a Raw Talent/RT-tracked training-course completion certificate ("Protecting Children - Mandatory Reporting and other Obligations for the Early Childhood Sector"), confirmed against a real uploaded certificate (2026-09-09) — NOT Victoria''s government Working with Children Check card (see cr-vic-wwcc). The real certificate shows only a completion date, no printed expiry. Needs confirming whether Raw Talent or Victorian regulation requires this to be periodically retaken regardless.')
ON CONFLICT (state, document_type) DO NOTHING;

-- RAN (Responding to Risks of Harm, Abuse and Neglect) training
-- (2026-09-10) — named in Raw Talent's own internal QA SOP ("SOP:
-- Educator Profile Screening Process", Step 7), and confirmed against real
-- production data: 500+ real candidates hold this exact document
-- (overwhelmingly SA, a handful in VIC/QLD too — a genuinely national
-- training module, just delivered here via an SA-based provider).
-- verified=true since the expiry rule itself is directly read off the
-- certificate, not an assumption — 2 real certificates checked both print
-- an explicit "Expiry date: 31 December 2027".
-- state='SA' (2026-09-14, was 'ALL') — Joy confirmed RAN is only a REQUIRED
-- document for SA educators, not VIC or other states, even though holders
-- exist elsewhere too (see above). state='ALL' was wrongly flagging it as
-- a missing/required document for every candidate regardless of state —
-- e.g. it showed up as "Missing for VIC" on a real VIC candidate who has
-- no reason to hold it. Narrowing to state='SA' stops that false flag
-- everywhere else while still checking it properly for SA candidates who
-- do have one on file.
INSERT INTO compliance_requirements (id, state, document_type, display_name, required, expiry_source, validity_days, verified, source_note) VALUES
  ('cr-sa-ran-training', 'SA', 'ran_training', 'RAN Training Certificate (Responding to Risks of Harm, Abuse and Neglect)', true, 'printed_on_document', NULL, true,
   'Confirmed 2026-09-10 against 2 real Educators SA/Plink-issued certificates — both print an explicit "Expiry date: ..." directly, extracted the same way as WWCC/Blue Card/First Aid. Named in Raw Talent''s own internal QA SOP ("SOP: Educator Profile Screening Process", Step 7: RAN Training Certificate — "College Name is entered as: Plink"). Narrowed from state=ALL to state=SA on 2026-09-14 — see comment above.')
ON CONFLICT (state, document_type) DO NOTHING;

-- Qualification/Course of Study (2026-09-10) — expiry_source='no_expiry'
-- confirmed directly against real data, not assumed: queried
-- rt_candidates_cache for every real candidate with a "Qualification/Course
-- of Study" requirement attached, and every single one has RT's own
-- expiryDate set to the '9999-12-31' sentinel (same sentinel used elsewhere
-- in this codebase to mean "does not expire") — a childcare qualification
-- doesn't expire the way a police check or WWCC does.
INSERT INTO compliance_requirements (id, state, document_type, display_name, required, expiry_source, validity_days, verified, source_note) VALUES
  ('cr-all-qualification', 'ALL', 'qualification', 'Qualification/Course of Study', true, 'no_expiry', NULL, true,
   'Confirmed 2026-09-10 by sampling 8 real candidate certificates directly from rt_candidates_cache (Sage Institute of Education, Melbourne City Institute of Education, Partners in Training, CMC-Training At Work, Australian Catholic University, Elite College Australia, New Futures Training) and by directly querying every real candidate''s own RT expiryDate for this requirement (100% are the 9999-12-31 sentinel, confirming no_expiry). No expected-issuer check, deliberately — genuinely no single expected issuer across real samples (7 different RTOs/universities), same reasoning as the retracted Child Safety Training/PCC issuer checks.')
ON CONFLICT (state, document_type) DO NOTHING;

-- Passport/Birth Certificate/Citizenship (2026-09-10) — grounded in the
-- real "Compliance Documents – Passport" Article (Australian passport
-- current or expired within 2 years; foreign passport needs a valid visa
-- + VEVO check; Australian birth certificate if no passport available)
-- and 13 real candidate documents sampled from rt_candidates_cache.
-- expiry_source is nominal here ('printed_on_document') — the checker
-- (checkPassport in documentCheckerService.js) is fully bespoke, not built
-- on the shared expiring-document factory, because this one requirement
-- genuinely accepts 3 structurally different document types with 3
-- different expiry rules (a 2-year grace period for AU passports; no
-- expiry at all for a birth/citizenship certificate; and a foreign
-- passport, which can never resolve to a confident 'valid' from this
-- checker alone since verifying visa/work-rights needs a manual VEVO
-- check — confirmed 2026-09-10 that VEVO has no PUBLIC/self-service API;
-- a real programmatic "VEVO Business Service" does exist, but only via a
-- formal agreement with the Department of Home Affairs, not a self-serve
-- sign-up (confirmed via a real accredited vendor's own page: "CheckWorkRights
-- holds approved organisation access to the Department of Home Affairs
-- VEVO Business Service, limited by agreement with the Commonwealth").
INSERT INTO compliance_requirements (id, state, document_type, display_name, required, expiry_source, validity_days, verified, source_note) VALUES
  ('cr-all-passport', 'ALL', 'passport', 'Passport/Birth Certificate/Citizenship', true, 'printed_on_document', NULL, true,
   'Confirmed 2026-09-10 against the real "Compliance Documents – Passport" Article and 13 real candidate documents sampled directly from rt_candidates_cache: 5 real passport bio pages (4 Australian, 1 Colombian — MRZ decoded correctly on all 5, cross-checked against RT''s own recorded expiryDate on the Colombian sample), 2 real Australian birth certificates (one genuinely mirror-reversed by whatever scanned it — an honest OCR limitation), and 2 real Australian Citizenship certificates. Also found, via the same real sample, a genuine data-quality problem this checker now catches: driver''s licences and visa grant-notification letters uploaded under this requirement instead of an actual passport/birth cert/citizenship document. Foreign-passport VEVO check: no public/self-service API exists (Home Affairs'' free VEVO-for-organisations tier is manual, one-at-a-time); a real programmatic "VEVO Business Service" exists but requires a formal Commonwealth agreement, same as the accredited vendors (IDV Pacific, CheckWorkRights) Raw Talent could instead pay for bulk/API access.')
ON CONFLICT (state, document_type) DO NOTHING;

-- Phase 1 correction take 2 (2026-09-10) — grounded in real, first-party
-- source material Joy provided directly: three HeartBeat Articles ("Working
-- with Children Check (WWCC) — RawTalent Requirements", "Compliance
-- Documents – SA Working With Children Check (WwCC)", "Compliance Documents
-- – VIC Working With Children Check (WwCC)") plus Raw Talent's own internal
-- QA SOP ("SOP: Educator Profile Screening Process"). Each UPDATE is
-- guarded on verified=false so a human edit made through the Compliance
-- Rules UI in the meantime is never silently overwritten by this file
-- re-running on a later deploy.
--
-- cr-vic-protecting-children-training: the real certificate text itself
-- states "This certificate is valid for 12 months from the date of
-- completion" — missed in the original Phase 1 pass because the
-- type-confirmation and the expiry logic were assessed as two separate
-- questions and only the former was checked against the real document at
-- the time. The SOP's own Step 7 checklist ("Protecting Children
-- Certificate... Expiry Date is correct") independently confirms RT
-- expects a real expiry to be tracked here, not "no_expiry". Found while
-- checking a real candidate's real documents (2026-09-10) — her PCC now
-- correctly computes as expired instead of being silently treated as
-- having no expiry at all.
UPDATE compliance_requirements
SET expiry_source = 'computed', validity_days = 365, verified = true,
    source_note = 'Confirmed 2026-09-10 — the certificate itself states "This certificate is valid for 12 months from the date of completion" (verified against a real uploaded certificate), corroborated by Raw Talent''s own internal QA SOP ("SOP: Educator Profile Screening Process", Step 7: Protecting Children Certificate — "Expiry Date is correct"). Computed from the certificate''s own completion date, not a separately printed expiry.'
WHERE id = 'cr-vic-protecting-children-training' AND verified = false;

-- cr-vic-wwcc: the real "Compliance Documents – VIC Working With Children
-- Check (WwCC)" Article states plainly "Card is valid for 5 years" — the
-- exact uncertainty the original DRAFT note was flagging (fixed term vs.
-- ongoing monitoring) is resolved by this source. Stays
-- expiry_source='printed_on_document' (the real card prints its own
-- expiry; this validity_days is retained as documented reference/fallback
-- context, not the primary extraction method for this row).
UPDATE compliance_requirements
SET validity_days = 1825, verified = true,
    source_note = 'Confirmed 2026-09-10 — "Compliance Documents – VIC Working With Children Check (WwCC)" Article: "Card is valid for 5 years." Applied for via workingwithchildren.vic.gov.au (Employee Check); validated via the real VIC government status checker at service.vic.gov.au/services/working-with-children-check-status-checker/home — that live cross-check stays a manual staff step, not something this automated OCR-based checker can perform.'
WHERE id = 'cr-vic-wwcc' AND verified = false;

-- cr-sa-wwcc: the real "Compliance Documents – SA Working With Children
-- Check (WwCC)" Article states "Once approved, the WWCC is valid for five
-- years and is continuously monitored" — also resolves the original DRAFT
-- note's uncertainty. Same official name correction as the general WWCC
-- Article: SA's real screening name is "DHS Screening (Child Related
-- Employment)", not literally "WWCC" — RT's own requirementName still
-- calls it "Working with Children's Check (SA)" regardless, which is why
-- the internal document_type stays 'wwcc' for state-resolution purposes.
UPDATE compliance_requirements
SET validity_days = 1825, verified = true,
    display_name = 'DHS Screening / Working with Children Check (SA)',
    source_note = 'Confirmed 2026-09-10 — "Compliance Documents – SA Working With Children Check (WwCC)" Article: "Once approved, the WWCC is valid for five years and is continuously monitored." Officially a DHS Screening Unit "Child Related Employment" clearance, not literally called a WWCC by SA — RT''s own requirementName still says "Working with Children''s Check (SA)" though. Raw Talent only accepts the "Paid Employment" application type (not Volunteer or Tertiary Student) — a Tertiary Student screening must be upgraded before starting work. Interstate WWCC cards do NOT satisfy SA''s own requirement.'
WHERE id = 'cr-sa-wwcc' AND verified = false;

-- cr-act-wwvp: real name correction — the general WWCC Article names ACT's
-- actual scheme "Working with Children Registration (WWCR)" issued by
-- Access Canberra, not "Working with Vulnerable People" as originally
-- guessed. Exact validity period still not given in the source provided,
-- so this stays unverified/DRAFT — only the name and note are corrected.
UPDATE compliance_requirements
SET display_name = 'Working with Children Registration (WWCR) (ACT)',
    source_note = 'DRAFT — real name correction 2026-09-10 per "Working with Children Check (WWCC) — RawTalent Requirements" Article: ACT''s actual scheme is "Working with Children Registration (WWCR)", issued by Access Canberra (not "Working with Vulnerable People" as this row originally guessed). Exact validity period still not confirmed by the source available — needs the current Access Canberra WWCR requirements to set validity_days with confidence.'
WHERE id = 'cr-act-wwvp' AND verified = false;

-- cr-qld-blue-card: the general WWCC Article confirms a Blue Card "Has an
-- expiry date — must be kept current" but doesn't give the exact period —
-- stays DRAFT/unverified, note updated to reflect this source rather than
-- claiming a specific figure that isn't actually confirmed.
UPDATE compliance_requirements
SET source_note = 'DRAFT — "Working with Children Check (WWCC) — RawTalent Requirements" Article (2026-09-10) confirms a Blue Card "Has an expiry date — must be kept current" but doesn''t state the exact period. Historically commonly cited around 3 years; needs confirming against Blue Card Services'' current requirements before a specific validity_days figure is set.'
WHERE id = 'cr-qld-blue-card' AND verified = false;

-- cr-all-first-aid: the real "Compliance Documents – First Aid" Article
-- resolves the exact uncertainty this row's original DRAFT note was
-- flagging — "Certificate is valid for 3 years; CPR component must be
-- renewed annually" confirms the 3-year figure directly (matching what was
-- only a guess before). The CPR-vs-full-certificate distinction still
-- isn't separately tracked here — Raw Talent's own internal QA SOP ("SOP:
-- Educator Profile Screening Process", Step 7: First Aid) only checks a
-- single "Expiry Date is correct" against the certificate, with no mention
-- of tracking the CPR sub-component's own earlier expiry separately, so
-- expiry_source stays 'printed_on_document' (the real certificate's own
-- printed expiry is authoritative) rather than trying to compute or
-- distinguish a separate CPR-only date this codebase has no real evidence
-- Raw Talent actually wants tracked. Accepted course codes (HLTAID
-- 003/004/011/012) were already covered correctly by the existing
-- FIRST_AID_TYPE_PATTERN before this Article — confirmed, not a bug found.
UPDATE compliance_requirements
SET validity_days = 1095, verified = true,
    source_note = 'Confirmed 2026-09-10 — "Compliance Documents – First Aid" Article: "Validity: Certificate is valid for 3 years; CPR component must be renewed annually." Approved course codes: HLTAID012 (Provide First Aid in an Education and Care Setting), HLTAID011 (Provide First Aid), and the older HLTAID003/004 — all already matched by the existing hltaid0\d\d pattern. The CPR-only annual sub-component is NOT separately tracked here — Raw Talent''s own internal QA SOP checks a single certificate expiry date, not a distinct CPR-component date.'
WHERE id = 'cr-all-first-aid' AND verified = false;

-- Local mirror of RT's Candidates report — RT's API has no server-side name
-- search and no "updated since" field (only createdDate), so the only way
-- to know what changed on an EXISTING candidate is a full re-fetch. This
-- table exists purely to make the Candidates list/search fast (a live full
-- fetch is ~25k records, ~60s+) — it is NEVER the source of truth for a
-- specific candidate's actual current documents. Opening one candidate
-- (Candidate detail, Document Checker) always re-fetches that one record
-- live from RT regardless of how stale this table is, so compliance
-- accuracy is never affected by sync staleness — only browsing/search
-- speed is. Refreshed by a full nightly re-sync (services/
-- rtCandidatesSyncService.js), replacing the whole table's contents in one
-- transaction so a reader never sees a half-old-half-new mix.
CREATE TABLE IF NOT EXISTS rt_candidates_cache (
  user_id BIGINT PRIMARY KEY,
  first_name TEXT,
  last_name TEXT,
  email CITEXT,
  contact_no TEXT,
  is_active BOOLEAN,
  is_deleted BOOLEAN,
  status INTEGER,
  suburb TEXT,
  created_date TIMESTAMPTZ,
  expiring_docs_count INTEGER NOT NULL DEFAULT 0,
  raw JSONB NOT NULL, -- the full RT candidate record, exact same shape RT's own API returns (addresses/qualifications/availableCandidateList/attachedRequirements all nested inside) — so callers can't tell whether a list came from here or a live fetch
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rt_candidates_cache_name_trgm ON rt_candidates_cache USING gin ((coalesce(first_name,'') || ' ' || coalesce(last_name,'')) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_rt_candidates_cache_email_trgm ON rt_candidates_cache USING gin (email gin_trgm_ops);
-- Digits-only so a search for "0421 413 425" or "+61421413425" matches a
-- phone stored as either, without the caller having to normalise anything.
CREATE INDEX IF NOT EXISTS idx_rt_candidates_cache_phone_trgm ON rt_candidates_cache USING gin ((regexp_replace(coalesce(contact_no,''), '[^0-9]', '', 'g')) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_rt_candidates_cache_active ON rt_candidates_cache(is_active);
CREATE INDEX IF NOT EXISTS idx_rt_candidates_cache_synced_at ON rt_candidates_cache(synced_at);

-- Singleton row (id is always 1) tracking the sync job itself — lets the
-- admin UI show "last synced X ago" / "sync failed: ..." and stops two
-- syncs (the nightly schedule and a manual "Sync Now") from ever running
-- at the same time and racing each other.
CREATE TABLE IF NOT EXISTS rt_candidates_sync_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'idle', -- 'idle' | 'running' | 'success' | 'failed'
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  candidate_count INTEGER,
  duration_ms INTEGER,
  error_message TEXT,
  triggered_by TEXT, -- 'schedule' or the super_admin's email for a manual Sync Now
  CONSTRAINT rt_candidates_sync_state_singleton CHECK (id = 1)
);
INSERT INTO rt_candidates_sync_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Saved, named educator outreach lists (Decision Area 1, 2026-08-22) —
-- LIST-BUILDING ONLY. HeartBeat has no send capability yet (Joy, on the
-- meeting recording: "the heartbeat is not yet built to send outreach").
-- Deliberately no sent_at/message/template/approval columns — that
-- contract isn't designed yet; add an approval-status column here when the
-- send feature is actually built (the meeting's own rule: a send to more
-- than one educator needs admin-tier approval first).
CREATE TABLE IF NOT EXISTS educator_outreach_lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  purpose TEXT,
  source_pod_id TEXT,
  source_segment TEXT,
  created_by CITEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outreach_lists_created_by ON educator_outreach_lists(created_by);

-- Snapshot, not a live join — rt_candidates_cache is fully replaced every
-- nightly sync, so storing only user_id would silently shrink an
-- already-built list as RT records disappear/change. name/email/contact/
-- segment are frozen at build time. The ON DELETE CASCADE here is a
-- deliberate, commented exception to this app's usual "no FKs" convention
-- (see schema.sql's header note) — this is an owned child table where
-- cascade delete is the actual point.
CREATE TABLE IF NOT EXISTS educator_outreach_list_members (
  list_id TEXT NOT NULL REFERENCES educator_outreach_lists(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL,
  name TEXT,
  email CITEXT,
  contact_no TEXT,
  suburb TEXT,
  segment TEXT,
  added_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (list_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_sync_review_unresolved ON calendar_sync_review_queue(resolved) WHERE resolved = false;

-- Tasks (2026-08-23) — replaces ClickUp for internal task tracking.
-- Visible to EVERY signed-in user regardless of role (built into
-- public/index.html, not admin.html — role `user` has no admin panel
-- access at all). Deliberately simple: a fixed department list, a fixed
-- 5-value status set, and user-addable classifications *within* a
-- department — matching the explicit "don't make this harder than it
-- needs to be" instruction, rather than ClickUp's fully custom
-- lists/statuses/fields. No FKs, per this file's header convention.
CREATE TABLE IF NOT EXISTS task_departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  icon TEXT,
  sort_order INTEGER DEFAULT 0
);
INSERT INTO task_departments (id, name, color, icon, sort_order) VALUES
  ('bookings', 'Bookings', '#2563eb', '📅', 1),
  ('onboarding', 'Onboarding', '#15803d', '🧑‍🎓', 2),
  ('app_dev', 'App Development', '#7c3aed', '💻', 3),
  ('management', 'Management', '#b45309', '📊', 4),
  ('quality', 'Quality', '#0d9488', '🔍', 6),
  -- Anything logged under this department is an escalation, not a regular
  -- task (2026-08-24) — the 🚨 icon/red colour and the note in the
  -- frontend's "What do these mean?" legend both exist to make that
  -- obvious at a glance, not just in this comment.
  ('workforce_partners', 'Workforce Partners', '#dc2626', '🚨', 7),
  -- Payroll (Joy, 2026-09-11) — a real confidentiality boundary, not just
  -- board declutter: routes/tasks.js's canAccessDepartment gates this one
  -- to the fixed payroll pool (isFinalApprover — Sophia/Joy) regardless of
  -- role, and the per-task sub-resources + the notification bell are gated
  -- to match. Sorted last.
  ('payroll', 'Payroll', '#4338ca', '💵', 8)
ON CONFLICT (id) DO NOTHING;
-- Marketing replaced by HeartBeat and Email - Customer.io (Joy, 2026-11-06). No task
-- or user used Marketing. Inserted/removed here so every boot ends in the same state.
DELETE FROM task_departments WHERE id = 'marketing' AND NOT EXISTS (SELECT 1 FROM tasks WHERE department_id = 'marketing');
INSERT INTO task_departments (id, name, color, icon, sort_order) VALUES
  ('heartbeat', 'HeartBeat', '#0284c7', '💙', 5),
  ('email_cio', 'Email - Customer.io', '#db2777', '✉️', 6)
ON CONFLICT (id) DO NOTHING;
UPDATE task_departments SET sort_order = 7 WHERE id = 'quality' AND sort_order = 6;
UPDATE task_departments SET sort_order = 8 WHERE id = 'workforce_partners' AND sort_order = 7;
UPDATE task_departments SET sort_order = 9 WHERE id = 'payroll' AND sort_order = 8;
-- Dropping "Team" from the original 5 names (2026-08-24) — CREATE ... IF
-- NOT EXISTS/ON CONFLICT DO NOTHING above won't rename a department that
-- already exists in a database from before this change, so these UPDATEs
-- (idempotent, safe to run every boot) cover that case explicitly.
UPDATE task_departments SET name = 'Bookings' WHERE id = 'bookings' AND name = 'Bookings Team';
UPDATE task_departments SET name = 'Onboarding' WHERE id = 'onboarding' AND name = 'Onboarding Team';
UPDATE task_departments SET name = 'App Development' WHERE id = 'app_dev' AND name = 'App Development Team';
UPDATE task_departments SET name = 'Management' WHERE id = 'management' AND name = 'Management Team';
UPDATE task_departments SET name = 'Marketing' WHERE id = 'marketing' AND name = 'Marketing Team';

-- User-addable sub-categories within a department (e.g. "Bookings" ->
-- "Follow-ups", "Rosters"). Not seeded — starts empty per department, grows
-- as people add what they actually need.
CREATE TABLE IF NOT EXISTS task_classifications (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by CITEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_classifications_department ON task_classifications(department_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  classification_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'to_do', -- 'requested_bookings' | 'to_do' | 'in_progress' | 'in_review' | 'done' — 'blocked' removed 2026-08-24, see the UPDATE below. 'requested_bookings' is Bookings-department-only (routes/tasks.js's validateStatusForDepartment), not enforced at the DB level
  priority TEXT NOT NULL DEFAULT 'normal', -- 'low' | 'normal' | 'high' | 'urgent'
  assigned_to CITEXT, -- users.email; null = unassigned
  due_date DATE,
  created_by CITEXT NOT NULL,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  completed_at TIMESTAMPTZ,
  -- Anyone @tagged in the description (recomputed on every save, unlike
  -- task_notes.mentioned_emails which freezes at note creation — a
  -- description is a mutable field, not a running log) — lets the
  -- notification bell alert them, same mechanism as note mentions.
  mentioned_emails JSONB DEFAULT '[]'
);
-- CREATE TABLE ... IF NOT EXISTS won't add this column to an already-
-- existing tasks table (e.g. an environment that ran this migration
-- before mentioned_emails was added) — the ALTER below covers that case.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS mentioned_emails JSONB DEFAULT '[]';
-- The RT educator/centre a task is actually about (2026-08-23) — matched
-- from the title's name+phone by services/taskPersonMatchService.js and
-- confirmed/picked by the user before saving (see routes/tasks.js). Name/
-- phone are frozen at link time (RT data can change; this is "who this
-- task was about", not a live join) — user_id is what makes the
-- candidate name clickable through to their real backoffice profile.
-- No FK, per this file's header convention, and rt_candidates_cache's
-- user_id isn't a Postgres FK target here anyway (it's a synced mirror
-- table, wiped and rebuilt on data changes elsewhere already).
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_candidate_id BIGINT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_candidate_name TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_candidate_phone TEXT;
-- Client/centre match — informational only (no confirmed backoffice URL
-- for a client profile the way candidateDetails was given, so nothing to
-- link to yet; see taskPersonMatchService.js's clientResult()).
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_client_name TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_client_phone TEXT;
-- Multiple assignees (2026-08-24) — replaces the single `assigned_to`
-- column for everything the app reads/writes going forward. `assigned_to`
-- itself is left in place rather than dropped (non-destructive migration,
-- matching this file's general style), just no longer written to.
-- assigned_to_migrated is a one-time-backfill guard, NOT a live "is this
-- in sync" flag — using `assigned_to_emails = '[]'` as the guard instead
-- would have re-run the backfill every time someone unassigned everyone
-- from a task that still had a stale legacy assigned_to value, silently
-- re-assigning them.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_to_emails JSONB DEFAULT '[]';
-- FIX 10 Nov 2026: these backfills ran on EVERY boot for any row still flagged
-- migrated=false — and new rows defaulted to false — so every deploy/restart wiped the
-- assignees / linked educators / linked centres / owners of everything created since the
-- previous boot (no history row, since it bypassed the app). Now: new rows default to
-- migrated=true, and the backfill only ever FILLS an empty value from a legacy one —
-- it can never overwrite or clear a live value.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_to_migrated BOOLEAN DEFAULT true;
ALTER TABLE tasks ALTER COLUMN assigned_to_migrated SET DEFAULT true;
UPDATE tasks SET
  assigned_to_emails = CASE WHEN assigned_to IS NOT NULL AND COALESCE(assigned_to_emails, '[]'::jsonb) = '[]'::jsonb
    THEN jsonb_build_array(LOWER(assigned_to::text)) ELSE COALESCE(assigned_to_emails, '[]'::jsonb) END,
  assigned_to_migrated = true
WHERE assigned_to_migrated = false;
-- Multiple linked educators (2026-08-26) — a centre often requests
-- several educators for the same booking at once. Same non-destructive
-- pattern as assigned_to_emails above: linked_candidate_id/name/phone are
-- frozen in place, not dropped, just no longer written to; a dedicated
-- migrated guard (not "linked_candidates = '[]'") since an empty array is
-- a legitimate live state (a task can genuinely have zero linked
-- educators) and must not re-trigger the backfill. Client/centre linking
-- stays singular on purpose — a task is about one centre requesting
-- possibly-several educators, not several centres.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_candidates JSONB DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_candidates_migrated BOOLEAN DEFAULT true;
ALTER TABLE tasks ALTER COLUMN linked_candidates_migrated SET DEFAULT true;
UPDATE tasks SET
  linked_candidates = CASE WHEN linked_candidate_id IS NOT NULL AND COALESCE(linked_candidates, '[]'::jsonb) = '[]'::jsonb
    THEN jsonb_build_array(jsonb_build_object('userId', linked_candidate_id, 'name', linked_candidate_name, 'phone', linked_candidate_phone))
    ELSE COALESCE(linked_candidates, '[]'::jsonb) END,
  linked_candidates_migrated = true
WHERE linked_candidates_migrated = false;
-- Multiple linked centres (2026-09-17) — reverses the "stays singular on
-- purpose" decision in linked_candidates' own comment above. Joy noticed
-- Linked Educators had a real search-and-pick UI (this same 2026-08-26
-- change) while Linked Clients never got the equivalent — matchPersonOrCentre
-- (services/taskPersonMatchService.js) was already returning centre matches
-- from the title, the UI just never let you add MORE than the one the
-- title happened to auto-match, or search for one independently the way
-- Linked Educators' own "+ Add" box already could. Same non-destructive
-- pattern: linked_client_name/phone stay in place, just no longer written
-- to. Migrated rows carry name/phone only (no centreKey — the old columns
-- never captured one), so they stay "informational only, no link back to
-- RT" same as linked_client_name's own comment always said; every centre
-- added going forward carries a real centreKey via taskPersonMatchService's
-- clientResult().
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_centres JSONB DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_centres_migrated BOOLEAN DEFAULT true;
ALTER TABLE tasks ALTER COLUMN linked_centres_migrated SET DEFAULT true;
UPDATE tasks SET
  linked_centres = CASE WHEN linked_client_name IS NOT NULL AND COALESCE(linked_centres, '[]'::jsonb) = '[]'::jsonb
    THEN jsonb_build_array(jsonb_build_object('centreKey', NULL, 'name', linked_client_name, 'phone', linked_client_phone))
    ELSE COALESCE(linked_centres, '[]'::jsonb) END,
  linked_centres_migrated = true
WHERE linked_centres_migrated = false;
CREATE INDEX IF NOT EXISTS idx_tasks_department ON tasks(department_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to_emails ON tasks USING gin(assigned_to_emails);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
-- 'blocked' status removed 2026-08-24 — reassigned to 'to_do' rather than
-- left in place, since TASK_STATUS_ORDER in index.html no longer has a
-- column for it and a task stuck on a status nothing renders would
-- otherwise just vanish from the board. Idempotent — a no-op once run.
UPDATE tasks SET status = 'to_do' WHERE status = 'blocked';

-- Audit trail for assignee changes (2026-09-07) — Joy reported tasks
-- appearing "Unassigned" that she believed had someone on them, and there
-- was no way to check what actually happened or recover a prior value
-- (routes/tasks.js's PUT /:id is a full-column overwrite of assigned_to_
-- emails, same as every other field on this table). This doesn't change
-- that overwrite behaviour — the picker in the Edit Task modal is still
-- the source of truth for what a save writes — it just means every actual
-- change is now logged with who made it and what it was before/after, so a
-- real wipe (accidental empty-save, a future bug, etc.) is traceable and
-- reversible going forward, instead of silently unrecoverable like the
-- ones already lost before this table existed.
CREATE TABLE IF NOT EXISTS task_assignee_history (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  previous_assignees JSONB NOT NULL DEFAULT '[]',
  new_assignees JSONB NOT NULL DEFAULT '[]',
  changed_by CITEXT NOT NULL,
  changed_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_assignee_history_task ON task_assignee_history(task_id, changed_at DESC);

-- Free-form notes on a task, ClickUp-style — a task can have many. Records
-- who wrote it and when (created_at is UTC; the frontend renders it in
-- Melbourne time, same convention as everywhere else in this codebase —
-- see MELBOURNE_TZ in routes/calls.js). mentioned_emails captures anyone
-- @tagged in the note body so the notification bell can alert them.
CREATE TABLE IF NOT EXISTS task_notes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  body TEXT NOT NULL,
  author_email CITEXT NOT NULL,
  author_name TEXT,
  mentioned_emails JSONB DEFAULT '[]',
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_notes_task ON task_notes(task_id);
-- Edit/delete support (2026-08-26) — edited_at/edited_by/edited_by_name
-- stay NULL for a note that's never been touched since creation; set
-- together the moment someone edits it, so the UI can show "edited by X"
-- without a separate boolean. Deleting a note is a hard DELETE (no
-- soft-delete/audit row) — see routes/tasks.js's ownership check for who
-- may edit/delete (the author, or an admin/super_admin).
ALTER TABLE task_notes ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE task_notes ADD COLUMN IF NOT EXISTS edited_by CITEXT;
ALTER TABLE task_notes ADD COLUMN IF NOT EXISTS edited_by_name TEXT;

-- Attachments (2026-08-26) — a separate list, not embedded inline in the
-- description/note text (both stay plain TEXT, no rich-text rewrite),
-- mirroring how Announcements/Idea images already work in this codebase.
-- note_id NULL means the attachment belongs to the task's description;
-- a real task_notes.id means it belongs to that specific note. No FK on
-- note_id (a note can be deleted independently; an orphaned attachment
-- row is harmless and just stops showing up once its note is gone, same
-- "no FK, per this file's header convention" reasoning as linked_candidates).
CREATE TABLE IF NOT EXISTS task_attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  note_id TEXT,
  filename TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  filesize INTEGER,
  storage_path TEXT,
  uploaded_by CITEXT NOT NULL,
  uploaded_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_attachments_task ON task_attachments(task_id);
CREATE INDEX IF NOT EXISTS idx_task_attachments_note ON task_attachments(note_id);

-- Short "Copy Link" codes for Tasks (routes/tasks.js POST /:id/short-link,
-- server.js GET /t/:code) — a bare task UUID pasted into Slack/chat is
-- long and visually noisy; one random code is generated per task (reused
-- on every later Copy Link click for that same task, not regenerated) and
-- resolves back to the real ?tab=tasks&task=<uuid> deep link.
CREATE TABLE IF NOT EXISTS task_short_links (
  code TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
-- UNIQUE, not just an index — two Copy Link clicks racing (two tabs,
-- roughly the same instant) must not be able to both pass the "does this
-- task already have a code" check and each insert their own, leaving one
-- task with two different live short links. The route below relies on
-- this actually being enforced at the DB level, not just checked first.
-- (Named distinctly from an earlier non-unique idx_task_short_links_task
-- this session briefly created locally — CREATE INDEX IF NOT EXISTS
-- would silently keep that plain one forever rather than upgrade it.)
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_short_links_task_unique ON task_short_links(task_id);

-- Personal access tokens for the MCP server (routes/mcp.js) — lets a
-- user connect HeartBeat as a Custom Connector in Claude. Deliberately
-- separate from the session-cookie/Passport login the rest of the app
-- uses; an MCP client is a server-to-server caller, not a browser.
-- token_hash is SHA-256 (not bcrypt) — the token itself is a random
-- 256-bit value, not a human-chosen password, so it doesn't need slow
-- hashing to resist brute force; a fast hash is standard practice for
-- high-entropy API tokens and matters here since every tool call
-- re-verifies the token. token_prefix (first 8 chars of the raw token)
-- is stored in the clear purely so a user can tell their own tokens
-- apart in a list without the real value ever being shown again after
-- creation.
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  user_email CITEXT NOT NULL,
  label TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user_email ON mcp_tokens(user_email);

-- Claude's "Add Custom Connector" flow doesn't just take a URL + a
-- manually-pasted token — it does real OAuth 2.1 against the server's
-- origin (discovery, Dynamic Client Registration, an /authorize consent
-- screen, then a /token exchange), per the MCP Authorization spec.
-- Discovered 2026-08-28: the original bearer-token-only design 404'd
-- when Claude's client hit GET /authorize, which didn't exist. Clients
-- register themselves once (RFC 7591) and are public/PKCE-only (no
-- client_secret — an MCP client like Claude can't keep one secret), so
-- redirect_uris is the only thing worth persisting per client; there's
-- nothing sensitive in this table. Authorization codes are single-use
-- and live ~2 minutes, so they stay an in-memory map in routes/mcp.js
-- rather than a table — a code dying on a mid-flight redeploy just means
-- retrying the "Connect" click once, not a real outage.
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Read-only calendar subscription feed (services/leadCalendarSyncService.js
-- buildIcsFeed/routes/calendarSync.js's /feed/:token) — built 2026-09-03
-- after both the OAuth Connect flow (a generic Google 500 with no
-- reachable cause) and the service-account mode (blocked by a GCP org
-- policy disabling service-account key creation) hit walls needing access
-- nobody could confirm holding. Each partner subscribes to their own
-- private .ics URL directly from their Google Calendar's own "Add
-- calendar → From URL" — no Google Cloud project, OAuth, or service
-- account involved on our end at all. One-way (HeartBeat → their
-- calendar) and refreshed periodically by Google (not live), the
-- trade-off for needing zero Google-side configuration. token is a
-- random 192-bit value, not derived from anything guessable — knowing it
-- is what authorizes the request, the same trust model as a private
-- RSS/ics link anywhere else; it identifies a partner_label, never a
-- specific user account.
CREATE TABLE IF NOT EXISTS calendar_feed_tokens (
  partner_label TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- ACECQA approved qualifications list (2026-09-10) — a local snapshot of
-- ACECQA's real public "NQF approved qualifications list"
-- (acecqa.gov.au/qualifications/nqf-approved), used by checkQualification
-- (documentCheckerService.js) to cross-check a candidate's OCR-extracted
-- training-package code (e.g. "CHC50113") against the real, current
-- government-approved list — not just confirming a document LOOKS like a
-- qualification certificate (the existing type-pattern check), but that
-- the specific qualification named on it is genuinely ACECQA-approved.
--
-- Deliberately a periodically-refreshed SNAPSHOT, not a live lookup — no
-- automatable path exists to the live site. Confirmed directly 2026-09-10:
-- the site's own search/export routes (Drupal Views, no auth needed) are
-- real and genuinely useful, but sit behind Cloudflare's JS challenge —
-- a plain server-side request gets a 403 "Just a moment..." page, not
-- real data. The export flow ALSO only works via a real browser (it's a
-- two-step async batch job — trigger the export, then a second request
-- fetches the generated file), so even a scripted approach would need a
-- full headless browser to solve Cloudflare's challenge, which this
-- codebase deliberately doesn't take on as a dependency (real complexity
-- and fragility for a list that doesn't change often, not worth it here).
-- The one genuine gap found: once an export is actually triggered by a
-- real browser, the resulting static file itself
-- (/sites/default/files/views_data_export/.../qualification-export.csv)
-- is NOT behind the same Cloudflare protection and fetches fine
-- server-side — so refreshing this table is a real, if manual, two-step
-- process (trigger the export via a real browser, then re-import the
-- resulting CSV), not something that needs re-scraping by hand. See
-- scripts/refreshAcecqaQualifications.js for the full refresh process and
-- the import logic itself. This table is NOT auto-seeded on boot the way
-- compliance_requirements is (1,345 rows doesn't belong inline in this
-- file) — a fresh environment should run that script once, pointed at
-- db/seeds/acecqa-qualifications-2026-09-10.csv (the real full export
-- this table was first seeded from) as a reasonable starting point until
-- someone does a real refresh.
CREATE TABLE IF NOT EXISTS acecqa_approved_qualifications (
  id SERIAL PRIMARY KEY,
  qualification_level TEXT, -- 'ECT' | 'Diploma' | 'Certificate III' | 'Suitably qualified person' | etc. — ACECQA's own free-text level label, not normalised
  awarding_institution TEXT,
  qualification_name TEXT NOT NULL,
  qualification_code TEXT, -- e.g. 'CHC50113' — the real training-package code; many older/university entries have none at all (see documentCheckerService.js's own fallback-to-name-matching note)
  date_awarded TEXT, -- ACECQA's own free-text validity window (e.g. "Any date prior to 21 January 2023") — not a real date column, deliberately: several real values are ranges/conditions, not a single date
  where_approved TEXT,
  awarding_institution_country TEXT,
  important_information TEXT
);
CREATE INDEX IF NOT EXISTS idx_acecqa_qual_code ON acecqa_approved_qualifications ((upper(qualification_code)));
CREATE INDEX IF NOT EXISTS idx_acecqa_qual_name_trgm ON acecqa_approved_qualifications USING gin (qualification_name gin_trgm_ops);

-- Tracks when the snapshot above was last refreshed, and how many rows it
-- held — surfaced in the Document Checker so a reviewer can see how stale
-- the ACECQA cross-check is, the same "don't hide staleness" principle as
-- REQUIREMENT_CACHE_TTL_MS's own comment in documentCheckerService.js.
CREATE TABLE IF NOT EXISTS acecqa_sync_log (
  id SERIAL PRIMARY KEY,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  row_count INTEGER NOT NULL
);

-- Singleton run-state row for the automated live sync (services/
-- acecqaSyncService.js, 2026-09-12) — same shape and same purpose as
-- rt_candidates_sync_state above: lets a scheduled run and a manual "Sync
-- Now" guard against racing each other, and lets the admin UI show
-- running/success/failed instead of just the historical log. acecqa_sync_log
-- above stays exactly as-is (documentCheckerService.js already reads it
-- directly for its own "how stale is this" messaging) — this is additive,
-- not a replacement.
CREATE TABLE IF NOT EXISTS acecqa_sync_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'idle', -- 'idle' | 'running' | 'success' | 'failed'
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  row_count INTEGER,
  duration_ms INTEGER,
  error_message TEXT,
  triggered_by TEXT, -- 'schedule' or the super_admin's email for a manual Sync Now
  CONSTRAINT acecqa_sync_state_singleton CHECK (id = 1)
);
INSERT INTO acecqa_sync_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- First Shift Completion follow-ups (Liam/Sophia, 2 and 4 Sep): after an
-- educator's first completed shift, someone calls the centre for feedback and
-- offers to add the educator to the centre's favourites. The list of first
-- shifts is derived live from RT bookings; this table only holds what a person
-- has done about each one (a row appears the first time someone acts on it).
-- educator_user_id is RT's userId as text, same key as rt_candidates_cache.
CREATE TABLE IF NOT EXISTS first_shift_followups (
  educator_user_id TEXT PRIMARY KEY,
  first_shift_booking_id TEXT,
  first_shift_date DATE,
  centre_name TEXT,
  status TEXT NOT NULL DEFAULT 'to_call', -- 'to_call' | 'called' | 'no_answer' | 'done'
  assigned_to_email CITEXT,
  centre_feedback TEXT,                   -- 'positive' | 'neutral' | 'negative'
  added_to_favourites BOOLEAN DEFAULT false,
  notes TEXT,
  updated_by CITEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Educators tagged to a LEAD (Liam, 4 Sep HeartBeat mobile demo: "add a field to
-- show educators tagged to a lead" so a partner can show a centre manager how to
-- book the specific educators who already work there through other agencies).
-- Same idea as centre_educator_relationships, but a lead has no RT centre yet,
-- so it keys on the lead. candidate_user_id is RT's userId as text
-- (rt_candidates_cache.user_id). Deliberately NOT a claim that the educator
-- worked there through Raw Talent — it's market intelligence, like 'known to
-- centre' on a centre.
CREATE TABLE IF NOT EXISTS lead_educators (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  candidate_user_id TEXT NOT NULL,
  note TEXT,
  created_by CITEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (lead_id, candidate_user_id)
);
CREATE INDEX IF NOT EXISTS idx_lead_educators_lead ON lead_educators(lead_id);
-- Liam, 19/22 Nov 2026: when the educator last worked at this centre and how often
-- (through other agencies, so a partner picks it; RT can't know).
-- (Moved 30 Nov 2026: these now live on the lead itself, asked of the educator when the
-- lead is added or washed. Columns left in place, unused.)
ALTER TABLE lead_educators ADD COLUMN IF NOT EXISTS last_worked TEXT;
ALTER TABLE lead_educators ADD COLUMN IF NOT EXISTS work_frequency TEXT;
-- Liam, 22 Nov 2026: when the educator last worked at the centre and how often, as picks
-- (they never remember exact dates). Replaces the free-text "Number of Shifts".
ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_worked TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS work_frequency TEXT;

-- QR Code Educator Recruitment (Liam, 13 Oct 2026): educators who scan the
-- recruitment poster QR code in a childcare centre and fill in the landing
-- page form. They may already know that centre, so they are priority
-- onboarding candidates. centre_name_entered is what they typed; centre_key is
-- HeartBeat's best match to a real RT centre (null if none). rt_user_id is
-- filled once they can be matched to an RT educator by email or phone.
-- Pay-rate and bonus fields are recorded by the consultant during onboarding.
-- Phase 1 only: activation / first-shift triggers come later (need RT events).
CREATE TABLE IF NOT EXISTS qr_referrals (
  id SERIAL PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT,
  email CITEXT,
  phone TEXT,
  suburb TEXT,
  state TEXT,
  qualification TEXT,
  centre_name_entered TEXT NOT NULL,
  centre_key TEXT,
  current_agency TEXT,
  status TEXT NOT NULL DEFAULT 'new',          -- new | contacted | onboarding | active | not_proceeding
  assigned_to_email CITEXT,
  current_agency_rate NUMERIC(6,2),
  offered_rate NUMERIC(6,2),
  bonus_eligible BOOLEAN,
  notes TEXT,
  rt_user_id TEXT,
  submitted_ip TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_qr_referrals_created ON qr_referrals(created_at);
CREATE INDEX IF NOT EXISTS idx_qr_referrals_email ON qr_referrals(email);

-- Every attempt to the public QR form endpoint (Joy, 4 Nov), including refused
-- ones, so a failed test shows why. Never stores the key itself: only whether
-- one was sent, plus which field names arrived (not their values).
CREATE TABLE IF NOT EXISTS qr_referral_attempts (
  id SERIAL PRIMARY KEY,
  at TIMESTAMPTZ DEFAULT now(),
  outcome TEXT NOT NULL,          -- saved | refused_key | refused_fields | error
  reason TEXT,
  key_sent BOOLEAN,
  fields TEXT,
  origin TEXT,
  user_agent TEXT,
  ip TEXT,
  referral_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_qr_attempts_at ON qr_referral_attempts(at);
ALTER TABLE qr_referral_attempts ENABLE ROW LEVEL SECURITY;

-- Call Analysis and Insights (Joy, 2026-10-14): industry intelligence pulled
-- once per voice recording by services/voiceInsightsService.js — competitor
-- agencies and their pricing, what centres need, objections, opportunities.
-- insights = [{ category, point, agency, location }]; [] = nothing useful.
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS insights JSONB;
ALTER TABLE lead_recordings ADD COLUMN IF NOT EXISTS insights_at TIMESTAMPTZ;
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS insights JSONB;
ALTER TABLE centre_recordings ADD COLUMN IF NOT EXISTS insights_at TIMESTAMPTZ;
-- $100 welcome bonus (QR referrals, phase 2): once a bonus-eligible educator
-- accepts their first shift, services/qrBonusService.js creates one Payroll
-- task and records it here so it is never created twice.
ALTER TABLE qr_referrals ADD COLUMN IF NOT EXISTS bonus_task_id TEXT;
ALTER TABLE qr_referrals ADD COLUMN IF NOT EXISTS first_shift_booking_id TEXT;
ALTER TABLE qr_referrals ADD COLUMN IF NOT EXISTS first_shift_date DATE;
-- QR referrals phase 3: when the educator is Active in RT with onboarding
-- Completed, they're shown to the centre's Workforce Partner and one
-- follow-up task is created for that partner (Liam, 13 Oct 2026, points 3-4).
ALTER TABLE qr_referrals ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;
ALTER TABLE qr_referrals ADD COLUMN IF NOT EXISTS partner_task_id TEXT;

-- MCP usage log (Joy, 2026-10-15): which HeartBeat tools each connected user
-- calls and with what arguments, so Joy can see what people look up and keep
-- that data accurate. Records the request only — never chat text or results.
-- Not exposed through any MCP tool.
CREATE TABLE IF NOT EXISTS mcp_usage_log (
  id SERIAL PRIMARY KEY,
  user_email CITEXT,
  tool TEXT,
  arguments JSONB,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mcp_usage_log_created ON mcp_usage_log(created_at);

-- First Booking Free (Liam, 15 Oct 2026): Workforce Partners tag a lead or a
-- centre when they offer "your first booking is free" (only for centres that
-- use agency staff regularly). One row per lead / centre. Triggers a once-off
-- Customer.io email and, when that centre's first booking comes in, a task
-- for Nancy (accounts) so the booking isn't charged.
CREATE TABLE IF NOT EXISTS first_booking_free_offers (
  id SERIAL PRIMARY KEY,
  lead_id TEXT UNIQUE,
  centre_key TEXT UNIQUE,
  centre_name TEXT,
  contact_email CITEXT,
  contact_first_name TEXT,
  offered_by_email CITEXT,
  offered_by_name TEXT,
  offered_at TIMESTAMPTZ DEFAULT now(),
  email_status TEXT DEFAULT 'pending',  -- pending | sent | no_email | failed
  email_sent_at TIMESTAMPTZ,
  email_error TEXT,
  booking_id TEXT,
  booking_date DATE,
  pay_task_id TEXT
);
ALTER TABLE first_booking_free_offers ADD COLUMN IF NOT EXISTS cio_identifier TEXT;   -- RT person id, or cio_<id>
ALTER TABLE first_booking_free_offers ADD COLUMN IF NOT EXISTS cio_centre_key TEXT;   -- one event per person per centre
ALTER TABLE first_booking_free_offers ADD COLUMN IF NOT EXISTS state TEXT; -- VIC/SA/QLD… picks the partner shown in the email

-- Signed contractor agreements (Liam 15 Oct, Joy 16 Oct): HR → Signed
-- Contracts. Only Joy, Liam and Sophia can reach it (routes/signedContracts.js).
-- Files live in the private `signed-contracts` bucket and are only opened via
-- short-lived signed URLs. Never hard-deleted: replaced versions keep their
-- row (replaced_by_id) and contracts can be archived. Every upload, view,
-- replace and archive is written to signed_contract_events.
CREATE TABLE IF NOT EXISTS signed_contracts (
  id SERIAL PRIMARY KEY,
  person_name TEXT NOT NULL,
  person_email CITEXT,
  start_date DATE,
  filename TEXT NOT NULL,
  mimetype TEXT,
  filesize INTEGER,
  storage_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active | replaced | archived
  replaced_by_id INTEGER,
  uploaded_by_email CITEXT,
  uploaded_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS signed_contract_events (
  id SERIAL PRIMARY KEY,
  contract_id INTEGER,
  action TEXT NOT NULL,                    -- uploaded | viewed | replaced | archived
  user_email CITEXT,
  user_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_signed_contract_events_contract ON signed_contract_events(contract_id);

-- Dormant touch points (Liam, 19 Oct 2026 strategy meeting). A centre with no
-- booking for 6 months shows as "Centre dormant" in Action Required until a
-- partner logs a call/visit and presses "Dormant touch point complete". That
-- row takes it off the list (it stays dormant until it books) and, when
-- FBF_CIO_ENABLED is on, sends dormant_touchpoint_complete to Customer.io to
-- start the Dormant journey. Optional pricing note: a discount of $5/hr or
-- more creates an approval task for Liam. See services/dormantService.js.
CREATE TABLE IF NOT EXISTS dormant_touchpoints (
  id SERIAL PRIMARY KEY,
  centre_key TEXT NOT NULL,
  centre_name TEXT,
  state TEXT,
  partner_label TEXT,
  last_booking_date DATE,
  touchpoint_type TEXT,                 -- call | visit
  first_booking_free BOOLEAN DEFAULT false,
  pricing_note TEXT,
  discount_per_hour NUMERIC,
  approval_task_id TEXT,
  completed_by_email CITEXT,
  completed_by_name TEXT,
  completed_at TIMESTAMPTZ DEFAULT now(),
  cio_status TEXT DEFAULT 'pending',    -- pending | sent | no_profile | failed
  cio_identifier TEXT,
  cio_sent_at TIMESTAMPTZ,
  cio_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_dormant_touchpoints_centre ON dormant_touchpoints (centre_key, completed_at DESC);
-- Step 1 "Who we spoke to" (Liam/Sophia, 10 Nov 2026).
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_first_name TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_last_name TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_email TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_phone TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_position TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS contact_notes TEXT;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS pricing_discussed BOOLEAN;
ALTER TABLE dormant_touchpoints ADD COLUMN IF NOT EXISTS rt_notify_status TEXT;
-- Soft-hide a centre from the Dormant Call List only (10 Nov 2026). Never a hard delete.
CREATE TABLE IF NOT EXISTS dormant_list_hidden (
  centre_key TEXT PRIMARY KEY,
  reason TEXT,
  hidden_by_email CITEXT,
  hidden_by_name TEXT,
  hidden_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE dormant_list_hidden ENABLE ROW LEVEL SECURITY;

-- Copy of every timesheet row before it is deleted or overwritten (Joy,
-- 22 Oct 2026, after deleted weeks for leavers couldn't be recovered for final
-- pay). Written by services/timesheetService.js; nothing reads it in the app yet.
CREATE TABLE IF NOT EXISTS timesheet_change_archive (
  id SERIAL PRIMARY KEY,
  action TEXT NOT NULL,          -- week_deleted | entry_deleted | hours_overwritten
  user_email CITEXT,
  week_start_date DATE,
  entry_date DATE,
  hours NUMERIC(6,2),
  snapshot JSONB NOT NULL,       -- the week row + its entries, or the entry row
  changed_by CITEXT,
  changed_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_timesheet_change_archive_user ON timesheet_change_archive (user_email, changed_at DESC);

-- Row Level Security on every public table (Supabase security alert, 22 Oct
-- 2026). No policies on purpose: the Data API stays fully locked, and the app
-- connects as the table owner so it is unaffected. Every NEW table must get its
-- own "ALTER TABLE ... ENABLE ROW LEVEL SECURITY;" line.
ALTER TABLE qr_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE first_booking_free_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_usage_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE signed_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE signed_contract_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE dormant_touchpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE timesheet_change_archive ENABLE ROW LEVEL SECURITY;

-- Leavers still owed a final pay (Joy, 22 Oct 2026): their login is deleted,
-- but Payroll keeps listing them until this date so the final payslip can be
-- generated. After it passes they drop off by themselves.
ALTER TABLE employee_payroll_profiles ADD COLUMN IF NOT EXISTS payroll_until DATE;

-- Compliance safeguards (Liam via Joy, 23 Oct 2026). Nightly copy of key
-- compliance fields per Active / In Progress educator (from HeartBeat's own RT
-- cache, read-only), kept 90 days, plus the day-on-day changes found. See
-- services/complianceSafeguardService.js.
CREATE TABLE IF NOT EXISTS compliance_snapshots (
  snapshot_date DATE NOT NULL,
  user_id BIGINT NOT NULL,
  name TEXT,
  status INTEGER,
  ob_status TEXT,
  wwcc_number TEXT,
  wwcc_expiry DATE,
  wwcc_reviewed BOOLEAN,
  first_aid_expiry DATE,
  police_expiry DATE,
  child_safety_expiry DATE,
  qualification TEXT,
  qualification_reviewed BOOLEAN,
  doc_count INTEGER,
  PRIMARY KEY (snapshot_date, user_id)
);
CREATE TABLE IF NOT EXISTS compliance_change_log (
  id SERIAL PRIMARY KEY,
  detected_on DATE NOT NULL,
  user_id BIGINT,
  name TEXT,
  field TEXT,
  before_value TEXT,
  after_value TEXT
);
CREATE INDEX IF NOT EXISTS idx_compliance_change_log_day ON compliance_change_log (detected_on);
ALTER TABLE compliance_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_change_log ENABLE ROW LEVEL SECURITY;

-- Weekly / monthly Workforce Partner report (services/wfpReportService.js).
CREATE TABLE IF NOT EXISTS wfp_reports (
  id SERIAL PRIMARY KEY,
  period_type TEXT NOT NULL,      -- week | month
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,       -- exclusive
  data JSONB NOT NULL,
  generated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (period_type, period_start)
);
ALTER TABLE wfp_reports ENABLE ROW LEVEL SECURITY;

-- Lead quality (Liam, Liam/Sophia/Joy meeting 26 Oct 2026). See
-- services/leadCategoryService.js, services/leadWashService.js and
-- services/leadFunnelService.js.
-- 1) Service type + group category on each lead (consultants and WFPs set it;
--    "unknown" until they look the group up). Copied to the RT centre the lead
--    matches (centre_categories) so the centre shows the same category.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS service_type TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS group_category TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS category_set_by TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS category_set_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS centre_categories (
  centre_key TEXT PRIMARY KEY,
  service_type TEXT,
  group_category TEXT,
  source_lead_id TEXT,
  set_by TEXT,
  set_at TIMESTAMPTZ DEFAULT now()
);
-- 2) Lead Wash: consultants re-call existing leads as if new. One row per wash
--    attempt (history kept); the newest row is the lead's current result. Never
--    touches lead_called_status (that's the WFP call). NOT VIABLE archives the
--    lead with the reason (archived_at/archived_reason), never deletes it.
CREATE TABLE IF NOT EXISTS lead_washes (
  id SERIAL PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  reached TEXT,
  uses_agency TEXT,
  dm_name TEXT,
  dm_role TEXT,
  dm_phone TEXT,
  dm_email TEXT,
  knows_referrer TEXT,
  verdict TEXT,
  not_viable_reason TEXT,
  notes TEXT,
  washed_by_email TEXT,
  washed_by_name TEXT,
  washed_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_washes_lead ON lead_washes (lead_id, washed_at DESC);
-- Per-person access to the Lead Wash screen (same pattern as can_build_training).
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_wash_leads BOOLEAN DEFAULT false;
ALTER TABLE centre_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_washes ENABLE ROW LEVEL SECURITY;

-- Weekly security report (Joy promised Liam, 22 Oct Weekly Growth & Product
-- Sync). services/securityReportService.js. Never stores secret values.
CREATE TABLE IF NOT EXISTS auth_events (
  id SERIAL PRIMARY KEY,
  email CITEXT,
  outcome TEXT NOT NULL,
  method TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_events_time ON auth_events (created_at DESC);
CREATE TABLE IF NOT EXISTS key_rotation_schedule (
  key_name TEXT PRIMARY KEY,
  last_rotated_on DATE,
  cycle_days INTEGER DEFAULT 30,
  note TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS security_reports (
  id SERIAL PRIMARY KEY,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  data JSONB NOT NULL,
  task_id TEXT,
  generated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (period_start)
);
ALTER TABLE auth_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE key_rotation_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_reports ENABLE ROW LEVEL SECURITY;

-- Consultant monthly call list (Liam, 26 Oct 2026). services/consultantCallService.js.
-- Every centre (and pre-booking lead) gets a consultant call about monthly.
CREATE TABLE IF NOT EXISTS consultant_calls (
  id SERIAL PRIMARY KEY,
  lead_id TEXT,
  centre_key TEXT,
  target_name TEXT,
  outcome TEXT NOT NULL,
  notes TEXT,
  call_back_on DATE,
  called_by_email TEXT,
  called_by_name TEXT,
  called_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_consultant_calls_lead ON consultant_calls (lead_id, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_consultant_calls_centre ON consultant_calls (centre_key, called_at DESC);
-- "Available educators" Customer.io emails (contract agreed with RT - Customer.io,
-- automations #40/#41). One row per attempt; drives the 7-day rule. OFF behind
-- FBF_CIO_ENABLED + AVAILABLE_EDUCATORS_CIO_ENABLED (weekly run: AVAILABLE_EDUCATORS_WEEKLY).
CREATE TABLE IF NOT EXISTS available_educator_sends (
  id SERIAL PRIMARY KEY,
  target_key TEXT NOT NULL,
  event_name TEXT NOT NULL,
  educator_ids JSONB,
  status TEXT NOT NULL,
  detail TEXT,
  source TEXT,
  requested_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_avail_sends_target ON available_educator_sends (target_key, created_at DESC);
ALTER TABLE consultant_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE available_educator_sends ENABLE ROW LEVEL SECURITY;

-- One-off alerts when RT restores a missing field or starts sending a sensitive
-- one (services/rtDataHealthService.js). One row per field, so it never repeats.
CREATE TABLE IF NOT EXISTS rt_field_alerts (
  field_key TEXT PRIMARY KEY,
  task_id TEXT,
  alerted_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE rt_field_alerts ENABLE ROW LEVEL SECURITY;

-- Customer.io onboarding bridge (services/cioOnboardingBridgeService.js): read-only
-- copy of Customer.io's onboarding attributes for Active educators while RT's
-- feed omits obStatus. visa_tab_status is informational only, never a visa pass.
CREATE TABLE IF NOT EXISTS cio_educator_status (
  user_id BIGINT PRIMARY KEY,
  onboarding_complete BOOLEAN,
  profile_status TEXT,
  vetting_complete BOOLEAN,
  visa_tab_status TEXT,
  synced_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE cio_educator_status ENABLE ROW LEVEL SECURITY;

-- Journey 1 Leads trigger (Liam, Management Meeting 28 Oct 2026). See
-- services/leadJourneyService.js.
-- 1) First booking free yes/no, asked once per lead: a call or visit can't be
--    logged on a lead until it's picked ('yes' | 'no').
-- 2) The Workforce Partner's first logged call/visit sends Customer.io
--    lead_first_contact_logged (starts #42 ECEC / #43 OSHC). lead_journey_status:
--    pending | sent | no_email | no_profile | failed | expired.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS fbf_choice TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS fbf_choice_by TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS fbf_choice_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_status TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_by TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_sent_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_identifier TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_error TEXT;
-- Task reminding the WFP to add a contact email when the lead is 'no_email' (Joy, 23 Nov 2026).
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_journey_email_task_id TEXT;
-- Leads already tagged First Booking Free count as 'yes'.
UPDATE leads SET fbf_choice = 'yes', fbf_choice_by = o.offered_by_name, fbf_choice_at = o.offered_at
  FROM first_booking_free_offers o WHERE o.lead_id = leads.id AND leads.fbf_choice IS NULL;

-- Linked educator/centre changes on a task (Sophia, 4 Nov 2026), like
-- task_assignee_history: written only when a save actually changes the links,
-- so an unlink can be traced and restored. old_client = the save came from a
-- page opened before the 23 Oct fix (such saves can only add, never remove).
CREATE TABLE IF NOT EXISTS task_link_history (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  previous_candidates JSONB,
  new_candidates JSONB,
  previous_centres JSONB,
  new_centres JSONB,
  changed_by CITEXT,
  old_client BOOLEAN,
  changed_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_link_history_task ON task_link_history(task_id);
ALTER TABLE task_link_history ENABLE ROW LEVEL SECURITY;

-- Lead Wash: free-text notes per educator (shared by everyone washing), so a
-- consultant can note the educator call and refer back when calling the centres.
-- educator_key = 'rt:<RT user id>' or 'name:<lowercased name>' for unmatched names.
CREATE TABLE IF NOT EXISTS lead_wash_educator_notes (
  educator_key TEXT PRIMARY KEY,
  notes TEXT NOT NULL DEFAULT '',
  updated_by_email TEXT,
  updated_by_name TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE lead_wash_educator_notes ENABLE ROW LEVEL SECURITY;

-- Lead Wash reference checks: RT Portal's Reference Form questions, filled in during the
-- wash call (Liam, 5 Nov 2026). Kept in HeartBeat only; RT Portal is updated by hand.
CREATE TABLE IF NOT EXISTS lead_wash_references (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  educator_key TEXT,
  answers JSONB NOT NULL,
  created_by_email TEXT,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_wash_references_lead ON lead_wash_references (lead_id, created_at DESC);
ALTER TABLE lead_wash_references ENABLE ROW LEVEL SECURITY;

-- Lead Wash stage 1 (Liam, 6 Nov 2026): the consultant's call with the educator about
-- each centre they named. One row per lead, updated in place.
CREATE TABLE IF NOT EXISTS lead_wash_educator_checks (
  lead_id TEXT PRIMARY KEY,
  worked_here TEXT,            -- 'yes' | 'no'
  last_shift TEXT,
  how_often TEXT,
  agency_used TEXT,
  other_agency_educators TEXT, -- 'yes' | 'no' | 'unsure'
  favourite TEXT,              -- 'yes' | 'no'
  manager_name TEXT,
  notes TEXT,
  updated_by_email TEXT,
  updated_by_name TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE lead_wash_educator_checks ENABLE ROW LEVEL SECURITY;
-- A centre the educator mentioned during the wash call; shown in Lead Wash even though
-- it was added after the wash cut-off.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS wash_added BOOLEAN DEFAULT false;

-- #daily-check-in daily thread (Joy, 9 Nov 2026): one parent message per Melbourne
-- day, posted at 5am; task tag/assign notifications reply inside it.
CREATE TABLE IF NOT EXISTS slack_daily_threads (
  day TEXT PRIMARY KEY,          -- YYYY-MM-DD, Melbourne
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE slack_daily_threads ENABLE ROW LEVEL SECURITY;

-- Shift times per weekday (Joy, 9 Nov 2026), e.g. {"mon":"8:00am - 4:30pm"}; a blank
-- day = not rostered. Drives the green "on shift" chips on the Ops Calendar.
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS shift_times JSONB DEFAULT '{}'::jsonb;

-- Emoji reactions on task notes (Joy, 9 Nov 2026). No notifications.
CREATE TABLE IF NOT EXISTS task_note_reactions (
  note_id TEXT NOT NULL,
  user_email TEXT NOT NULL,
  emoji TEXT NOT NULL,
  user_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, user_email, emoji)
);
ALTER TABLE task_note_reactions ENABLE ROW LEVEL SECURITY;

-- Centre service type sent to the Customer.io Centre object (services/centreServiceTypeSync.js,
-- 9 Nov 2026). One row per RT location: the computed type (0 ECEC, 1 OSHC, 2 Both), what it was
-- worked out from, and the last value Customer.io accepted (only changes are re-sent).
CREATE TABLE IF NOT EXISTS centre_service_type_sync (
  rt_location_id BIGINT PRIMARY KEY,
  service_type_id SMALLINT NOT NULL,
  sources TEXT,
  sent_service_type_id SMALLINT,
  sent_at TIMESTAMPTZ,
  error TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE centre_service_type_sync ENABLE ROW LEVEL SECURITY;

-- Onboarding beta candidate notes (10 Nov 2026). HeartBeat's own notes on RT candidates; never written back to RT.
CREATE TABLE IF NOT EXISTS onboarding_candidate_notes (
  id SERIAL PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  body TEXT NOT NULL,
  author_email CITEXT,
  author_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_onboarding_candidate_notes_cand ON onboarding_candidate_notes (candidate_id, created_at DESC);
ALTER TABLE onboarding_candidate_notes ENABLE ROW LEVEL SECURITY;

-- First booking alert (Liam + Sophia, 11 Nov 2026): one row per centre whose first
-- booking HeartBeat has alerted on (or recorded as baseline when the job first ran).
CREATE TABLE IF NOT EXISTS first_booking_alerts (
  centre_key TEXT PRIMARY KEY,
  centre_name TEXT,
  booking_id TEXT,
  booking_date DATE,
  owner_name TEXT,
  owner_email TEXT,
  status TEXT NOT NULL DEFAULT 'created', -- 'baseline' | 'created' | 'done'
  email_status TEXT,
  slack_dm BOOLEAN,
  task_id TEXT,
  created_alert_at TIMESTAMPTZ,
  filled_alert_at TIMESTAMPTZ,
  dead_alert_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE first_booking_alerts ENABLE ROW LEVEL SECURITY;

-- Current centre contact noted in HeartBeat (Justine, 13 Nov 2026). HeartBeat never
-- writes RT; this is shown on Centre Overview and sent to the RT Portal updater.
CREATE TABLE IF NOT EXISTS centre_contact_overrides (
  centre_key TEXT PRIMARY KEY,
  name TEXT, position TEXT, phone TEXT, email TEXT,
  updated_by_email TEXT, updated_by_name TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE centre_contact_overrides ENABLE ROW LEVEL SECURITY;
-- Morning-after follow-up (Liam, 11 Nov 2026): status 'followup' until a call/visit is logged.
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS followup_due DATE;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS followup_done_at TIMESTAMPTZ;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS followup_by TEXT;

-- "Create my first booking" requests from Journey 1 email buttons (Liam, 16 Nov 2026,
-- Fathom 900546391). Every J1 CTA opens /first-booking; Yes lands here, emails
-- contact@ and gives Ops an urgent task (create centre if lead, create booking,
-- handpick educator, call to welcome). Public page, so nothing private is shown.
CREATE TABLE IF NOT EXISTS first_booking_requests (
  id TEXT PRIMARY KEY,
  cio_id TEXT,
  email TEXT,
  centre_name TEXT,
  centre_key TEXT,
  lead_id TEXT,
  fbf BOOLEAN DEFAULT false,
  source_email TEXT,
  owner_name TEXT,
  task_id TEXT,
  email_status TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE first_booking_requests ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS first_booking_requests_email_idx ON first_booking_requests (lower(email), created_at);

-- First booking outcome (Liam, 16 Nov 2026, Fathom 900546391 at 20:40/34:10): after the
-- morning-after call the WFP registers Positive or Negative in HeartBeat. Positive releases
-- Journey 2 Email 3 onward in Customer.io (event first_booking_outcome_registered). Stands in
-- for RT Portal's own outcome until RT sends it to Customer.io (Joy, 18 Nov).
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS outcome TEXT;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS outcome_by TEXT;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS outcome_at TIMESTAMPTZ;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS outcome_signal TEXT;

-- Terms of Business per company (Liam, 23 Nov 2026): Sales → Terms of
-- Business. Same access, storage and never-delete rules as signed_contracts
-- (routes/termsOfBusiness.js, private `terms-of-business` bucket).
CREATE TABLE IF NOT EXISTS terms_of_business (
  id SERIAL PRIMARY KEY,
  company_name TEXT NOT NULL,
  signed_date DATE,
  notes TEXT,
  filename TEXT NOT NULL,
  mimetype TEXT,
  filesize INTEGER,
  storage_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active | replaced | archived
  replaced_by_id INTEGER,
  uploaded_by_email CITEXT,
  uploaded_by_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS terms_of_business_events (
  id SERIAL PRIMARY KEY,
  terms_id INTEGER,
  action TEXT NOT NULL,
  user_email CITEXT,
  user_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE terms_of_business ENABLE ROW LEVEL SECURITY;
ALTER TABLE terms_of_business_events ENABLE ROW LEVEL SECURITY;

-- Educator Texts (Joy, 24 Nov 2026): HeartBeat sends SMS to educators through
-- Customer.io (transactional SMS 'heartbeat_sms', Twilio +61420116632) and
-- shows their replies, which Customer.io posts back to /api/public/sms-inbound.
-- Visible to super_admin, plus anyone later given users.can_send_texts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_send_texts BOOLEAN DEFAULT false;
CREATE TABLE IF NOT EXISTS sms_batches (
  id SERIAL PRIMARY KEY,
  sent_by_email CITEXT,
  sent_by_name TEXT,
  body TEXT NOT NULL,
  audience_note TEXT,
  recipient_count INTEGER DEFAULT 0,
  segments_per_message INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sms_messages (
  id SERIAL PRIMARY KEY,
  educator_id TEXT NOT NULL,             -- RT userId = Customer.io id
  educator_name TEXT,
  phone TEXT,
  direction TEXT NOT NULL,               -- out | in
  body TEXT NOT NULL,
  segments INTEGER DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued', -- out: queued | sent | failed | skipped ; in: received
  error TEXT,
  cio_delivery_id TEXT,
  batch_id INTEGER,
  sent_by_email CITEXT,
  sent_by_name TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sms_messages_educator ON sms_messages(educator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_messages_queue ON sms_messages(status, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_sms_messages_created ON sms_messages(created_at DESC);
ALTER TABLE sms_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_messages ENABLE ROW LEVEL SECURITY;
-- Live pre-send check (Joy, 24 Nov 2026): what the rep saw when they queued the
-- text, compared with RT live just before it goes out.
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS snap_status TEXT;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS snap_compliant BOOLEAN;
-- SMS to centres too (Joy, 24 Nov 2026): educator_id holds the centreKey for a
-- centre; cio_id is the Customer.io profile the text is sent under.
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS recipient_type TEXT DEFAULT 'educator';
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS cio_id TEXT;
-- 'number' = replyable +61 number; 'announcement' = one-way "RawTalent" sender (Joy/Sophia only)
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS sender TEXT DEFAULT 'number';
-- Approval gate (Joy, 25 Nov 2026): sends to more than 10 people wait for Sophia.
ALTER TABLE sms_batches ADD COLUMN IF NOT EXISTS approval_status TEXT;   -- null = not needed | pending | approved | rejected
ALTER TABLE sms_batches ADD COLUMN IF NOT EXISTS approved_by CITEXT;
ALTER TABLE sms_batches ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

-- Webex caller ID sync (Joy only, 25 Nov 2026): token with Identity:contact scope + last run.
CREATE TABLE IF NOT EXISTS webex_contacts_auth (
  id INTEGER PRIMARY KEY,
  access_token TEXT,
  refresh_token TEXT,
  access_token_expires_at BIGINT,
  connected_by TEXT,
  connected_at TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  last_sync_result TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE webex_contacts_auth ENABLE ROW LEVEL SECURITY;

-- SMS extras (Joy, 25 Nov 2026): conversation tags, saved groups, message templates.
CREATE TABLE IF NOT EXISTS sms_tags (
  educator_id TEXT PRIMARY KEY,
  tag TEXT,                       -- Booking | Onboarding
  tagged_by CITEXT,
  tagged_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE sms_tags ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS sms_groups (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'educators',   -- educators | centres
  member_ids JSONB NOT NULL DEFAULT '[]',
  created_by CITEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE sms_groups ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS sms_templates (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by CITEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE sms_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_batches ADD COLUMN IF NOT EXISTS tag TEXT;

-- Group text title (Joy, 25 Nov 2026), e.g. "25-Nov Strat": lets the Inbox filter to everyone in one mass send.
ALTER TABLE sms_batches ADD COLUMN IF NOT EXISTS title TEXT;

-- External/temporary accounts (Joy, 26 Nov 2026: Peter Griffith, sales consultant hired by Liam).
-- access_expires_at: after this the account is treated as signed out. track_activity: every
-- request is written to user_activity_log, and Joy gets a daily Slack DM summary (Joy only).
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS track_activity BOOLEAN DEFAULT false;
CREATE TABLE IF NOT EXISTS user_activity_log (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  email TEXT,
  method TEXT,
  path TEXT,
  query TEXT,
  status INTEGER,
  body_keys TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_activity_log_user_time ON user_activity_log (user_id, created_at);
ALTER TABLE user_activity_log ENABLE ROW LEVEL SECURITY;

-- First-login password change (Joy, 26 Nov 2026): set whenever Joy sets someone else's
-- password in Admin > Users; they must pick their own before using HeartBeat.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT false;

-- One-time "set your password" links (Joy, 26 Nov 2026). Only a SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS password_setup_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE password_setup_tokens ENABLE ROW LEVEL SECURITY;
-- First booking cancelled/unfilled (Liam, 27 Nov 2026): the centre is re-armed instead of
-- closed, so its next live booking becomes the new "first booking" and the whole flow restarts.
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS tried_booking_ids TEXT DEFAULT '';
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS attempt INTEGER DEFAULT 1;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS cancel_task_id TEXT;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS last_cancel_reason TEXT;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS cancel_kind TEXT;
-- Fell-through nurture (Joy, 27 Nov 2026): 3 days after a first booking dies with nothing else
-- booked, the centre re-enters the Dormant journey (#34/#45, FBF #38/#46) via dormant_touchpoint_complete.
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS nurture_due_at TIMESTAMPTZ;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS nurture_status TEXT;
ALTER TABLE first_booking_alerts ADD COLUMN IF NOT EXISTS nurture_sent_at TIMESTAMPTZ;

-- Christmas visits list (Liam, 25 Nov 2026): Melbourne + Adelaide centres that booked in
-- the last 6 months. One row per centre once someone ticks it off or strikes it off.
CREATE TABLE IF NOT EXISTS christmas_visits (
  centre_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('visited','skipped')),
  note TEXT,
  updated_by_email CITEXT,
  updated_by_name TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE christmas_visits ENABLE ROW LEVEL SECURITY;

-- Customer.io journey metrics (Desktop "Journeys" page + Joy's 8am Slack report, 1 Dec 2026).
-- One snapshot per Melbourne day; reported_at stops a redeploy re-sending the report.
CREATE TABLE IF NOT EXISTS cio_journey_snapshots (
  day DATE PRIMARY KEY,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data JSONB NOT NULL,
  reported_at TIMESTAMPTZ
);
ALTER TABLE cio_journey_snapshots ENABLE ROW LEVEL SECURITY;

-- SMS reply health check + EOD SMS report (Joy, 3 Dec 2026; services/smsReportService.js).
-- sms_reply_alerts: one row per failed Customer.io reply webhook already DM'd to Joy.
-- sms_report_runs: one row per Melbourne day the EOD report went out.
CREATE TABLE IF NOT EXISTS sms_reply_alerts (message_id TEXT PRIMARY KEY, failure TEXT, created_at TIMESTAMPTZ, alerted_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE sms_reply_alerts ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS sms_report_runs (day DATE PRIMARY KEY, sent_at TIMESTAMPTZ DEFAULT now(), summary JSONB);
ALTER TABLE sms_report_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_reply_alerts ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

-- Uniform tracker (Liam, 8 Dec 2026): which educators working Bambini shifts
-- already have a RawTalent shirt and hat. Keyed by RT user id.
CREATE TABLE IF NOT EXISTS educator_uniforms (
  educator_user_id TEXT PRIMARY KEY,
  has_shirt BOOLEAN NOT NULL DEFAULT false,
  has_hat BOOLEAN NOT NULL DEFAULT false,
  shirt_size TEXT,
  notes TEXT,
  updated_by CITEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE educator_uniforms ENABLE ROW LEVEL SECURITY;
-- Send list (Liam, 9 Dec 2026 Project Update): Sophia hand-picks educators
-- (status 'prep'), verifies email, physical address and sizes ('ready'), then
-- Liam ticks them off as he sends ('sent').
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS send_status TEXT;
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS hat_size TEXT;
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS postal_address TEXT;
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
ALTER TABLE educator_uniforms ADD COLUMN IF NOT EXISTS sent_by CITEXT;
-- The first batch Sophia sent Liam (already posted). Only fills rows with no
-- send status yet, so it never undoes later edits on boot.
INSERT INTO educator_uniforms (educator_user_id, send_status, sent_by, sent_at)
SELECT id, 'sent', 'first batch (before HeartBeat)', '2026-12-08' FROM unnest(ARRAY[
  '27806','16433','19280','19321','27975','25239','20466','19199','26656','25652','18072',
  '26863','23603','23753','19739','21876','23843','27675','16502','24332']) AS id
ON CONFLICT (educator_user_id) DO UPDATE SET send_status = 'sent', sent_by = excluded.sent_by, sent_at = excluded.sent_at
  WHERE educator_uniforms.send_status IS NULL;

-- Sales Academy (Joy, 10 Dec 2026): interactive training for the new Sales
-- Team in batches (Fundamentals, Booking, Onboarding, Sales). One row per
-- person per lesson; best score kept.
CREATE TABLE IF NOT EXISTS academy_progress (
  user_email CITEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  score INTEGER,
  total INTEGER,
  completed_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (user_email, lesson_id)
);
ALTER TABLE academy_progress ENABLE ROW LEVEL SECURITY;
