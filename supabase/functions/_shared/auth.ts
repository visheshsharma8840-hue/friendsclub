/**
 * Authentication middleware for Edge Functions.
 *
 * SECURITY:
 * - Never trust a handle passed by the browser in query params or JSON body.
 * - Extract the opaque Bearer token from the Authorization header.
 * - Hash it with SHA-256 and look up the matching row in public.users.
 * - Revoked tokens have `token_hash = NULL`, so they immediately fail with 401.
 */
import { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sha256Hex } from "./crypto.ts";

export interface AuthenticatedUser {
  handle: string;
  verifiedAt: string | null;
}

export async function authenticateRequest(
  req: Request,
  db: SupabaseClient
): Promise<AuthenticatedUser | null> {
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!authHeader) return null;

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  const rawToken = match[1].trim();
  if (!rawToken.startsWith("cfg_") || rawToken.length < 32 || rawToken.length > 128) {
    return null;
  }

  const tokenHash = await sha256Hex(rawToken);

  const { data, error } = await db
    .from("users")
    .select("handle, verified_at")
    .eq("token_hash", tokenHash)
    .not("verified_at", "is", null)
    .maybeSingle();

  if (error || !data || !data.handle || !data.verified_at) {
    return null;
  }

  return {
    handle: data.handle,
    verifiedAt: data.verified_at,
  };
}
