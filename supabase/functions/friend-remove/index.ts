/**
 * POST /friend-remove
 * Requires: Authorization: Bearer <token>
 * Body: { friend: string }
 *
 * Security:
 * - `owner` is ALWAYS taken from the verified session token.
 *   A user can only delete their own outgoing friendships.
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";
import { checkRateLimit } from "../_shared/rate-limit.ts";
import { isValidHandle, normalizeHandle, readJsonBody } from "../_shared/validation.ts";

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  const db = getAdminClient();
  const authUser = await authenticateRequest(req, db);
  if (!authUser) {
    return errorResponse("Authentication required. Please verify your Codeforces account.", 401);
  }

  const allowed = await checkRateLimit(db, `friend-remove:${authUser.handle}`, 60, 60);
  if (!allowed) {
    return errorResponse("Too many requests. Please slow down.", 429);
  }

  const body = await readJsonBody(req);
  if (!body) {
    return errorResponse("Invalid JSON request body.", 400);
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
    .order("friend", { ascending: true });

  if (listError) {
    console.error("friend-remove list error:", listError.message);
    return errorResponse("Friend removed, but could not refresh list.", 500);
  }

  const friends = (rows || []).map((r) => r.friend);
  return jsonResponse({
    ok: true,
    removed: Array.isArray(deleted) && deleted.length > 0,
    friend,
    friends,
  });
});
