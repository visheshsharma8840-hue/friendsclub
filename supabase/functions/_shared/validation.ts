/**
 * Handle validation, streaming JSON body limits, and proxy-safe IP helpers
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

/**
 * Stream-read request body and abort immediately once byte count exceeds MAX_BODY_BYTES
 * so oversized payloads cannot be buffered fully into memory.
 */
export async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  const contentLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return null;
  }

  let rawText = "";
  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        rawText += decoder.decode(value, { stream: true });
      }
      rawText += decoder.decode();
    } catch {
      return null;
    }
  } else {
    try {
      rawText = await req.text();
    } catch {
      return null;
    }
    if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
      return null;
    }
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
