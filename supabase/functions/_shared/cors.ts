/**
 * Shared CORS headers and JSON response helpers for Supabase Edge Functions.
 */
export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function handlePreflight(req: Request): Response | null {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  return null;
}

export function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

export function authFailureResponse(result: { status: string; message?: string }): Response {
  if (result.status === "rate_limited") {
    return errorResponse(result.message || "Too many requests. Please slow down.", 429);
  }
  if (result.status === "error") {
    return errorResponse(result.message || "Authentication service temporarily unavailable.", 503);
  }
  return errorResponse(result.message || "Authentication required.", 401);
}

export function rateLimitFailureResponse(status: "limited" | "error"): Response {
  if (status === "error") {
    return errorResponse("Rate limiter temporarily unavailable. Please try again.", 503);
  }
  return errorResponse("Too many requests. Please slow down.", 429);
}
