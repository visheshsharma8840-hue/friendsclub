/**
 * GET /my-friends
 * Requires: Authorization: Bearer <token>
 *
 * Paginates beyond Supabase's default 1,000-row cap safely.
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

const PAGE_SIZE = 1000;
const MAX_ROWS = 10000;

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "GET") {
    return errorResponse("Method not allowed. Use GET.", 405);
  }

  const db = getAdminClient();
  const authResult = await authenticateRequest(req, db);
  if (authResult.status !== "ok") {
    return authFailureResponse(authResult);
  }
  const authUser = authResult.user;

  const limit = await checkRateLimitStatus(db, `my-friends:${authUser.handle}`, 60, 60);
  if (limit !== "ok") {
    return rateLimitFailureResponse(limit);
  }

  const friends: string[] = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const { data: rows, error } = await db
      .from("friendships")
      .select("friend")
      .eq("owner", authUser.handle)
      .order("friend", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      console.error("my-friends db error:", error.message);
      return errorResponse("Could not load friend list.", 500);
    }

    if (!rows || rows.length === 0) break;
    for (const r of rows) friends.push(r.friend);
    if (rows.length < PAGE_SIZE) break;
  }

  return jsonResponse({
    handle: authUser.handle,
    count: friends.length,
    friends,
  });
});
