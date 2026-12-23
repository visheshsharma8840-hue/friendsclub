/**
 * GET /my-incoming-friends
 * Requires: Authorization: Bearer <token>
 *
 * MANDATORY PRIVACY GUARANTEE:
 * - Never accepts a target handle from URL query params or request body.
 * - Strictly filters by `friend = authenticated_user.handle`.
 * - Paginates past Supabase's default 1,000-row limit (up to 10,000 rows).
 * - Periodically (once per 24h) checks Codeforces registrationTimeSeconds to
 *   revoke sessions and wipe data early if a released handle was re-registered.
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
import { fetchCodeforcesUser } from "../_shared/codeforces.ts";

const PAGE_SIZE = 1000;
const MAX_ROWS = 10000;
const REG_RECHECK_MS = 24 * 60 * 60 * 1000; // 24 hours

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

  const limit = await checkRateLimitStatus(db, `my-incoming:${authUser.handle}`, 40, 60);
  if (limit !== "ok") {
    return rateLimitFailureResponse(limit);
  }

  // Periodic background ownership check (non-blocking if CF API is down).
  const lastCheckedMs = authUser.regCheckedAt ? Date.parse(authUser.regCheckedAt) : 0;
  if (
    authUser.registrationTimeSeconds !== null &&
    (!Number.isFinite(lastCheckedMs) || Date.now() - lastCheckedMs >= REG_RECHECK_MS)
  ) {
    try {
      const cfUser = await fetchCodeforcesUser(authUser.handle, db);
      const currentRegTime =
        typeof cfUser.registrationTimeSeconds === "number" &&
        Number.isFinite(cfUser.registrationTimeSeconds)
          ? Math.floor(cfUser.registrationTimeSeconds)
          : null;

      if (currentRegTime !== null && currentRegTime !== authUser.registrationTimeSeconds) {
        const { error: resetErr } = await db.rpc("reset_user_for_reregistration", {
          p_handle: authUser.handle,
          p_new_reg_time: currentRegTime,
        });
        if (resetErr) {
          console.error("my-incoming reset_user_for_reregistration error:", resetErr.message);
          return errorResponse("Could not verify account ownership.", 500);
        }
        return errorResponse("This handle appears to have been re-registered. Please verify again.", 401);
      }

      await db
        .from("users")
        .update({ reg_checked_at: new Date().toISOString() })
        .eq("handle", authUser.handle);
    } catch {
      // Fail open on transient Codeforces API outages so users keep access.
    }
  }

  const incoming: string[] = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const { data: rows, error } = await db
      .from("friendships")
      .select("owner")
      .eq("friend", authUser.handle)
      .order("owner", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      console.error("my-incoming-friends db error:", error.message);
      return errorResponse("Could not load incoming friends.", 500);
    }

    if (!rows || rows.length === 0) break;
    for (const r of rows) incoming.push(r.owner);
    if (rows.length < PAGE_SIZE) break;
  }

  return jsonResponse({
    handle: authUser.handle,
    count: incoming.length,
    incoming,
  });
});
