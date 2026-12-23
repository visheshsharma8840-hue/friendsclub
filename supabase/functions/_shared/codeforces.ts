/**
 * Codeforces Public API helper with global quota guard.
 */
import type { SupabaseClient } from "./db.ts";
import { checkRateLimitStatus } from "./rate-limit.ts";

export interface CodeforcesUser {
  handle: string;
  firstName?: string;
  lastName?: string;
  organization?: string;
  registrationTimeSeconds?: number;
}

export async function fetchCodeforcesUser(
  handle: string,
  db?: SupabaseClient
): Promise<CodeforcesUser> {
  // Global quota guard so distributed IPs cannot exhaust Codeforces API limits for everyone.
  if (db) {
    const quota = await checkRateLimitStatus(db, "cf-api:global", 60, 60, { failClosed: true });
    if (quota !== "ok") {
      const err = new Error("Verification is busy right now. Please try again in a minute.");
      (err as Error & { status?: number }).status = quota === "limited" ? 429 : 503;
      throw err;
    }
  }

  const url = `https://codeforces.com/api/user.info?handles=${encodeURIComponent(handle)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "Accept": "application/json",
      },
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Codeforces API timed out. Please try again.");
    }
    throw new Error("Could not reach Codeforces API.");
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 429 || response.status === 503) {
    const err = new Error("Codeforces API is rate-limiting requests. Please wait a few seconds and retry.");
    (err as Error & { status?: number }).status = 503;
    throw err;
  }

  let data: { status?: string; comment?: string; result?: CodeforcesUser[] };
  try {
    data = await response.json();
  } catch {
    throw new Error("Received an invalid response from Codeforces API.");
  }

  if (data.status !== "OK" || !Array.isArray(data.result) || data.result.length === 0) {
    const comment = data.comment || "";
    if (comment.toLowerCase().includes("not found")) {
      const notFoundError = new Error(`Codeforces handle "${handle}" was not found.`);
      (notFoundError as Error & { status?: number }).status = 404;
      throw notFoundError;
    }
    throw new Error(comment || "Codeforces API returned an error.");
  }

  return data.result[0];
}
