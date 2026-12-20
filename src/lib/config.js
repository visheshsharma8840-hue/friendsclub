/**
 * Public configuration for Codeforces Friend Graph.
 *
 * SECURITY NOTE:
 * Only put PUBLIC values here (your Supabase Project URL and public anon key).
 * NEVER put secret admin/server keys inside extension files!
 *
 * When SUPABASE_URL and SUPABASE_ANON_KEY are empty, the extension automatically
 * runs in Local Mode (Phase 1): Add/Remove friends works locally in browser storage
 * with no backend required. Once you fill these in, Cloud Mode (Phases 2-4) turns on.
 */
(function () {
  "use strict";

  const SUPABASE_URL = "https://wpwvdfoksqtpwbryvfjk.supabase.co"; // Example: "https://your-project-ref.supabase.co"
  const SUPABASE_ANON_KEY = "sb_publishable_KuqK11DLLGCS8nl43Gs1yg_uz3Ub3l7"; // Public anon key from Supabase Dashboard -> Settings -> API

  function isCloudConfigured() {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return false;
    if (SUPABASE_URL.includes("your-project-ref")) return false;
    try {
      const parsed = new URL(SUPABASE_URL);
      return parsed.protocol === "https:" && parsed.hostname.endsWith(".supabase.co");
    } catch {
      return false;
    }
  }

  globalThis.CFG_CONFIG = {
    SUPABASE_URL: SUPABASE_URL.replace(/\/+$/, ""),
    SUPABASE_ANON_KEY,
    isCloudConfigured,

    // How long to cache incoming friend list results before re-fetching (2 minutes).
    INCOMING_CACHE_TTL_MS: 2 * 60 * 1000,

    // How long to cache outgoing friend list results before re-fetching (1 minute).
    FRIENDS_CACHE_TTL_MS: 60 * 1000,

    // Network request timeout for backend API calls (12 seconds).
    REQUEST_TIMEOUT_MS: 12000,

    // Codeforces Settings page where users temporarily paste their verification code.
    CODEFORCES_SOCIAL_SETTINGS_URL: "https://codeforces.com/settings/social",
  };
})();
