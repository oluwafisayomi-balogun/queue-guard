-- Queue Guard schema. Safe to run more than once: `npm run db:migrate` applies
-- it, and every statement is IF NOT EXISTS. A change to an existing table gets
-- its own ALTER below the CREATE, so old databases catch up too.
--
-- Invariants live here rather than in app code: a CHECK can't be skipped by a
-- route someone forgets to validate.

CREATE TABLE IF NOT EXISTS users (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  buffer_account_id  text NOT NULL UNIQUE,
  email              text,
  name               text,
  -- Cached from the account query at connect, so loading the page costs no
  -- Buffer call. Shape: [{ "id": "...", "name": "..." }].
  organizations      jsonb NOT NULL DEFAULT '[]',
  organization_id    text,
  watch_enabled      boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- One grant per user. Both tokens are AES-256-GCM ciphertext (lib/tokens.js);
-- the key never touches the database. Deleting this row is how we forget a
-- grant: after a failed refresh, a 401 or a disconnect.
CREATE TABLE IF NOT EXISTS tokens (
  user_id       bigint PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  access_ct     bytea NOT NULL,
  refresh_ct    bytea NOT NULL,
  expires_at    timestamptz NOT NULL,
  scope         text,
  connected_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scans (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  trigger       text NOT NULL CHECK (trigger IN ('manual', 'cron')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  posts_seen    integer CHECK (posts_seen >= 0),
  buffer_calls  integer CHECK (buffer_calls >= 0),
  error         text
);
CREATE INDEX IF NOT EXISTS scans_user_started ON scans (user_id, started_at DESC);
-- What the scan saw, so the dashboard and timeline load without a Buffer
-- call: channels, and per post its id, channel, status, dueAt and a
-- 300-character preview (the full text only when it's that short), plus the links it couldn't
-- check. A fix updates the latest one in place.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS snapshot jsonb;

CREATE TABLE IF NOT EXISTS issues (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scan_id     bigint NOT NULL REFERENCES scans (id) ON DELETE CASCADE,
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  post_id     text NOT NULL,
  channel_id  text NOT NULL,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('error', 'warning')),
  title       text NOT NULL,
  evidence    jsonb NOT NULL DEFAULT '{}',
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixed', 'dismissed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- A rescan updates the same issue instead of piling up copies.
  UNIQUE (user_id, post_id, kind)
);
CREATE INDEX IF NOT EXISTS issues_scan ON issues (scan_id);

-- Shared by every user: a linked page is the same page whoever posted it.
CREATE TABLE IF NOT EXISTS url_cache (
  url          text PRIMARY KEY,
  final_url    text,
  http_status  integer,
  jsonld       jsonb,
  fetched_at   timestamptz NOT NULL DEFAULT now()
);
-- Why a fetch failed ({ code, message }), so a cached failure still says why.
ALTER TABLE url_cache ADD COLUMN IF NOT EXISTS error jsonb;

CREATE TABLE IF NOT EXISTS action_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issue_id    bigint REFERENCES issues (id) ON DELETE SET NULL,
  action      text NOT NULL,
  post_id     text NOT NULL,
  ok          boolean NOT NULL,
  message     text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS action_log_user_created ON action_log (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS action_log_issue ON action_log (issue_id);
-- ok is NULL while a write is in flight, and stays NULL if we never learned
-- how it ended (the connection dropped mid-request). That is the honest
-- answer: Buffer writes have no idempotency key, so we can't ask again.
ALTER TABLE action_log ALTER COLUMN ok DROP NOT NULL;
-- One row per reviewed change. A double click, or a replayed request, hits
-- the unique index instead of sending the same write to Buffer twice.
ALTER TABLE action_log ADD COLUMN IF NOT EXISTS request_id text;
CREATE UNIQUE INDEX IF NOT EXISTS action_log_request ON action_log (user_id, request_id);

-- The latest RateLimit headers Buffer sent, one row per app client. The quota
-- is shared by every user of the client, so this is global, not per user.
CREATE TABLE IF NOT EXISTS quota (
  client_id       text PRIMARY KEY,
  remaining       integer,
  quota_limit     integer,
  window_seconds  integer,
  reset_at        timestamptz,
  -- The headers exactly as sent. Buffer reports three windows (15 min, 1 day,
  -- 30 days); the columns above hold the tightest one (parseRateLimit).
  raw             text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Who has used up their share of the quota lately (lib/limits.js). Not tied to
-- users: disconnecting deletes the user, and must not reset the count. `key` is
-- a keyed hash of the Buffer account id or IP address, never the value itself.
CREATE TABLE IF NOT EXISTS call_limits (
  key        text PRIMARY KEY,
  uses       integer NOT NULL CHECK (uses > 0),
  resets_at  timestamptz NOT NULL
);

-- Watch mode. When the user last loaded the dashboard: problems first
-- raised after it are "new since your last visit". It also stops the daily
-- scan for anyone who hasn't visited in 14 days (nobody is reading it).
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
