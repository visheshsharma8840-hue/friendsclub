/**
 * POST /verify-finish
 * Body: { handle: string, code: string, challengeSecret: string }
 *
 * Security guarantees (v1.1.0):
 * - Requires the caller's secret `challengeSecret` (never placed on Codeforces),
 *   so anyone who sees the public verification code cannot hijack the account.
 * - Scopes lookups, attempts, and atomic consumption to (handle, secret_hash).
 * - Only increments `attempts` on an actual wrong-code guess (CF API errors and
 *   unsaved codes do NOT burn the user's 5 attempts).
 * - Uses global Codeforces API quota guard and rejects renamed handles.
 * - Detects re-registered released handles via registration_time_seconds and
 *   resets atomically via reset_user_for_reregistration RPC (checking errors!).
 * - Issues a 30-day multi-device session row in public.sessions (up to 5 active
 *   sessions per user, so verifying on a second browser won't sign out the first).
 */
import {
  handlePreflight,
  jsonResponse,
  errorResponse,
  rateLimitFailureResponse,
} from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import {
  constantTimeEqual,
  generateSessionToken,
  sha256Hex,
} from "../_shared/crypto.ts";
import { fetchCodeforcesUser } from "../_shared/codeforces.ts";
import { checkRateLimitStatus, maybeCleanupExpiredState } from "../_shared/rate-limit.ts";
import {
  getClientIp,
  isValidHandle,
  normalizeHandle,
  readJsonBody,
} from "../_shared/validation.ts";

const MAX_ATTEMPTS = 5;
const MAX_SESSIONS_PER_USER = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CODE_REGEX = /^CFG-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  const body = await readJsonBody(req);
  if (!body) {
    return errorResponse("Invalid or oversized JSON request body.", 400);
  }

  const handle = normalizeHandle(body.handle);
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const challengeSecret = typeof body.challengeSecret === "string" ? body.challengeSecret.trim() : "";

  if (!isValidHandle(handle)) {
    return errorResponse("Invalid Codeforces handle.", 400);
  }
  if (!CODE_REGEX.test(code)) {
    return errorResponse("Invalid verification code format.", 400);
  }
  if (!challengeSecret.startsWith("chs_") || challengeSecret.length < 32 || challengeSecret.length > 128) {
    return errorResponse("Missing verification challenge secret. Please start verification again.", 400);
  }

  const db = getAdminClient();
  const ip = getClientIp(req);

  const ipLimit = await checkRateLimitStatus(db, `verify-finish:ip:${ip}`, 15, 600);
  if (ipLimit !== "ok") {
    return rateLimitFailureResponse(ipLimit);
  }

  await maybeCleanupExpiredState(db);

  const secretHash = await sha256Hex(challengeSecret);

  const { data: challenge, error: fetchError } = await db
    .from("verification_challenges")
    .select("id, handle, code_hash, expires_at, attempts")
    .eq("handle", handle)
    .eq("secret_hash", secretHash)
    .maybeSingle();

  if (fetchError) {
    console.error("verify-finish db error:", fetchError.message);
    return errorResponse("Database error while checking challenge.", 500);
  }

  if (!challenge) {
    return errorResponse("No matching verification challenge found. Please start verification again.", 400);
  }

  if (Date.now() >= Date.parse(challenge.expires_at)) {
    await db
      .from("verification_challenges")
      .delete()
      .eq("handle", handle)
      .eq("secret_hash", secretHash);
    return errorResponse("Verification challenge expired. Please request a new code.", 400);
  }

  if (challenge.attempts >= MAX_ATTEMPTS) {
    await db
      .from("verification_challenges")
      .delete()
      .eq("handle", handle)
      .eq("secret_hash", secretHash);
    return errorResponse("Too many wrong code attempts. Please request a new code.", 429);
  }

  // Only increment attempts on a WRONG code guess (never on CF errors or unsaved profile).
  const submittedHash = await sha256Hex(code);
  if (!constantTimeEqual(submittedHash, challenge.code_hash)) {
    const { data: newAttempts } = await db.rpc("increment_challenge_attempt", {
      p_handle: handle,
      p_secret_hash: secretHash,
    });
    if (typeof newAttempts === "number" && newAttempts >= MAX_ATTEMPTS) {
      await db
        .from("verification_challenges")
        .delete()
        .eq("handle", handle)
        .eq("secret_hash", secretHash);
      return errorResponse("Too many wrong code attempts. Please request a new code.", 429);
    }
    return errorResponse("Verification code does not match the active challenge.", 400);
  }

  // Fetch live profile data from Codeforces API (guarded by global CF API quota).
  let cfUser;
  try {
    cfUser = await fetchCodeforcesUser(handle, db);
  } catch (err) {
    const status = (err as Error & { status?: number }).status || 502;
    return errorResponse(err instanceof Error ? err.message : "Codeforces lookup failed.", status);
  }

  const canonicalHandle = normalizeHandle(cfUser.handle);
  if (canonicalHandle && canonicalHandle !== handle) {
    return errorResponse(
      `This handle now redirects to "${cfUser.handle}". Please verify using your current handle.`,
      400
    );
  }

  const orgValue = (cfUser.organization || "").trim();
  const firstNameValue = (cfUser.firstName || "").trim();

  if (orgValue !== code && firstNameValue !== code) {
    return errorResponse(
      `Code not found yet on ${handle}'s profile. Set Organization or First Name (English) to "${code}" in Codeforces Social Settings, save, and try again.`,
      400
    );
  }

  // Atomically consume the challenge (requires BOTH matching code_hash and secret_hash).
  const { data: consumed, error: consumeError } = await db.rpc("consume_verification_challenge", {
    p_handle: handle,
    p_code_hash: submittedHash,
    p_secret_hash: secretHash,
  });

  if (consumeError) {
    console.error("consume_verification_challenge rpc error:", consumeError.message);
    return errorResponse("Could not finalize verification challenge.", 500);
  }

  if (!consumed) {
    return errorResponse("Verification challenge expired or was already used. Start again.", 400);
  }

  const currentRegTime =
    typeof cfUser.registrationTimeSeconds === "number" &&
    Number.isFinite(cfUser.registrationTimeSeconds)
      ? Math.floor(cfUser.registrationTimeSeconds)
      : null;

  const { data: existingUser, error: existingErr } = await db
    .from("users")
    .select("registration_time_seconds")
    .eq("handle", handle)
    .maybeSingle();

  if (existingErr) {
    console.error("verify-finish existing user error:", existingErr.message);
    return errorResponse("Could not verify account status.", 500);
  }

  const prevRegTime =
    existingUser && existingUser.registration_time_seconds !== null && typeof existingUser.registration_time_seconds !== "undefined"
      ? Number(existingUser.registration_time_seconds)
      : null;

  if (currentRegTime !== null && prevRegTime !== null && prevRegTime !== currentRegTime) {
    // Different Codeforces account now owns this handle: atomically wipe sessions & friendships!
    const { error: resetErr } = await db.rpc("reset_user_for_reregistration", {
      p_handle: handle,
      p_new_reg_time: currentRegTime,
    });
    if (resetErr) {
      console.error("reset_user_for_reregistration rpc error:", resetErr.message);
      return errorResponse("Could not safely reset re-registered handle.", 500);
    }
  }

  // On every successful verification with a known registration time, remove
  // any incoming friendships created before this account existed — even if
  // there was no earlier user row for this handle.
  if (currentRegTime !== null) {
    const { error: staleErr } = await db.rpc("cleanup_stale_incoming_friendships", {
      p_handle: handle,
      p_reg_time_seconds: currentRegTime,
    });
    if (staleErr) {
      console.error("cleanup_stale_incoming_friendships rpc error:", staleErr.message);
      return errorResponse("Could not safely verify incoming friendships.", 500);
    }
  }

  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  // Never overwrite a stored non-null registration_time_seconds with null.
  const userUpsert: Record<string, unknown> = {
    handle,
    verified_at: nowIso,
    reg_checked_at: nowIso,
  };
  if (currentRegTime !== null) {
    userUpsert.registration_time_seconds = currentRegTime;
  } else if (prevRegTime === null) {
    userUpsert.registration_time_seconds = null;
  }

  const { error: userError } = await db.from("users").upsert(
    userUpsert,
    { onConflict: "handle" }
  );

  if (userError) {
    console.error("verify-finish user upsert error:", userError.message);
    return errorResponse("Could not save verified account.", 500);
  }

  // Prune expired sessions and cap active sessions per user (keeping oldest evicted).
  await db.from("sessions").delete().eq("handle", handle).lte("expires_at", nowIso);
  const { data: existingSessions } = await db
    .from("sessions")
    .select("token_hash, created_at")
    .eq("handle", handle)
    .order("created_at", { ascending: true });

  if (Array.isArray(existingSessions) && existingSessions.length >= MAX_SESSIONS_PER_USER) {
    const toRemove = existingSessions
      .slice(0, existingSessions.length - MAX_SESSIONS_PER_USER + 1)
      .map((s) => s.token_hash);
    await db.from("sessions").delete().in("token_hash", toRemove);
  }

  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);

  const { error: sessionInsertError } = await db.from("sessions").insert({
    token_hash: tokenHash,
    handle,
    expires_at: expiresAt,
    created_at: nowIso,
    last_used_at: nowIso,
  });

  if (sessionInsertError) {
    console.error("verify-finish session insert error:", sessionInsertError.message);
    return errorResponse("Could not create session token.", 500);
  }

  return jsonResponse({
    handle,
    token,
    verifiedAt: nowIso,
    expiresAt,
  });
});
