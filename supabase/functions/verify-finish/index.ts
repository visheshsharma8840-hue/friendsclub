/**
 * POST /verify-finish
 * Body: { handle: string, code: string }
 *
 * Verifies ownership by fetching the user's public Codeforces profile via the
 * official Codeforces API and checking whether `organization` or `firstName`
 * exactly matches the active challenge code (trimmed).
 *
 * Security guarantees:
 * - Fail-closed IP rate limiting
 * - Atomic attempt counter increment (blocks parallel brute-force races)
 * - Rejects renamed/redirected stale handles (canonicalHandle !== handle)
 * - Atomic single-use challenge consumption (DELETE ... RETURNING) BEFORE
 *   issuing/rotating a session token
 * - Detects re-registered released handles via registration_time_seconds and
 *   wipes prior friendships so a new owner never inherits private incoming data
 * - Stores ONLY the SHA-256 hash of the new 256-bit random session token
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { constantTimeEqual, generateSessionToken, sha256Hex } from "../_shared/crypto.ts";
import { fetchCodeforcesUser } from "../_shared/codeforces.ts";
import { checkRateLimit } from "../_shared/rate-limit.ts";
import {
  getClientIp,
  isValidHandle,
  normalizeHandle,
  readJsonBody,
} from "../_shared/validation.ts";

const MAX_ATTEMPTS = 5;
const CODE_REGEX = /^CFG-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

Deno.serve(async (req: Request) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  const body = await readJsonBody(req);
  if (!body) {
    return errorResponse("Invalid JSON request body.", 400);
  }

  const handle = normalizeHandle(body.handle);
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";

  if (!isValidHandle(handle)) {
    return errorResponse("Invalid Codeforces handle.", 400);
  }
  if (!CODE_REGEX.test(code)) {
    return errorResponse("Invalid verification code format.", 400);
  }

  const db = getAdminClient();
  const ip = getClientIp(req);

  const ipAllowed = await checkRateLimit(db, `verify-finish:ip:${ip}`, 15, 600, { failClosed: true });
  if (!ipAllowed) {
    return errorResponse("Too many verification attempts. Please wait a few minutes.", 429);
  }

  const { data: challenge, error: fetchError } = await db
    .from("verification_challenges")
    .select("handle, code_hash, expires_at, attempts")
    .eq("handle", handle)
    .maybeSingle();

  if (fetchError) {
    console.error("verify-finish db error:", fetchError.message);
    return errorResponse("Database error while checking challenge.", 500);
  }

  if (!challenge) {
    return errorResponse("No active verification challenge for this handle. Start again.", 400);
  }

  if (Date.now() >= Date.parse(challenge.expires_at)) {
    await db.from("verification_challenges").delete().eq("handle", handle);
    return errorResponse("Verification challenge expired. Please request a new code.", 400);
  }

  // Atomically increment attempt counter to prevent parallel brute-force bypasses.
  const { data: newAttempts, error: attemptError } = await db.rpc("increment_challenge_attempt", {
    p_handle: handle,
  });

  if (attemptError) {
    console.error("increment_challenge_attempt rpc error:", attemptError.message);
    return errorResponse("Could not process verification attempt.", 500);
  }

  if (newAttempts === null || typeof newAttempts !== "number") {
    return errorResponse("Verification challenge expired or was already used. Start again.", 400);
  }

  if (newAttempts > MAX_ATTEMPTS) {
    await db.from("verification_challenges").delete().eq("handle", handle);
    return errorResponse("Too many failed attempts. Please request a new code.", 429);
  }

  const submittedHash = await sha256Hex(code);
  if (!constantTimeEqual(submittedHash, challenge.code_hash)) {
    return errorResponse("Verification code does not match the active challenge.", 400);
  }

  // Fetch live profile data from Codeforces API.
  let cfUser;
  try {
    cfUser = await fetchCodeforcesUser(handle);
  } catch (err) {
    const status = (err as Error & { status?: number }).status === 404 ? 404 : 502;
    return errorResponse(err instanceof Error ? err.message : "Codeforces lookup failed.", status);
  }

  // Reject stale renamed handles (Codeforces API redirects to the current handle).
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

  // Atomically consume the challenge BEFORE minting/rotating the session token.
  // Guarantees strictly single-use even if two verify-finish requests race.
  const { data: consumed, error: consumeError } = await db.rpc("consume_verification_challenge", {
    p_handle: handle,
    p_code_hash: submittedHash,
  });

  if (consumeError) {
    console.error("consume_verification_challenge rpc error:", consumeError.message);
    return errorResponse("Could not finalize verification challenge.", 500);
  }

  if (!consumed) {
    return errorResponse("Verification challenge expired or was already used. Start again.", 400);
  }

  // Protect against a released handle being re-registered by someone else.
  const currentRegTime =
    typeof cfUser.registrationTimeSeconds === "number" &&
    Number.isFinite(cfUser.registrationTimeSeconds)
      ? Math.floor(cfUser.registrationTimeSeconds)
      : null;

  if (currentRegTime !== null) {
    const { data: existingUser } = await db
      .from("users")
      .select("registration_time_seconds")
      .eq("handle", handle)
      .maybeSingle();

    const prevRegTime =
      existingUser && existingUser.registration_time_seconds !== null
        ? Number(existingUser.registration_time_seconds)
        : null;

    if (prevRegTime !== null && prevRegTime !== currentRegTime) {
      // Different Codeforces account now owns this handle: wipe old private graph!
      await db.from("friendships").delete().or(`owner.eq.${handle},friend.eq.${handle}`);
    }
  }

  // Issue a new opaque CSPRNG token and store ONLY its SHA-256 hash.
  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);
  const verifiedAt = new Date().toISOString();

  const { error: userError } = await db
    .from("users")
    .upsert(
      {
        handle,
        token_hash: tokenHash,
        verified_at: verifiedAt,
        registration_time_seconds: currentRegTime,
      },
      { onConflict: "handle" }
    );

  if (userError) {
    console.error("verify-finish user upsert error:", userError.message);
    return errorResponse("Could not save verified account.", 500);
  }

  return jsonResponse({
    handle,
    token,
    verifiedAt,
  });
});
