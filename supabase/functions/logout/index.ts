/**
 * POST /logout
 * Requires: Authorization: Bearer <token>
 *
 * Immediately revokes the caller's session token on the server by setting
 * `users.token_hash = NULL`. Any subsequent request using that token fails
 * with HTTP 401.
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";
import { sha256Hex } from "../_shared/crypto.ts";

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  const db = getAdminClient();
  const authUser = await authenticateRequest(req, db);
  if (!authUser) {
    return errorResponse("Invalid or expired session token.", 401);
  }

  const authHeader = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  const tokenHash = await sha256Hex(rawToken);

  const { error } = await db
    .from("users")
    .update({ token_hash: null })
    .eq("handle", authUser.handle)
    .eq("token_hash", tokenHash);

  if (error) {
    console.error("logout db error:", error.message);
    return errorResponse("Could not revoke session token.", 500);
  }

  return jsonResponse({ ok: true, revoked: true });
});
