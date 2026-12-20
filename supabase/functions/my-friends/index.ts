/**
 * GET /my-friends
 * Requires: Authorization: Bearer <token>
 *
 * Returns the authenticated user's OWN outgoing friend list
 * (`WHERE owner = authenticated_user.handle`).
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";
import { checkRateLimit } from "../_shared/rate-limit.ts";

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "GET") {
    return errorResponse("Method not allowed. Use GET.", 405);
  }

  const db = getAdminClient();
  const authUser = await authenticateRequest(req, db);
  if (!authUser) {
    return errorResponse("Authentication required. Please verify your Codeforces account.", 401);
  }

  const allowed = await checkRateLimit(db, `my-friends:${authUser.handle}`, 60, 60);
  if (!allowed) {
    return errorResponse("Too many requests. Please slow down.", 429);
  }

  const { data: rows, error } = await db
    .from("friendships")
    .select("friend")
    .eq("owner", authUser.handle)
    .order("friend", { ascending: true });

  if (error) {
    console.error("my-friends db error:", error.message);
    return errorResponse("Could not load friend list.", 500);
  }

  const friends = (rows || []).map((r) => r.friend);
  return jsonResponse({
    handle: authUser.handle,
    count: friends.length,
    friends,
  });
});
