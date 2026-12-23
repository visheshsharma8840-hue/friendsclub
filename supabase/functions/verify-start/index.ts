/**
 * POST /verify-start
 * Body: { handle: string }
 *
 * Security guarantees (v1.1.0):
 * - Checks IP rate limit FIRST so blocked IPs cannot burn a target handle's limit.
 * - Fails closed (503) if the rate limiter errors.
 * - Uses a global Codeforces API quota guard (cf-api:global).
 * - Rejects renamed/redirected stale handles.
 * - NEVER touches public.users or revokes/overwrites existing session tokens.
 * - Supports multiple concurrent challenges per handle (up to 5 active), bound
 *   to a CSPRNG `challengeSecret` returned ONLY to this browser — strangers who
 *   see the code on Codeforces cannot redeem it or overwrite this challenge.
 */
import {
  handlePreflight,
  jsonResponse,
  errorResponse,
  rateLimitFailureResponse,
} from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import {
  generateChallengeSecret,
  generateVerificationCode,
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

const CHALLENGE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_ACTIVE_CHALLENGES_PER_HANDLE = 5;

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
  if (!isValidHandle(handle)) {
    return errorResponse(
      "Invalid Codeforces handle. Use 3-24 characters (letters, digits, _, -, .).",
      400
    );
  }

  const db = getAdminClient();
  const ip = getClientIp(req);

  // Check IP rate limit FIRST so a blocked IP cannot drain a handle's quota.
  const ipLimit = await checkRateLimitStatus(db, `verify-start:ip:${ip}`, 10, 600);
  if (ipLimit !== "ok") {
    return rateLimitFailureResponse(ipLimit);
  }

  const handleLimit = await checkRateLimitStatus(db, `verify-start:handle:${handle}`, 5, 600);
  if (handleLimit !== "ok") {
    return rateLimitFailureResponse(handleLimit);
  }

  await maybeCleanupExpiredState(db);

  // Confirm the handle exists on Codeforces (guarded by global CF API quota).
  let cfUser;
  try {
    cfUser = await fetchCodeforcesUser(handle, db);
  } catch (err) {
    const status = (err as Error & { status?: number }).status || 502;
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

  // Prune only expired challenges for this handle; never overwrite active ones.
  await db
    .from("verification_challenges")
    .delete()
    .eq("handle", handle)
    .lte("expires_at", new Date().toISOString());

  const { count: activeCount, error: countError } = await db
    .from("verification_challenges")
    .select("id", { count: "exact", head: true })
    .eq("handle", handle)
    .gt("expires_at", new Date().toISOString());

  if (countError) {
    console.error("verify-start count error:", countError.message);
    return errorResponse("Could not create verification challenge.", 500);
  }

  if (typeof activeCount === "number" && activeCount >= MAX_ACTIVE_CHALLENGES_PER_HANDLE) {
    return errorResponse(
      "Too many pending verification challenges for this handle. Wait a few minutes and try again.",
      429
    );
  }

  const code = generateVerificationCode();
  const challengeSecret = generateChallengeSecret();
  const codeHash = await sha256Hex(code);
  const secretHash = await sha256Hex(challengeSecret);
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();

  const { error } = await db.from("verification_challenges").insert({
    handle,
    code_hash: codeHash,
    secret_hash: secretHash,
    expires_at: expiresAt,
    attempts: 0,
    created_at: new Date().toISOString(),
  });

  if (error) {
    console.error("verify-start db error:", error.message);
    return errorResponse("Could not create verification challenge.", 500);
  }

  return jsonResponse({
    handle,
    code,
    challengeSecret,
    expiresAt,
    field: "organization or firstName",
  });
});
