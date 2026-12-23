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

  const SYNC_CONSENT_TEXT =
    "Your Codeforces friends list will be uploaded so those users can see you added them if they verify their account.";

  const LOCAL_SYNC_NOTICE_TEXT =
    "Local Mode: your Codeforces friends list will be saved only in this browser and will not be uploaded.";

  const MAX_SYNC_HANDLES = 1000;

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
    SYNC_CONSENT_TEXT,
    LOCAL_SYNC_NOTICE_TEXT,
    MAX_SYNC_HANDLES,
    normalizeHandle,
    isValidHandle,
    extractHandleFromUrl,
    extractHandleFromHref,
    isFriendsPageUrl,
    parseFriendOfCount,
    extractLoggedInHandle,
    findFriendOfListItem,
    extractFriendHandlesFromDocument,
    inspectFriendsPagination,
    extractFriendsPaginationUrls,
    getProfileUrl,
    formatRelativeTime,
    formatCountdown,
    createEl,
  };
})();
