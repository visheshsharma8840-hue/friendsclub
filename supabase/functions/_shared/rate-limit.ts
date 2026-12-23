/**
 * PostgreSQL-backed atomic rate limiter & probabilistic cleanup helper.
 */
import type { SupabaseClient } from "./db.ts";

export interface RateLimitOptions {
  /**
   * Default: true (fail closed). Returns "error" on RPC failure so callers
   * can respond with HTTP 503 instead of silently allowing unlimited requests.
   */
  failClosed?: boolean;
}

export type RateLimitStatus = "ok" | "limited" | "error";

export async function checkRateLimitStatus(
  db: SupabaseClient,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  options: RateLimitOptions = {}
): Promise<RateLimitStatus> {
  const failClosed = options.failClosed !== false;
  const { data, error } = await db.rpc("check_rate_limit", {
    p_key: key,
    p_max_requests: maxRequests,
    p_window_seconds: windowSeconds,
  });

  if (error) {
    console.error("rate_limit rpc error:", error.message);
    return failClosed ? "error" : "ok";
  }

  return data ? "ok" : "limited";
}

export async function checkRateLimit(
  db: SupabaseClient,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  options: RateLimitOptions = {}
): Promise<boolean> {
  const status = await checkRateLimitStatus(db, key, maxRequests, windowSeconds, options);
  return status === "ok";
}

/**
 * Best-effort probabilistic cleanup (runs ~5% of the time) so expired
 * challenges, expired sessions, and old rate-limit rows are pruned even
 * when pg_cron is not enabled.
 */
export async function maybeCleanupExpiredState(db: SupabaseClient): Promise<void> {
  if (Math.random() > 0.05) return;
  try {
    await db.rpc("cleanup_expired_state");
  } catch {
    // Non-fatal maintenance call.
  }
}
