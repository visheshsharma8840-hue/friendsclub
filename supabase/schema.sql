-- =============================================================================
-- Friend'sClub — Supabase PostgreSQL Schema
--
-- How to apply:
--   1. Open your Supabase project -> SQL Editor -> New query
--   2. Paste this entire file and click "Run"
--
-- Security summary:
--   - All handles are normalized to lowercase and validated by CHECK constraints.
--   - Only SHA-256 hashes of session tokens and verification codes are stored.
--   - Composite PK (owner, friend) prevents duplicate friendships.
--   - Index on friendships(friend) makes incoming queries fast.
--   - Row Level Security (RLS) is enabled on every table with NO public policies.
--     Direct browser queries using the anon key are completely blocked.
--     Only server-side Edge Functions (service_role) read/write these tables.
-- =============================================================================

-- 1. Verified users table
CREATE TABLE IF NOT EXISTS public.users (
  handle                    TEXT PRIMARY KEY CHECK (handle ~ '^[a-z0-9_.-]{3,24}$'),
  token_hash                TEXT UNIQUE,
  verified_at               TIMESTAMPTZ,
  registration_time_seconds BIGINT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Safe migration for existing databases created before registration_time_seconds existed.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS registration_time_seconds BIGINT;

-- 2. Directed friendship graph: owner added friend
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

-- 3. Short-lived verification challenges (one active challenge per handle)
CREATE TABLE IF NOT EXISTS public.verification_challenges (
  handle     TEXT PRIMARY KEY CHECK (handle ~ '^[a-z0-9_.-]{3,24}$'),
  code_hash  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_verification_challenges_expires_at
  ON public.verification_challenges (expires_at);

-- 4. Atomic rate limiting buckets
CREATE TABLE IF NOT EXISTS public.rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Atomic fixed-window rate limiter callable from Edge Functions.
-- Returns TRUE if the request is allowed, FALSE if the limit is exceeded.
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

-- Restrict helper RPC so anonymous/authenticated browser clients cannot call it directly.
REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

-- Atomic bulk sync of a user's outgoing friendships in a single transaction.
-- Removes friendships no longer in p_friends and inserts any newly added ones.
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

REVOKE ALL ON FUNCTION public.sync_user_friends(TEXT, TEXT[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_user_friends(TEXT, TEXT[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_user_friends(TEXT, TEXT[]) TO service_role;

-- Atomic challenge attempt increment (prevents parallel brute-force race).
-- Returns the new attempt count, or NULL if no active challenge exists.
CREATE OR REPLACE FUNCTION public.increment_challenge_attempt(
  p_handle TEXT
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
     AND expires_at > now()
  RETURNING attempts INTO v_attempts;

  RETURN v_attempts;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_challenge_attempt(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.increment_challenge_attempt(TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_challenge_attempt(TEXT) TO service_role;

-- Atomic single-use challenge consumption (DELETE ... RETURNING).
-- Guarantees at most one concurrent verify-finish request can redeem a code.
CREATE OR REPLACE FUNCTION public.consume_verification_challenge(
  p_handle    TEXT,
  p_code_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted TEXT;
BEGIN
  DELETE FROM public.verification_challenges
   WHERE handle = lower(btrim(p_handle))
     AND code_hash = p_code_hash
     AND expires_at > now()
  RETURNING handle INTO v_deleted;

  RETURN v_deleted IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_verification_challenge(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_verification_challenge(TEXT, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_verification_challenge(TEXT, TEXT) TO service_role;

-- Optional maintenance helper to clear expired challenges and old rate-limit rows.
CREATE OR REPLACE FUNCTION public.cleanup_expired_state()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.verification_challenges WHERE expires_at < now();
  DELETE FROM public.rate_limits WHERE window_start < now() - INTERVAL '1 hour';
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_expired_state() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_state() TO service_role;

-- =============================================================================
-- Row Level Security (Deny-by-default for client roles)
-- =============================================================================
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verification_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;

-- Explicitly revoke direct table access from public browser roles as defense in depth.
REVOKE ALL ON TABLE public.users FROM anon, authenticated;
REVOKE ALL ON TABLE public.friendships FROM anon, authenticated;
REVOKE ALL ON TABLE public.verification_challenges FROM anon, authenticated;
REVOKE ALL ON TABLE public.rate_limits FROM anon, authenticated;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON TABLE
  public.users,
  public.friendships,
  public.verification_challenges,
  public.rate_limits
TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
