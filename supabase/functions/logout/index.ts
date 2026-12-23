/**
 * POST /logout
 * Requires: Authorization: Bearer <token>
 *
 * Revokes ONLY the caller's current session row in public.sessions so logging
 * out on one browser does not sign out the user's other browsers.
 */
import {
  handlePreflight,
  jsonResponse,
  errorResponse,
  authFailureResponse,
} from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  const db = getAdminClient();
  const authResult = await authenticateRequest(req, db);
  if (authResult.status !== "ok") {
    return authFailureResponse(authResult);
  }

  const { error } = await db
    .from("sessions")
    .delete()
    .eq("handle", authResult.user.handle)
    .eq("token_hash", authResult.user.tokenHash);

  if (error) {
    console.error("logout db error:", error.message);
    return errorResponse("Could not revoke session token.", 500);
  }

  return jsonResponse({ ok: true, revoked: true });
});
