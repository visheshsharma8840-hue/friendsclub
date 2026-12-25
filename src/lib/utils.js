/**
 * Shared utility helpers for Friend'sClub.
 * Pure, dependency-free functions used by content scripts, background, and popup.
 */
(function () {
  "use strict";

  // Codeforces handles: 3-24 characters, letters, digits, underscore, hyphen, dot.
  const HANDLE_REGEX = /^[a-zA-Z0-9_.-]{3,24}$/;
  const ALLOWED_HOSTS = new Set(["codeforces.com", "www.codeforces.com"]);

  /**
   * Normalize a Codeforces handle for consistent storage and comparisons.
   */
  function normalizeHandle(handle) {
    if (typeof handle !== "string") return "";
    return handle.trim().toLowerCase();
  }

  /**
   * Check whether a string is a syntactically valid Codeforces handle.
   */
  function isValidHandle(handle) {
    if (typeof handle !== "string") return false;
    return HANDLE_REGEX.test(handle.trim());
  }

  /**
   * Extract the Codeforces handle from a profile URL, or return null if the URL
   * is not a main profile page (for example, /profile/tourist/friends returns null).
   */
  function extractHandleFromUrl(urlString) {
    if (typeof urlString !== "string") return null;
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null;

    // Match exactly /profile/<handle> with an optional trailing slash.
    const match = parsed.pathname.match(/^\/profile\/([^/]+)\/?$/);
    if (!match) return null;

    let decoded;
    try {
      decoded = decodeURIComponent(match[1]);
    } catch {
      return null;
    }

    if (!isValidHandle(decoded)) return null;
    return decoded;
  }

  /**
   * Build a safe Codeforces profile link for a handle.
   */
  function getProfileUrl(handle) {
    const normalized = normalizeHandle(handle);
    if (!isValidHandle(normalized)) return "https://codeforces.com/";
    return `https://codeforces.com/profile/${encodeURIComponent(normalized)}`;
  }

  /**
   * Format a timestamp into a short, readable relative string.
   */
  function formatRelativeTime(timestampMs) {
    const num = Number(timestampMs);
    if (!Number.isFinite(num) || num <= 0) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - num) / 1000));
    if (diffSec < 10) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  /**
   * Format remaining time until an expiry ISO string or epoch ms (e.g., "09:42").
   */
  function formatCountdown(expiresAt) {
    const target = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
    if (!Number.isFinite(target)) return "";
    const remainingSec = Math.max(0, Math.ceil((target - Date.now()) / 1000));
    const mins = String(Math.floor(remainingSec / 60)).padStart(2, "0");
    const secs = String(remainingSec % 60).padStart(2, "0");
    return `${mins}:${secs}`;
  }

  /**
   * Safe DOM element factory (uses textContent, never innerHTML).
   */
  function createEl(tag, options, children) {
    const node = document.createElement(tag);
    if (options && typeof options === "object") {
      if (options.className) node.className = options.className;
      if (options.id) node.id = options.id;
      if (typeof options.text === "string") node.textContent = options.text;
      if (options.attrs && typeof options.attrs === "object") {
        for (const [key, value] of Object.entries(options.attrs)) {
          if (value !== null && typeof value !== "undefined") {
            node.setAttribute(key, String(value));
          }
        }
      }
      if (options.on && typeof options.on === "object") {
        for (const [event, handler] of Object.entries(options.on)) {
          if (typeof handler === "function") {
            node.addEventListener(event, handler);
          }
        }
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (!child) continue;
        node.appendChild(
          typeof child === "string" ? document.createTextNode(child) : child
        );
      }
    }
    return node;
  }

  // Single source of truth for the invite link shown in the "See who" panel.
  // Button and invite line stay hidden while this string is empty.
  const STORE_URL = "https://addons.mozilla.org/firefox/addon/friend-sclub/";

  const SYNC_CONSENT_MAIN =
    "Sync your friends. It's a club rule. Verified members you add can see that you added them.";
  const SYNC_CONSENT_SUB = "Your Codeforces friends list is uploaded.";
  const SYNC_CONSENT_TEXT = SYNC_CONSENT_MAIN;

  const LOCAL_SYNC_NOTICE_TEXT =
    "Saved in this browser only. Not uploaded.";

  const MAX_SYNC_HANDLES = 1000;
  const RANK_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  const RANK_FETCH_DELAY_MS = 2000; // Minimum 2s between Codeforces API calls
  const RANK_BATCH_SIZE = 50;

  function normalizeThemeMode(mode) {
    if (mode === "light" || mode === "dark" || mode === "auto") return mode;
    return "auto";
  }

  function parseRgbColor(cssColor) {
    if (typeof cssColor !== "string") return null;
    const trimmed = cssColor.trim().toLowerCase();
    if (!trimmed || trimmed === "transparent") return { r: 0, g: 0, b: 0, a: 0 };

    const rgbMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
    if (rgbMatch) {
      return {
        r: Number(rgbMatch[1]),
        g: Number(rgbMatch[2]),
        b: Number(rgbMatch[3]),
        a: typeof rgbMatch[4] === "undefined" ? 1 : Number(rgbMatch[4]),
      };
    }

    const modernMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
    if (modernMatch) {
      let a = 1;
      if (modernMatch[4]) {
        a = modernMatch[4].endsWith("%") ? Number(modernMatch[4].slice(0, -1)) / 100 : Number(modernMatch[4]);
      }
      return {
        r: Number(modernMatch[1]),
        g: Number(modernMatch[2]),
        b: Number(modernMatch[3]),
        a,
      };
    }

    const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
    if (hexMatch) {
      const hex = hexMatch[1];
      if (hex.length === 3) {
        return {
          r: parseInt(hex[0] + hex[0], 16),
          g: parseInt(hex[1] + hex[1], 16),
          b: parseInt(hex[2] + hex[2], 16),
          a: 1,
        };
      }
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }

    return null;
  }

  function isColorDark(rgb) {
    if (!rgb) return false;
    const luminance = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    return luminance < 128;
  }

  /**
   * Detect Codeforces' actual rendered theme by inspecting computed background colors
   * (handles Dark Reader, Stylus, or any other theme extension).
   */
  function detectPageTheme(doc, win) {
    const rootDoc = doc || (typeof document !== "undefined" ? document : null);
    const rootWin = win || (typeof window !== "undefined" ? window : null);
    if (!rootDoc || !rootWin || typeof rootWin.getComputedStyle !== "function") {
      return "light";
    }

    const candidates = [
      rootDoc.getElementById ? rootDoc.getElementById("body") : null,
      rootDoc.body || null,
      rootDoc.getElementById ? rootDoc.getElementById("pageContent") : null,
      rootDoc.documentElement || null,
    ];

    for (const el of candidates) {
      if (!el) continue;
      let color;
      try {
        color = rootWin.getComputedStyle(el).backgroundColor;
      } catch {
        continue;
      }
      const rgb = parseRgbColor(color);
      if (rgb && rgb.a > 0.1) {
        return isColorDark(rgb) ? "dark" : "light";
      }
    }

    return "light";
  }

  function resolveEffectiveTheme(mode, lastPageTheme, prefersDark) {
    const normalized = normalizeThemeMode(mode);
    if (normalized === "light" || normalized === "dark") return normalized;
    if (lastPageTheme === "light" || lastPageTheme === "dark") return lastPageTheme;
    return prefersDark ? "dark" : "light";
  }

  function getRankClass(rank) {
    if (typeof rank !== "string") return "cfg-rank-unrated";
    const key = rank.trim().toLowerCase();
    switch (key) {
      case "newbie":
        return "cfg-rank-newbie";
      case "pupil":
        return "cfg-rank-pupil";
      case "specialist":
        return "cfg-rank-specialist";
      case "expert":
        return "cfg-rank-expert";
      case "candidate master":
        return "cfg-rank-candidate-master";
      case "master":
      case "international master":
        return "cfg-rank-master";
      case "grandmaster":
      case "international grandmaster":
        return "cfg-rank-grandmaster";
      case "legendary grandmaster":
        return "cfg-rank-legendary-grandmaster";
      default:
        return "cfg-rank-unrated";
    }
  }

  /**
   * Build safe DOM element for a handle colored by its Codeforces rank.
   * For legendary grandmaster, wraps the first letter in .cfg-lgm-first.
   */
  function createRankHandleNode(handle, rank) {
    const text = String(handle || "");
    const cls = getRankClass(rank);
    if (cls === "cfg-rank-legendary-grandmaster" && text.length > 0) {
      return createEl("span", { className: cls }, [
        createEl("span", { className: "cfg-lgm-first", text: text[0] }),
        text.slice(1),
      ]);
    }
    return createEl("span", { className: cls, text });
  }

  function extractMissingHandleFromComment(comment) {
    if (typeof comment !== "string") return null;
    const match = comment.match(/user\s+with\s+handle\s+([^\s]+)\s+not\s+found/i);
    if (!match) return null;
    const candidate = match[1].replace(/[.,;:]+$/, "");
    return isValidHandle(candidate) ? normalizeHandle(candidate) : null;
  }

  function buildRankBatchUrl(handles) {
    const encoded = handles.map((h) => encodeURIComponent(normalizeHandle(h))).join(";");
    return `https://codeforces.com/api/user.info?handles=${encoded}`;
  }

  /**
   * Fetch public Codeforces ranks in batches with minimum spacing between requests.
   * Handles missing/renamed handles in a batch without losing the rest of the batch,
   * and stops gracefully on network/rate-limit errors without throwing or endless retries.
   */
  async function fetchRanksBatched(handles, options = {}) {
    const fetchFn = options.fetchFn || (typeof fetch === "function" ? fetch : null);
    const sleepFn = options.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const nowFn = options.nowFn || (() => Date.now());
    const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : RANK_FETCH_DELAY_MS;
    const batchSize = Number.isFinite(options.batchSize) && options.batchSize > 0
      ? Math.floor(options.batchSize)
      : RANK_BATCH_SIZE;
    const maxRetriesPerBatch = Number.isFinite(options.maxRetriesPerBatch)
      ? Math.max(0, Math.floor(options.maxRetriesPerBatch))
      : 10;
    const onBatch = typeof options.onBatch === "function" ? options.onBatch : null;

    const clean = [
      ...new Set(
        (Array.isArray(handles) ? handles : [])
          .map(normalizeHandle)
          .filter(isValidHandle)
      ),
    ];

    const ranks = {};
    const attempted = [];
    if (!fetchFn || clean.length === 0) {
      return { ranks, attempted, failed: false };
    }

    let lastRequestAt = Number.isFinite(options.lastRequestAt) ? options.lastRequestAt : 0;
    let failed = false;

    for (let i = 0; i < clean.length && !failed; i += batchSize) {
      let batch = clean.slice(i, i + batchSize);
      let retries = 0;

      while (batch.length > 0) {
        if (lastRequestAt > 0 && delayMs > 0) {
          const waitMs = delayMs - (nowFn() - lastRequestAt);
          if (waitMs > 0) {
            await sleepFn(waitMs);
          }
        }

        lastRequestAt = nowFn();
        for (const h of batch) {
          if (!attempted.includes(h)) attempted.push(h);
        }

        let response;
        try {
          response = await fetchFn(buildRankBatchUrl(batch));
        } catch {
          failed = true;
          break;
        }

        let data = null;
        try {
          data = await response.json();
        } catch {
          failed = true;
          break;
        }

        if (response.ok && data && data.status === "OK" && Array.isArray(data.result)) {
          const batchRanks = {};
          const found = new Set();
          for (const user of data.result) {
            const h = normalizeHandle(user && user.handle);
            if (!isValidHandle(h)) continue;
            found.add(h);
            const r = typeof user.rank === "string" && user.rank.trim()
              ? user.rank.trim().toLowerCase()
              : null;
            ranks[h] = r;
            batchRanks[h] = r;
          }
          // Any handle requested that wasn't returned stays cached as null (unrated/unknown).
          for (const h of batch) {
            if (!found.has(h)) {
              ranks[h] = null;
              batchRanks[h] = null;
            }
          }
          if (onBatch) onBatch(batchRanks);
          break;
        }

        const missing = extractMissingHandleFromComment(data && data.comment);
        if (missing && batch.includes(missing) && retries < maxRetriesPerBatch) {
          retries += 1;
          ranks[missing] = null;
          if (onBatch) onBatch({ [missing]: null });
          batch = batch.filter((h) => h !== missing);
          continue;
        }

        // Non-recoverable error (rate limit, 5xx, malformed comment, or retry limit hit).
        failed = true;
        break;
      }
    }

    return { ranks, attempted, failed, lastRequestAt };
  }

  /**
   * Return true when the URL is a Codeforces friends list page (/friends or /friends/page/N).
   */
  function isFriendsPageUrl(urlString) {
    if (typeof urlString !== "string") return false;
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return /^\/friends(\/page\/\d+)?\/?$/.test(parsed.pathname);
  }

  /**
   * Parse "Friend of: N users" text and return the integer count N, or null.
   */
  function parseFriendOfCount(text) {
    if (typeof text !== "string") return null;
    const match = text.match(/friend\s+of:\s*([\d,\s]+)\s*user/i);
    if (!match) return null;
    const digits = match[1].replace(/[,\s]/g, "");
    if (!/^\d+$/.test(digits)) return null;
    return Number.parseInt(digits, 10);
  }

  /**
   * Extract a Codeforces handle from a relative or absolute /profile/<handle> href.
   */
  function extractHandleFromHref(href) {
    if (typeof href !== "string") return null;
    const match = href.match(/^(?:https?:\/\/(?:www\.)?codeforces\.com)?\/profile\/([^/?#]+)\/?(?:[?#].*)?$/i);
    if (!match) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    return isValidHandle(decoded) ? decoded : null;
  }

  /**
   * Detect the currently logged-in Codeforces handle from the top-right header
   * (the profile link next to "Logout"). UI hint only — never used for auth.
   */
  function extractLoggedInHandle(doc) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelector !== "function") return null;

    // Look inside #header .lang-chooser first, specifically in the container with Logout.
    const header = root.querySelector("#header") || root;
    const logoutLink = header.querySelector('a[href*="logout" i]');
    if (logoutLink && logoutLink.parentElement) {
      const links = logoutLink.parentElement.querySelectorAll('a[href*="/profile/"]');
      for (const link of links) {
        const handle = extractHandleFromHref(link.getAttribute("href") || "");
        if (handle) return normalizeHandle(handle);
      }
    }

    // Fallback: look inside .lang-chooser only if a Logout link exists anywhere in it.
    const langChooser = header.querySelector(".lang-chooser");
    if (langChooser && langChooser.querySelector('a[href*="logout" i]')) {
      const link = langChooser.querySelector('a[href*="/profile/"]');
      if (link) {
        const handle = extractHandleFromHref(link.getAttribute("href") || "");
        if (handle) return normalizeHandle(handle);
      }
    }

    return null;
  }

  /**
   * Find the native "Friend of: N users" <li> element on a profile page.
   */
  function findFriendOfListItem(doc) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelectorAll !== "function") return null;

    const candidates = root.querySelectorAll(".userbox .info li, .userbox li, #pageContent .info li");
    for (const li of candidates) {
      const count = parseFriendOfCount(li.textContent || "");
      if (count !== null) {
        return { element: li, count };
      }
    }
    return null;
  }

  /**
   * Return true if the document looks like a real Codeforces /friends page
   * (contains a friends datatable and is NOT a login/password form).
   */
  function hasFriendsTable(doc) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelector !== "function") return false;
    if (root.querySelector('#enterForm, form[action*="enter"], input[type="password"]')) {
      return false;
    }
    return Boolean(root.querySelector(".datatable table"));
  }

  /**
   * Extract normalized, deduplicated friend handles from a Codeforces /friends document.
   */
  function extractFriendHandlesFromDocument(doc, options = {}) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelectorAll !== "function") return [];

    const excludeHandle = normalizeHandle(options.excludeHandle || "");
    const seen = new Set();

    let links = root.querySelectorAll('.datatable table tbody a[href*="/profile/"]');
    if (!links || links.length === 0) {
      links = root.querySelectorAll('#pageContent table tbody a[href*="/profile/"]');
    }
    if (!links || links.length === 0) {
      links = root.querySelectorAll('.datatable a[href*="/profile/"]');
    }

    for (const link of links) {
      const rawHandle = extractHandleFromHref(link.getAttribute("href") || "");
      if (!rawHandle) continue;
      const normalized = normalizeHandle(rawHandle);
      if (excludeHandle && normalized === excludeHandle) continue;
      seen.add(normalized);
    }

    return [...seen].sort();
  }

  /**
   * Inspect pagination links on a Codeforces /friends page and detect whether
   * there are hidden pages (ellipsis "...") or more pages than maxPages.
   */
  function inspectFriendsPagination(doc, currentUrl, maxPages = 20) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelectorAll !== "function") {
      return { urls: [], hasUnparsedEllipsis: false, exceededMaxPages: false };
    }

    let base;
    try {
      base = new URL(currentUrl);
    } catch {
      return { urls: [], hasUnparsedEllipsis: false, exceededMaxPages: false };
    }

    const currentNormalized = `${base.origin}${base.pathname}${base.search}`;
    const urls = new Set();
    let exceededMaxPages = false;
    let hasUnparsedEllipsis = false;

    const containers = root.querySelectorAll(".pagination, .page-index");
    for (const box of containers) {
      const text = box.textContent || "";
      if (text.includes("...") || text.includes("…")) {
        hasUnparsedEllipsis = true;
      }
    }

    const links = root.querySelectorAll('.pagination a[href], .page-index a[href]');
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
      let resolved;
      try {
        resolved = new URL(href, base.origin);
      } catch {
        continue;
      }
      if (resolved.origin !== base.origin) continue;
      if (!/^\/friends(\/page\/\d+)?\/?$/.test(resolved.pathname)) continue;
      const full = `${resolved.origin}${resolved.pathname}${resolved.search}`;
      if (full !== currentNormalized) {
        if (urls.size >= maxPages - 1) {
          exceededMaxPages = true;
          break;
        }
        urls.add(full);
      }
    }

    return {
      urls: [...urls],
      hasUnparsedEllipsis,
      exceededMaxPages,
    };
  }

  /**
   * Extract unique pagination URLs from a Codeforces /friends page (excluding current URL).
   */
  function extractFriendsPaginationUrls(doc, currentUrl, maxPages = 20) {
    return inspectFriendsPagination(doc, currentUrl, maxPages).urls;
  }

  globalThis.CFG_UTILS = {
    HANDLE_REGEX,
    STORE_URL,
    SYNC_CONSENT_MAIN,
    SYNC_CONSENT_SUB,
    SYNC_CONSENT_TEXT,
    LOCAL_SYNC_NOTICE_TEXT,
    MAX_SYNC_HANDLES,
    RANK_CACHE_TTL_MS,
    RANK_FETCH_DELAY_MS,
    RANK_BATCH_SIZE,
    normalizeThemeMode,
    parseRgbColor,
    isColorDark,
    detectPageTheme,
    resolveEffectiveTheme,
    getRankClass,
    createRankHandleNode,
    extractMissingHandleFromComment,
    buildRankBatchUrl,
    fetchRanksBatched,
    normalizeHandle,
    isValidHandle,
    extractHandleFromUrl,
    extractHandleFromHref,
    isFriendsPageUrl,
    parseFriendOfCount,
    extractLoggedInHandle,
    findFriendOfListItem,
    hasFriendsTable,
    extractFriendHandlesFromDocument,
    inspectFriendsPagination,
    extractFriendsPaginationUrls,
    getProfileUrl,
    formatRelativeTime,
    formatCountdown,
    createEl,
  };
})();
