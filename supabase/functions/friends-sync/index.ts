/**
 * POST /friends-sync
 * Requires: Authorization: Bearer <token>
 * Body: { handles: string[] }
 *
 * Atomically replaces the authenticated user's outgoing friendships with the
 * validated, deduplicated list synced explicitly from Codeforces /friends.
 *
 * Security:
 * - `owner` is ALWAYS derived from the verified Bearer token hash.
 * - Rejects unverified accounts (verified_at IS NULL) via authenticateRequest.
 * - Validates every handle, deduplicates case-insensitively, strips self,
 *   and enforces a maximum cap of 1,000 handles.
 * - Executes inside a single PostgreSQL transaction via sync_user_friends RPC.
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { authenticateRequest } from "../_shared/auth.ts";
import { checkRateLimit } from "../_shared/rate-limit.ts";
import { isValidHandle, normalizeHandle, readJsonBody } from "../_shared/validation.ts";

const MAX_SYNC_HANDLES = 1000;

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

  const allowed = await checkRateLimit(db, `friends-sync:${authUser.handle}`, 10, 60);
  if (!allowed) {
    return errorResponse("Too many sync requests. Please wait a minute and try again.", 429);
  }

  const body = await readJsonBody(req);
  if (!body || !Array.isArray(body.handles)) {
    return errorResponse("Invalid JSON body. Expected { handles: string[] }.", 400);
  }

  if (body.handles.length > MAX_SYNC_HANDLES) {
    return errorResponse(`Too many handles. Maximum allowed per sync is ${MAX_SYNC_HANDLES}.`, 400);
  }

  const unique = new Set<string>();
  for (const raw of body.handles) {
    if (typeof raw !== "string") {
      return errorResponse("Every entry in handles must be a string.", 400);
    }
    const normalized = normalizeHandle(raw);
    if (!isValidHandle(normalized)) {
      return errorResponse(`Invalid Codeforces handle: "${raw.slice(0, 32)}".`, 400);
    }
    if (normalized === authUser.handle) {
      // Strip self-friend silently rather than failing the whole sync.
      continue;
    }
    unique.add(normalized);
  }

  const cleanHandles = [...unique].sort();

  const { data: stats, error: rpcError } = await db.rpc("sync_user_friends", {
    p_owner: authUser.handle,
    p_friends: cleanHandles,
  });

  if (rpcError) {
    console.error("friends-sync rpc error:", rpcError.message);
    return errorResponse("Could not sync friendships.", 500);
  }

  const row = Array.isArray(stats) ? stats[0] : stats;
  return jsonResponse({
    ok: true,
    handle: authUser.handle,
    count: cleanHandles.length,
    addedCount: row && typeof row.added_count === "number" ? row.added_count : 0,
    removedCount: row && typeof row.removed_count === "number" ? row.removed_count : 0,
    friends: cleanHandles,
  });
});
