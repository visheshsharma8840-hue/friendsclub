/**
 * Handle validation, JSON body limits, and proxy-safe IP helpers
 * shared across Edge Functions.
 */
export const HANDLE_REGEX = /^[a-z0-9_.-]{3,24}$/;
export const MAX_BODY_BYTES = 64 * 1024; // 64 KB cap (1000 handles ~28 KB)

export function normalizeHandle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase();
}

export function isValidHandle(handle: string): boolean {
  return HANDLE_REGEX.test(handle);
}

export async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  const contentLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return null;
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return null;
  }

  if (rawText.length > MAX_BODY_BYTES) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Derive client IP without trusting the spoofable leftmost X-Forwarded-For entry.
 * On Supabase / Cloudflare Edge, `cf-connecting-ip` is set by the edge proxy.
 */
export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) {
    return cfIp.trim().slice(0, 64);
  }
  const realIp = req.headers.get("x-real-ip");
  if (realIp && realIp.trim()) {
    return realIp.trim().slice(0, 64);
  }
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1].slice(0, 64);
    }
  }
  return "unknown";
}
