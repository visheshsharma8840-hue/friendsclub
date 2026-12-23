/**
 * POST /friend-add
 * Requires: Authorization: Bearer <token>
 * Body: { friend: string }
 *
 * Security:
 * - `owner` is ALWAYS taken from the verified session token (never from the body).
 * - Duplicate additions are harmlessly prevented by the composite PK (owner, friend).
 * - Self-friending is rejected.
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

  const allowed = await checkRateLimit(db, `friend-add:${authUser.handle}`, 60, 60);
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

  if (friend === authUser.handle) {
    return errorResponse("You cannot add yourself as a friend.", 400);
  }

  // Enforce the same 1,000-friend cap as /friends-sync to prevent unbounded inserts.
  const { count: existingCount, error: countError } = await db
    .from("friendships")
    .select("friend", { count: "exact", head: true })
    .eq("owner", authUser.handle);

  if (countError) {
    console.error("friend-add count error:", countError.message);
    return errorResponse("Could not verify friend limit.", 500);
  }

  if (typeof existingCount === "number" && existingCount >= 1000) {
    return errorResponse("Maximum friend limit (1000) reached.", 400);
  }

  // Insert with ignoreDuplicates so duplicate adds never throw errors.
  const { data: inserted, error: insertError } = await db
    .from("friendships")
    .upsert(
      { owner: authUser.handle, friend },
      { onConflict: "owner,friend", ignoreDuplicates: true }
    )
    .select("friend");

  if (insertError) {
    console.error("friend-add db error:", insertError.message);
    return errorResponse("Could not save friendship.", 500);
  }

  const { data: rows, error: listError } = await db
    .from("friendships")
    .select("friend")
    .eq("owner", authUser.handle)
    .order("friend", { ascending: true });

  if (listError) {
    console.error("friend-add list error:", listError.message);
    return errorResponse("Friend added, but could not refresh list.", 500);
  }

  const friends = (rows || []).map((r) => r.friend);
  return jsonResponse({
    ok: true,
    added: Array.isArray(inserted) && inserted.length > 0,
    friend,
    friends,
  });
});
