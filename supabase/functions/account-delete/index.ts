/**
 * POST /account-delete
 * Requires: Authorization: Bearer <token>
 *
 * Self-service account & data deletion. Atomically deletes the user's
 * sessions, all friendships (both owner and friend rows), verification
 * challenges, and user record via delete_user_account RPC.
 */
import {
  handlePreflight,
  jsonResponse,
  errorResponse,
  authFailureResponse,
  rateLimitFailureResponse,
} from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";
import { checkRateLimitStatus } from "../_shared/rate-limit.ts";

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

  const limit = await checkRateLimitStatus(db, `account-delete:${authResult.user.handle}`, 5, 600);
  if (limit !== "ok") {
    return rateLimitFailureResponse(limit);
  }

  const { error } = await db.rpc("delete_user_account", {
    p_handle: authResult.user.handle,
  });

  if (error) {
    console.error("account-delete rpc error:", error.message);
    return errorResponse("Could not delete account data.", 500);
  }

  return jsonResponse({ ok: true, deleted: true });
});
