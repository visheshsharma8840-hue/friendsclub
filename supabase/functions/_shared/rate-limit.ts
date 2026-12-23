/**
 * PostgreSQL-backed atomic rate limiter for Edge Functions.
 */
import { SupabaseClient } from "npm:@supabase/supabase-js@2";

export interface RateLimitOptions {
  /**
   * When true, deny requests if the rate-limit RPC fails (recommended for
   * unauthenticated endpoints like verify-start and verify-finish).
   */
  failClosed?: boolean;
}

export async function checkRateLimit(
  db: SupabaseClient,
  key: string,
  maxRequests: number,
  windowSeconds: number,
  options: RateLimitOptions = {}
): Promise<boolean> {
  const { data, error } = await db.rpc("check_rate_limit", {
    p_key: key,
    p_max_requests: maxRequests,
    p_window_seconds: windowSeconds,
  });

  if (error) {
    console.error("rate_limit rpc error:", error.message);
    return options.failClosed ? false : true;
  }

  return Boolean(data);
}
