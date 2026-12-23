/**
 * Server-side Supabase client using the secret SERVICE_ROLE key.
 * Pinned to an exact @supabase/supabase-js version for reproducible builds.
 *
 * SECURITY:
 * Runs ONLY inside Supabase Edge Functions (Deno runtime).
 * Never copy or import SUPABASE_SERVICE_ROLE_KEY into extension or frontend code.
 */
import { createClient } from "npm:@supabase/supabase-js@2.121.0";
export type { SupabaseClient } from "npm:@supabase/supabase-js@2.121.0";

let cachedClient: ReturnType<typeof createClient> | null = null;

export function getAdminClient() {
  if (cachedClient) return cachedClient;

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable.");
  }

  cachedClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  return cachedClient;
}
