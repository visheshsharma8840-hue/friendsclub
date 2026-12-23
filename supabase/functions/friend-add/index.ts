/**
 * POST /friend-add
 * Requires: Authorization: Bearer <token>
 * Body: { friend: string }
 *
 * Uses atomic add_user_friend RPC (advisory lock + 1,000 cap). Re-adding an
 * existing friend succeeds (added: false) even at the cap. If refreshing the
 * full list fails after the write succeeded, still returns HTTP 200.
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

  const limit = await checkRateLimitStatus(db, `friend-add:${authUser.handle}`, 60, 60);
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

  if (friend === authUser.handle) {
    return errorResponse("You cannot add yourself as a friend.", 400);
  }

  const { data: rpcRows, error: rpcError } = await db.rpc("add_user_friend", {
    p_owner: authUser.handle,
    p_friend: friend,
    p_max: MAX_FRIENDS,
  });

  if (rpcError) {
    console.error("friend-add rpc error:", rpcError.message);
    return errorResponse("Could not save friendship.", 500);
  }

  const stat = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (stat && stat.limit_reached) {
    return errorResponse(`Maximum friend limit (${MAX_FRIENDS}) reached.`, 400);
  }

  const { data: rows, error: listError } = await db
    .from("friendships")
    .select("friend")
    .eq("owner", authUser.handle)
    .order("friend", { ascending: true })
    .range(0, MAX_FRIENDS);

  if (listError) {
    console.error("friend-add list error:", listError.message);
    return jsonResponse({
      ok: true,
      added: Boolean(stat && stat.added),
      friend,
      friends: null,
      listRefreshFailed: true,
    });
  }

  return jsonResponse({
    ok: true,
    added: Boolean(stat && stat.added),
    friend,
    friends: (rows || []).map((r) => r.friend),
  });
});
