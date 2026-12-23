/**
 * Authentication middleware for Edge Functions.
 *
 * SECURITY:
 * - Never trust a handle passed by the browser in query params or JSON body.
 * - Rate-limit unauthenticated/invalid token traffic per IP before DB lookup.
 * - Look up SHA-256 token hash in public.sessions (multi-device, 30-day expiry)
 *   and require users.verified_at IS NOT NULL.
 * - Distinguish unauthorized (401) from database outages (503) so the extension
 *   NEVER wipes a valid user session due to a transient backend error.
 */
import type { SupabaseClient } from "./db.ts";
import { sha256Hex } from "./crypto.ts";
import { getClientIp } from "./validation.ts";
import { checkRateLimitStatus } from "./rate-limit.ts";

export interface AuthenticatedUser {
  handle: string;
  verifiedAt: string;
  tokenHash: string;
  registrationTimeSeconds: number | null;
  regCheckedAt: string | null;
}

export type AuthResult =
  | { status: "ok"; user: AuthenticatedUser }
  | { status: "unauthorized"; message: string }
  | { status: "rate_limited"; message: string }
  | { status: "error"; message: string };

export async function authenticateRequest(
  req: Request,
  db: SupabaseClient
): Promise<AuthResult> {
  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!authHeader) {
    return { status: "unauthorized", message: "Authentication required. Please verify your Codeforces account." };
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { status: "unauthorized", message: "Invalid Authorization header format." };
  }

  const rawToken = match[1].trim();
  if (!rawToken.startsWith("cfg_") || rawToken.length < 32 || rawToken.length > 128) {
    return { status: "unauthorized", message: "Invalid session token." };
  }

  const ip = getClientIp(req);
  const ipLimit = await checkRateLimitStatus(db, `auth:ip:${ip}`, 120, 60, { failClosed: true });
  if (ipLimit === "limited") {
    return { status: "rate_limited", message: "Too many requests from this IP. Please slow down." };
  }
  if (ipLimit === "error") {
    return { status: "error", message: "Authentication service temporarily unavailable." };
  }

  const tokenHash = await sha256Hex(rawToken);

  const { data: sessionRow, error: sessionError } = await db
    .from("sessions")
    .select("handle, expires_at")
    .eq("token_hash", tokenHash)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (sessionError) {
    console.error("authenticateRequest session error:", sessionError.message);
    return { status: "error", message: "Authentication service temporarily unavailable." };
  }

  if (!sessionRow || !sessionRow.handle) {
    return { status: "unauthorized", message: "Your session expired or was revoked. Please verify again." };
  }

  const { data: userRow, error: userError } = await db
    .from("users")
    .select("handle, verified_at, registration_time_seconds, reg_checked_at")
    .eq("handle", sessionRow.handle)
    .not("verified_at", "is", null)
    .maybeSingle();

  if (userError) {
    console.error("authenticateRequest user error:", userError.message);
    return { status: "error", message: "Authentication service temporarily unavailable." };
  }

  if (!userRow || !userRow.handle || !userRow.verified_at) {
    return { status: "unauthorized", message: "Account is not verified. Please verify again." };
  }

  return {
    status: "ok",
    user: {
      handle: userRow.handle,
      verifiedAt: userRow.verified_at,
      tokenHash,
      registrationTimeSeconds:
        userRow.registration_time_seconds !== null && typeof userRow.registration_time_seconds !== "undefined"
          ? Number(userRow.registration_time_seconds)
          : null,
      regCheckedAt: userRow.reg_checked_at || null,
    },
  };
}
