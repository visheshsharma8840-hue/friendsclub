-- =============================================================================
-- Friend'sClub — Supabase PostgreSQL Schema (v1.1.0)
--
-- How to apply (safe on both fresh and existing databases):
--   1. Open your Supabase project -> SQL Editor -> New query
--   2. Paste this entire file and click "Run"
--
-- Optional scheduled cleanup (if pg_cron is enabled on your plan):
--   SELECT cron.schedule('cfg-cleanup', '*/15 * * * *', $$SELECT public.cleanup_expired_state()$$);
--   (Edge Functions also run cleanup probabilistically so cleanup happens even
--   without pg_cron.)
--
-- Security summary:
--   - All handles are normalized to lowercase and validated by CHECK constraints.
--   - Multi-device sessions live in public.sessions with 30-day expiry and only
--     SHA-256 token hashes stored.
--   - Verification challenges are bound to BOTH handle AND a caller-held secret
--     (secret_hash), allowing multiple concurrent challenges per handle so
--     strangers cannot overwrite or exhaust a real user's challenge.
--   - Advisory locks serialize concurrent sync_user_friends & add_user_friend
--     operations per user.
--   - Row Level Security (RLS) is enabled on every table with NO public policies.
-- =============================================================================

-- 1. Verified users table
CREATE TABLE IF NOT EXISTS public.users (
  handle                    TEXT PRIMARY KEY CHECK (handle ~ '^[a-z0-9_.-]{3,24}$'),
  token_hash                TEXT UNIQUE,
  verified_at               TIMESTAMPTZ,
  registration_time_seconds BIGINT,
  reg_checked_at            TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Safe migrations for existing v1.0.x databases.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS registration_time_seconds BIGINT;
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS reg_checked_at TIMESTAMPTZ;

-- 2. Multi-device expiring sessions (replaces single users.token_hash column)
CREATE TABLE IF NOT EXISTS public.sessions (
  token_hash   TEXT PRIMARY KEY,
  handle       TEXT NOT NULL REFERENCES public.users(handle) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sessions_handle
  ON public.sessions (handle);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
  ON public.sessions (expires_at);

-- 3. Directed friendship graph: owner added friend
CREATE TABLE IF NOT EXISTS public.friendships (
  owner      TEXT NOT NULL REFERENCES public.users(handle) ON DELETE CASCADE,
  friend     TEXT NOT NULL CHECK (friend ~ '^[a-z0-9_.-]{3,24}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner, friend),
  CHECK (owner <> friend)
);

-- Incoming queries always filter by `friend = authenticated_user.handle`.
CREATE INDEX IF NOT EXISTS idx_friendships_friend
  ON public.friendships (friend);

-- 4. Short-lived verification challenges (multiple allowed per handle, bound to secret_hash)
CREATE TABLE IF NOT EXISTS public.verification_challenges (
  handle     TEXT PRIMARY KEY CHECK (handle ~ '^[a-z0-9_.-]{3,24}$'),
  code_hash  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Safe migration from v1.0.x single-challenge-per-handle table to multi-challenge secret-bound table.
ALTER TABLE public.verification_challenges
  ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid();
ALTER TABLE public.verification_challenges
  ADD COLUMN IF NOT EXISTS secret_hash TEXT;

UPDATE public.verification_challenges
   SET id = gen_random_uuid()
 WHERE id IS NULL;

-- Delete any legacy rows lacking secret_hash (they cannot be redeemed under v1.1.0 anyway).
DELETE FROM public.verification_challenges
 WHERE secret_hash IS NULL;

ALTER TABLE public.verification_challenges
  ALTER COLUMN id SET NOT NULL;
ALTER TABLE public.verification_challenges
  ALTER COLUMN secret_hash SET NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'public.verification_challenges'::regclass
       AND contype = 'p'
       AND pg_get_constraintdef(oid) = 'PRIMARY KEY (handle)'
  ) THEN
    ALTER TABLE public.verification_challenges DROP CONSTRAINT verification_challenges_pkey;
    ALTER TABLE public.verification_challenges ADD PRIMARY KEY (id);
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_challenges_handle_secret
  ON public.verification_challenges (handle, secret_hash);
CREATE INDEX IF NOT EXISTS idx_verification_challenges_handle
  ON public.verification_challenges (handle);
CREATE INDEX IF NOT EXISTS idx_verification_challenges_expires_at
  ON public.verification_challenges (expires_at);

-- 5. Atomic rate limiting buckets
CREATE TABLE IF NOT EXISTS public.rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Atomic fixed-window rate limiter callable from Edge Functions.
-- Returns TRUE if allowed, FALSE if limit is exceeded.
CREATE OR REPLACE FUNCTION public.check_rate_limit(
  p_key            TEXT,
  p_max_requests   INTEGER,
  p_window_seconds INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now         TIMESTAMPTZ := now();
  v_window_edge TIMESTAMPTZ := v_now - make_interval(secs => p_window_seconds);
  v_count       INTEGER;
BEGIN
  INSERT INTO public.rate_limits (key, count, window_start)
  VALUES (p_key, 1, v_now)
  ON CONFLICT (key) DO UPDATE
    SET count = CASE
          WHEN public.rate_limits.window_start < v_window_edge THEN 1
          ELSE public.rate_limits.count + 1
        END,
        window_start = CASE
          WHEN public.rate_limits.window_start < v_window_edge THEN v_now
          ELSE public.rate_limits.window_start
        END
  RETURNING count INTO v_count;

  RETURN v_count <= p_max_requests;
END;
$$;

-- Atomic bulk sync of a user's outgoing friendships in a single serialized transaction.
CREATE OR REPLACE FUNCTION public.sync_user_friends(
  p_owner   TEXT,
  p_friends TEXT[]
)
RETURNS TABLE (
  added_count   INTEGER,
  removed_count INTEGER,
  total_count   INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner   TEXT := lower(btrim(p_owner));
  v_clean   TEXT[];
  v_removed INTEGER := 0;
  v_added   INTEGER := 0;
  v_total   INTEGER := 0;
BEGIN
  IF v_owner IS NULL OR v_owner !~ '^[a-z0-9_.-]{3,24}$' THEN
    RAISE EXCEPTION 'Invalid owner handle';
  END IF;

  IF COALESCE(array_length(p_friends, 1), 0) > 1000 THEN
    RAISE EXCEPTION 'Maximum of 1000 friend handles allowed per sync';
  END IF;

  -- Serialize concurrent syncs/adds for the same owner so two syncs never merge.
  PERFORM pg_advisory_xact_lock(hashtext('cfg_friends:' || v_owner));

  SELECT COALESCE(array_agg(DISTINCT h ORDER BY h), ARRAY[]::TEXT[])
    INTO v_clean
    FROM unnest(COALESCE(p_friends, ARRAY[]::TEXT[])) AS raw_h
    CROSS JOIN LATERAL (SELECT lower(btrim(raw_h)) AS h) norm
   WHERE norm.h ~ '^[a-z0-9_.-]{3,24}$'
     AND norm.h <> v_owner;

  IF COALESCE(array_length(v_clean, 1), 0) = 0 THEN
    DELETE FROM public.friendships
     WHERE owner = v_owner;
    GET DIAGNOSTICS v_removed = ROW_COUNT;
  ELSE
    DELETE FROM public.friendships
     WHERE owner = v_owner
       AND NOT (friend = ANY(v_clean));
    GET DIAGNOSTICS v_removed = ROW_COUNT;

    INSERT INTO public.friendships (owner, friend)
    SELECT v_owner, f
      FROM unnest(v_clean) AS f
    ON CONFLICT (owner, friend) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;
  END IF;

  SELECT count(*)::INTEGER
    INTO v_total
    FROM public.friendships
   WHERE owner = v_owner;

  RETURN QUERY SELECT v_added, v_removed, v_total;
END;
$$;

-- Atomic single friend addition with advisory lock & 1,000-friend cap.
-- Re-adding an already-existing friend succeeds (added = FALSE) even at the cap.
CREATE OR REPLACE FUNCTION public.add_user_friend(
  p_owner  TEXT,
  p_friend TEXT,
  p_max    INTEGER DEFAULT 1000
)
RETURNS TABLE (
  added         BOOLEAN,
  limit_reached BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner  TEXT := lower(btrim(p_owner));
  v_friend TEXT := lower(btrim(p_friend));
  v_exists BOOLEAN;
  v_count  INTEGER;
BEGIN
  IF v_owner IS NULL OR v_owner !~ '^[a-z0-9_.-]{3,24}$' THEN
    RAISE EXCEPTION 'Invalid owner handle';
  END IF;
  IF v_friend IS NULL OR v_friend !~ '^[a-z0-9_.-]{3,24}$' OR v_friend = v_owner THEN
    RAISE EXCEPTION 'Invalid friend handle';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cfg_friends:' || v_owner));

  SELECT EXISTS (
    SELECT 1 FROM public.friendships WHERE owner = v_owner AND friend = v_friend
  ) INTO v_exists;

  IF v_exists THEN
    RETURN QUERY SELECT FALSE, FALSE;
    RETURN;
  END IF;

  SELECT count(*)::INTEGER INTO v_count
    FROM public.friendships
   WHERE owner = v_owner;

  IF v_count >= p_max THEN
    RETURN QUERY SELECT FALSE, TRUE;
    RETURN;
  END IF;

  INSERT INTO public.friendships (owner, friend)
  VALUES (v_owner, v_friend)
  ON CONFLICT (owner, friend) DO NOTHING;

  RETURN QUERY SELECT TRUE, FALSE;
END;
$$;

-- Atomic challenge attempt increment scoped to (handle, secret_hash).
-- Only called on a wrong code guess, never on CF API errors or unsaved codes.
CREATE OR REPLACE FUNCTION public.increment_challenge_attempt(
  p_handle      TEXT,
  p_secret_hash TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempts INTEGER;
BEGIN
  UPDATE public.verification_challenges
     SET attempts = attempts + 1
   WHERE handle = lower(btrim(p_handle))
     AND secret_hash = p_secret_hash
     AND expires_at > now()
  RETURNING attempts INTO v_attempts;

  RETURN v_attempts;
END;
$$;

-- Atomic single-use challenge consumption (DELETE ... RETURNING).
-- Requires BOTH matching code_hash AND caller's secret_hash.
CREATE OR REPLACE FUNCTION public.consume_verification_challenge(
  p_handle      TEXT,
  p_code_hash   TEXT,
  p_secret_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted UUID;
BEGIN
  DELETE FROM public.verification_challenges
   WHERE handle = lower(btrim(p_handle))
     AND code_hash = p_code_hash
     AND secret_hash = p_secret_hash
     AND expires_at > now()
  RETURNING id INTO v_deleted;

  RETURN v_deleted IS NOT NULL;
END;
$$;

-- Atomic reset when a released Codeforces handle is re-registered by a new account.
-- Uses parameterized SQL (safe for dotted handles like "a.b.c") in one transaction.
CREATE OR REPLACE FUNCTION public.reset_user_for_reregistration(
  p_handle       TEXT,
  p_new_reg_time BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_handle TEXT := lower(btrim(p_handle));
BEGIN
  IF v_handle IS NULL OR v_handle !~ '^[a-z0-9_.-]{3,24}$' THEN
    RAISE EXCEPTION 'Invalid handle';
  END IF;

  DELETE FROM public.sessions WHERE handle = v_handle;
  DELETE FROM public.friendships WHERE owner = v_handle OR friend = v_handle;
  DELETE FROM public.verification_challenges WHERE handle = v_handle;

  UPDATE public.users
     SET token_hash = NULL,
         verified_at = NULL,
         registration_time_seconds = COALESCE(p_new_reg_time, registration_time_seconds),
         reg_checked_at = now()
   WHERE handle = v_handle;
END;
$$;

-- Delete incoming friendships pointing to a handle that were created before
-- the account's Codeforces registration time (covers released handles reused
-- even when no earlier user row existed in public.users).
CREATE OR REPLACE FUNCTION public.cleanup_stale_incoming_friendships(
  p_handle           TEXT,
  p_reg_time_seconds BIGINT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_handle  TEXT := lower(btrim(p_handle));
  v_removed INTEGER := 0;
BEGIN
  IF v_handle IS NULL OR v_handle !~ '^[a-z0-9_.-]{3,24}$' THEN
    RAISE EXCEPTION 'Invalid handle';
  END IF;
  IF p_reg_time_seconds IS NULL OR p_reg_time_seconds <= 0 THEN
    RETURN 0;
  END IF;

  DELETE FROM public.friendships
   WHERE friend = v_handle
     AND created_at < to_timestamp(p_reg_time_seconds);
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  RETURN v_removed;
END;
$$;

-- Atomic self-service account & data deletion.
CREATE OR REPLACE FUNCTION public.delete_user_account(
  p_handle TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_handle TEXT := lower(btrim(p_handle));
BEGIN
  IF v_handle IS NULL OR v_handle !~ '^[a-z0-9_.-]{3,24}$' THEN
    RAISE EXCEPTION 'Invalid handle';
  END IF;

  DELETE FROM public.sessions WHERE handle = v_handle;
  DELETE FROM public.friendships WHERE owner = v_handle OR friend = v_handle;
  DELETE FROM public.verification_challenges WHERE handle = v_handle;
  DELETE FROM public.users WHERE handle = v_handle;
END;
$$;

-- Maintenance cleanup for expired challenges, expired sessions, and old rate limits.
CREATE OR REPLACE FUNCTION public.cleanup_expired_state()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.verification_challenges WHERE expires_at <= now();
  DELETE FROM public.sessions WHERE expires_at <= now();
  DELETE FROM public.rate_limits WHERE window_start < now() - INTERVAL '1 hour';
END;
$$;

-- Lock down all RPCs to service_role only.
REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.sync_user_friends(TEXT, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_user_friends(TEXT, TEXT[]) TO service_role;

REVOKE ALL ON FUNCTION public.add_user_friend(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_user_friend(TEXT, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.increment_challenge_attempt(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_challenge_attempt(TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.consume_verification_challenge(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_verification_challenge(TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reset_user_for_reregistration(TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_user_for_reregistration(TEXT, BIGINT) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_stale_incoming_friendships(TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_stale_incoming_friendships(TEXT, BIGINT) TO service_role;

REVOKE ALL ON FUNCTION public.delete_user_account(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_user_account(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_state() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_state() TO service_role;

-- =============================================================================
-- Row Level Security (Deny-by-default for client roles)
-- =============================================================================
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verification_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.users FROM anon, authenticated;
REVOKE ALL ON TABLE public.sessions FROM anon, authenticated;
REVOKE ALL ON TABLE public.friendships FROM anon, authenticated;
REVOKE ALL ON TABLE public.verification_challenges FROM anon, authenticated;
REVOKE ALL ON TABLE public.rate_limits FROM anon, authenticated;

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON TABLE
  public.users,
  public.sessions,
  public.friendships,
  public.verification_challenges,
  public.rate_limits
TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
