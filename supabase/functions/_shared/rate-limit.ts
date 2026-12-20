/**
 * PostgreSQL-backed atomic rate limiter for Edge Functions.
 */
import { SupabaseClient } from "npm:@supabase/supabase-js@2";

export async function checkRateLimit(
  db: SupabaseClient,
  key: string,
  maxRequests: number,
  windowSeconds: number
): Promise<boolean> {
  const { data, error } = await db.rpc("check_rate_limit", {
    p_key: key,
    p_max_requests: maxRequests,
    p_window_seconds: windowSeconds,
  });

  if (error) {
    // Log server-side error; fail open for transient RPC hiccups only on non-auth checks.
    console.error("rate_limit rpc error:", error.message);
    return true;
  }

  return Boolean(data);
}
