/**
 * POST /verify-finish
 * Body: { handle: string, code: string }
 *
 * Verifies ownership by fetching the user's public Codeforces profile via the
 * official Codeforces API and checking whether `organization` or `firstName`
 * exactly matches the active challenge code (trimmed).
 *
 * On success:
 * - Deletes the used challenge (prevents replay attacks)
 * - Generates a fresh 256-bit random session token
 * - Stores ONLY the SHA-256 hash in public.users
 * - Returns the plaintext token once to the client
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
  if (!/^CFG-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    return errorResponse("Invalid verification code format.", 400);
  }

  const db = getAdminClient();
  const ip = getClientIp(req);

  const ipAllowed = await checkRateLimit(db, `verify-finish:ip:${ip}`, 15, 600);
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

  if (challenge.attempts >= MAX_ATTEMPTS) {
    await db.from("verification_challenges").delete().eq("handle", handle);
    return errorResponse("Too many failed attempts. Please request a new code.", 429);
  }

  // Track every attempt against this challenge.
  await db
    .from("verification_challenges")
    .update({ attempts: challenge.attempts + 1 })
    .eq("handle", handle);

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

  const orgValue = (cfUser.organization || "").trim();
  const firstNameValue = (cfUser.firstName || "").trim();

  if (orgValue !== code && firstNameValue !== code) {
    return errorResponse(
      `Code not found yet on ${handle}'s profile. Set Organization or First Name (English) to "${code}" in Codeforces Social Settings, save, and try again.`,
      400
    );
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
      },
      { onConflict: "handle" }
    );

  if (userError) {
    console.error("verify-finish user upsert error:", userError.message);
    return errorResponse("Could not save verified account.", 500);
  }

  // Consume the challenge so it cannot be replayed.
  await db.from("verification_challenges").delete().eq("handle", handle);

  return jsonResponse({
    handle,
    token,
    verifiedAt,
  });
});
