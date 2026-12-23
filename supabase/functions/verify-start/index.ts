/**
 * POST /verify-start
 * Body: { handle: string }
 *
 * Generates a short-lived (10 minute) random verification code for a Codeforces
 * handle. Only the SHA-256 hash of the code is stored in PostgreSQL.
 */
import { handlePreflight, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { getAdminClient } from "../_shared/db.ts";
import { generateVerificationCode, sha256Hex } from "../_shared/crypto.ts";
import { fetchCodeforcesUser } from "../_shared/codeforces.ts";
import { checkRateLimit } from "../_shared/rate-limit.ts";
import {
  getClientIp,
  isValidHandle,
  normalizeHandle,
  readJsonBody,
} from "../_shared/validation.ts";

const CHALLENGE_TTL_MS = 10 * 60 * 1000; // 10 minutes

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
  if (!isValidHandle(handle)) {
    return errorResponse(
      "Invalid Codeforces handle. Use 3-24 characters (letters, digits, _, -, .).",
      400
    );
  }

  const db = getAdminClient();
  const ip = getClientIp(req);

  const ipAllowed = await checkRateLimit(db, `verify-start:ip:${ip}`, 10, 600, { failClosed: true });
  const handleAllowed = await checkRateLimit(db, `verify-start:handle:${handle}`, 5, 600, { failClosed: true });
  if (!ipAllowed || !handleAllowed) {
    return errorResponse("Too many verification requests. Please wait a few minutes.", 429);
  }

  // Confirm the handle actually exists on Codeforces before creating a challenge.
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

  const code = generateVerificationCode();
  const codeHash = await sha256Hex(code);
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();

  const { error } = await db
    .from("verification_challenges")
    .upsert(
      {
        handle,
        code_hash: codeHash,
        expires_at: expiresAt,
        attempts: 0,
        created_at: new Date().toISOString(),
      },
      { onConflict: "handle" }
    );

  if (error) {
    console.error("verify-start db error:", error.message);
    return errorResponse("Could not create verification challenge.", 500);
  }

  return jsonResponse({
    handle,
    code,
    expiresAt,
    field: "organization or firstName",
  });
});
