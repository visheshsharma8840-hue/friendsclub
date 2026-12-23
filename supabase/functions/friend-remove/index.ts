/**
 * POST /friend-remove
 * Requires: Authorization: Bearer <token>
 * Body: { friend: string }
 *
 * If refreshing the full list fails after deleting, still returns HTTP 200
 * with listRefreshFailed: true so the client knows the removal succeeded.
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
import { isValidHandle, normalizeHandle, readJsonBody } from "../_shared/validation.ts";

const MAX_FRIENDS = 1000;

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
  const authUser = authResult.user;

  const limit = await checkRateLimitStatus(db, `friend-remove:${authUser.handle}`, 60, 60);
  if (limit !== "ok") {
    return rateLimitFailureResponse(limit);
  }

  const body = await readJsonBody(req);
  if (!body) {
    return errorResponse("Invalid or oversized JSON request body.", 400);
  }

  const friend = normalizeHandle(body.friend);
  if (!isValidHandle(friend)) {
    return errorResponse("Invalid friend Codeforces handle.", 400);
  }

  const { data: deleted, error: deleteError } = await db
    .from("friendships")
    .delete()
    .eq("owner", authUser.handle)
    .eq("friend", friend)
    .select("friend");

  if (deleteError) {
    console.error("friend-remove db error:", deleteError.message);
    return errorResponse("Could not remove friendship.", 500);
  }

  const { data: rows, error: listError } = await db
    .from("friendships")
    .select("friend")
    .eq("owner", authUser.handle)
    .order("friend", { ascending: true })
    .range(0, MAX_FRIENDS);

  if (listError) {
    console.error("friend-remove list error:", listError.message);
    return jsonResponse({
      ok: true,
      removed: Array.isArray(deleted) && deleted.length > 0,
      friend,
      friends: null,
      listRefreshFailed: true,
    });
  }

  return jsonResponse({
    ok: true,
    removed: Array.isArray(deleted) && deleted.length > 0,
    friend,
    friends: (rows || []).map((r) => r.friend),
  });
});
