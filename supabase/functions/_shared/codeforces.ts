/**
 * Codeforces Public API helper.
 *
 * Verified live against https://codeforces.com/api/user.info?handles=tourist:
 * Returned User objects include `handle`, `firstName`, `lastName`, and `organization`.
 */

export interface CodeforcesUser {
  handle: string;
  firstName?: string;
  lastName?: string;
  organization?: string;
  registrationTimeSeconds?: number;
}

export async function fetchCodeforcesUser(handle: string): Promise<CodeforcesUser> {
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
    throw new Error("Codeforces API is rate-limiting requests. Please wait a few seconds and retry.");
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
