/**
 * GET /my-incoming-friends
 * Requires: Authorization: Bearer <token>
 *
 * MANDATORY PRIVACY GUARANTEE:
 * - This endpoint NEVER accepts a target handle from URL query params or body.
 * - Even if a caller appends `?handle=tourist`, it is completely ignored.
 * - The database query strictly filters by:
 *       friend = authenticated_user.handle
 *   where `authenticated_user` comes exclusively from validating the hashed
 *   Bearer token against PostgreSQL.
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

  const allowed = await checkRateLimit(db, `my-incoming:${authUser.handle}`, 40, 60);
  if (!allowed) {
    return errorResponse("Too many requests. Please slow down.", 429);
  }

  // Strictly scope query to the authenticated user's own verified handle.
  const { data: rows, error } = await db
    .from("friendships")
    .select("owner")
    .eq("friend", authUser.handle)
    .order("owner", { ascending: true });

  if (error) {
    console.error("my-incoming-friends db error:", error.message);
    return errorResponse("Could not load incoming friends.", 500);
  }

  const incoming = (rows || []).map((r) => r.owner);
  return jsonResponse({
    handle: authUser.handle,
    count: incoming.length,
    incoming,
  });
});
