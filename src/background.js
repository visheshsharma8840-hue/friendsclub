/**
 * Background script for Codeforces Friend Graph.
 *
 * Cross-browser loading:
 * - Firefox MV3 loads the helper scripts listed in manifest.firefox.json
 *   under background.scripts before running this file.
 * - Chrome MV3 runs this file as a service worker and loads the same helper
 *   scripts via importScripts().
 */
if (typeof importScripts === "function" && typeof globalThis.CFG_BROWSER === "undefined") {
  importScripts(
    "lib/browser-api.js",
    "lib/config.js",
    "lib/utils.js",
    "lib/storage.js",
    "lib/api.js"
  );
}

(function () {
  "use strict";

  const browserApi = globalThis.CFG_BROWSER;
  const config = globalThis.CFG_CONFIG;
  const utils = globalThis.CFG_UTILS;
  const storage = globalThis.CFG_STORAGE;
  const api = globalThis.CFG_API;

  function getMode(session) {
    if (config.isCloudConfigured() && session) return "cloud";
    return "local";
  }

  async function getFriendsList(session, options = {}) {
    const { force = false } = options;

    if (!config.isCloudConfigured() || !session) {
      return {
        handles: await storage.getLocalFriends(),
        fetchedAt: Date.now(),
        source: "local",
      };
    }

    const cached = await storage.getFriendsCache(session.handle);
    const cacheFresh =
      cached && Date.now() - cached.fetchedAt < config.FRIENDS_CACHE_TTL_MS;

    if (cached && cacheFresh && !force) {
      return {
        handles: cached.handles,
        fetchedAt: cached.fetchedAt,
        source: "cache",
      };
    }

    try {
      const data = await api.getMyFriends(session.token);
      const handles = Array.isArray(data && data.friends) ? data.friends : [];
      await storage.setFriendsCache(session.handle, handles);
      return {
        handles: [...new Set(handles.map(utils.normalizeHandle).filter(utils.isValidHandle))].sort(),
        fetchedAt: Date.now(),
        source: "server",
      };
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        await storage.clearSession();
        throw error;
      }
      if (cached) {
        return {
          handles: cached.handles,
          fetchedAt: cached.fetchedAt,
          source: "stale-cache",
          warning: error.message,
        };
      }
      throw error;
    }
  }

  async function handleGetState(message = {}) {
    const session = await storage.getSession();
    const pendingVerification = await storage.getPendingVerification();
    const syncMeta = await storage.getSyncMeta();
    const cloudConfigured = config.isCloudConfigured();
    const mode = getMode(session);

    let friendsResult = { handles: [], fetchedAt: null, source: mode };
    let sessionExpired = false;

    try {
      friendsResult = await getFriendsList(session, { force: Boolean(message.force) });
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        sessionExpired = true;
        const localFriends = await storage.getLocalFriends();
        friendsResult = { handles: localFriends, fetchedAt: Date.now(), source: "local" };
      } else {
        return {
          ok: true,
          mode,
          cloudConfigured,
          session: session ? { handle: session.handle, verifiedAt: session.verifiedAt } : null,
          pendingVerification,
          syncMeta,
          friends: [],
          friendsWarning: error.message,
          sessionExpired,
          version: browserApi.runtime.getVersion(),
          socialSettingsUrl: config.CODEFORCES_SOCIAL_SETTINGS_URL,
          friendsPageUrl: "https://codeforces.com/friends",
          consentText: utils.SYNC_CONSENT_TEXT,
        };
      }
    }

    return {
      ok: true,
      mode: sessionExpired ? "local" : mode,
      cloudConfigured,
      session: sessionExpired || !session
        ? null
        : { handle: session.handle, verifiedAt: session.verifiedAt },
      pendingVerification,
      syncMeta: sessionExpired ? null : syncMeta,
      friends: friendsResult.handles,
      friendsFetchedAt: friendsResult.fetchedAt,
      friendsSource: friendsResult.source,
      friendsWarning: friendsResult.warning || null,
      sessionExpired,
      version: browserApi.runtime.getVersion(),
      socialSettingsUrl: config.CODEFORCES_SOCIAL_SETTINGS_URL,
      friendsPageUrl: "https://codeforces.com/friends",
      consentText: utils.SYNC_CONSENT_TEXT,
    };
  }

  async function handleGetProfileState(message) {
    const profileHandle = utils.normalizeHandle(message && message.profileHandle);
    if (!utils.isValidHandle(profileHandle)) {
      return { ok: false, error: "Invalid Codeforces handle." };
    }

    const session = await storage.getSession();
    const syncMeta = await storage.getSyncMeta();
    const cloudConfigured = config.isCloudConfigured();
    const mode = getMode(session);

    let friends = [];
    let activeSession = session;

    try {
      const result = await getFriendsList(session);
      friends = result.handles;
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        activeSession = null;
        friends = await storage.getLocalFriends();
      }
    }

    const isSelf = Boolean(activeSession && activeSession.handle === profileHandle);
    const isFriend = friends.includes(profileHandle);
    const hasSyncedConsent = Boolean(
      syncMeta &&
      syncMeta.consentedAt &&
      (!activeSession || !syncMeta.owner || syncMeta.owner === activeSession.handle)
    );

    return {
      ok: true,
      mode: activeSession ? mode : "local",
      cloudConfigured,
      profileHandle,
      verifiedHandle: activeSession ? activeSession.handle : null,
      isSelf,
      isFriend,
      hasSyncedConsent,
      friendsCount: friends.length,
    };
  }

  async function handleSyncFriends(message) {
    const rawHandles = message && message.handles;
    if (!Array.isArray(rawHandles)) {
      return { ok: false, error: "Expected an array of friend handles to sync." };
    }

    if (rawHandles.length > utils.MAX_SYNC_HANDLES) {
      return {
        ok: false,
        error: `Too many friends to sync at once (maximum is ${utils.MAX_SYNC_HANDLES}).`,
      };
    }

    const session = await storage.getSession();
    const cloudMode = config.isCloudConfigured() && Boolean(session);
    const excludeHandle = cloudMode
      ? session.handle
      : utils.normalizeHandle(message && message.excludeHandle);

    const unique = new Set();
    for (const raw of rawHandles) {
      if (typeof raw !== "string") continue;
      const normalized = utils.normalizeHandle(raw);
      if (!utils.isValidHandle(normalized)) continue;
      if (excludeHandle && normalized === excludeHandle) continue;
      unique.add(normalized);
    }

    const cleanHandles = [...unique].sort();
    const nowIso = new Date().toISOString();

    if (cloudMode) {
      try {
        const result = await api.syncFriends(session.token, cleanHandles);
        const synced = Array.isArray(result && result.friends)
          ? result.friends
          : cleanHandles;
        await storage.setFriendsCache(session.handle, synced);

        const existingMeta = await storage.getSyncMeta();
        const syncMeta = {
          consentedAt: (existingMeta && existingMeta.owner === session.handle && existingMeta.consentedAt) || nowIso,
          lastSyncedAt: nowIso,
          lastSyncedCount: synced.length,
          owner: session.handle,
        };
        await storage.setSyncMeta(syncMeta);

        return {
          ok: true,
          mode: "cloud",
          count: synced.length,
          addedCount: result && typeof result.addedCount === "number" ? result.addedCount : 0,
          removedCount: result && typeof result.removedCount === "number" ? result.removedCount : 0,
          friends: synced,
          syncMeta,
        };
      } catch (error) {
        if (error && error.code === "UNAUTHORIZED") {
          await storage.clearSession();
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify your account again.",
          };
        }
        return { ok: false, code: error.code || "API_ERROR", error: error.message };
      }
    }

    const previous = await storage.getLocalFriends();
    const synced = await storage.replaceLocalFriends(cleanHandles, excludeHandle);
    const prevSet = new Set(previous);
    const nextSet = new Set(synced);
    const addedCount = synced.filter((h) => !prevSet.has(h)).length;
    const removedCount = previous.filter((h) => !nextSet.has(h)).length;

    const existingMeta = await storage.getSyncMeta();
    const syncMeta = {
      consentedAt: (existingMeta && existingMeta.consentedAt) || nowIso,
      lastSyncedAt: nowIso,
      lastSyncedCount: synced.length,
      owner: excludeHandle || null,
    };
    await storage.setSyncMeta(syncMeta);

    return {
      ok: true,
      mode: "local",
      count: synced.length,
      addedCount,
      removedCount,
      friends: synced,
      syncMeta,
    };
  }

  async function handleAddFriend(message) {
    const friendHandle = utils.normalizeHandle(message && message.handle);
    if (!utils.isValidHandle(friendHandle)) {
      return { ok: false, error: "Invalid Codeforces handle." };
    }

    const session = await storage.getSession();
    const cloudMode = config.isCloudConfigured() && Boolean(session);

    if (cloudMode) {
      if (session.handle === friendHandle) {
        return { ok: false, error: "You cannot add yourself as a friend." };
      }
      try {
        const result = await api.addFriend(session.token, friendHandle);
        const friends = Array.isArray(result && result.friends)
          ? result.friends
          : [...new Set([...((await storage.getFriendsCache(session.handle))?.handles || []), friendHandle])].sort();
        await storage.setFriendsCache(session.handle, friends);
        return {
          ok: true,
          mode: "cloud",
          added: result ? Boolean(result.added) : true,
          friends,
        };
      } catch (error) {
        if (error && error.code === "UNAUTHORIZED") {
          await storage.clearSession();
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify your account again.",
          };
        }
        return { ok: false, code: error.code || "API_ERROR", error: error.message };
      }
    }

    const local = await storage.addLocalFriend(friendHandle);
    return {
      ok: true,
      mode: "local",
      added: local.added,
      friends: local.friends,
    };
  }

  async function handleRemoveFriend(message) {
    const friendHandle = utils.normalizeHandle(message && message.handle);
    if (!utils.isValidHandle(friendHandle)) {
      return { ok: false, error: "Invalid Codeforces handle." };
    }

    const session = await storage.getSession();
    const cloudMode = config.isCloudConfigured() && Boolean(session);

    if (cloudMode) {
      try {
        const result = await api.removeFriend(session.token, friendHandle);
        const cached = await storage.getFriendsCache(session.handle);
        const friends = Array.isArray(result && result.friends)
          ? result.friends
          : (cached ? cached.handles.filter((h) => h !== friendHandle) : []);
        await storage.setFriendsCache(session.handle, friends);
        return {
          ok: true,
          mode: "cloud",
          removed: result ? Boolean(result.removed) : true,
          friends,
        };
      } catch (error) {
        if (error && error.code === "UNAUTHORIZED") {
          await storage.clearSession();
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify your account again.",
          };
        }
        return { ok: false, code: error.code || "API_ERROR", error: error.message };
      }
    }

    const local = await storage.removeLocalFriend(friendHandle);
    return {
      ok: true,
      mode: "local",
      removed: local.removed,
      friends: local.friends,
    };
  }

  async function handleGetIncomingFriends(message = {}) {
    const session = await storage.getSession();
    if (!config.isCloudConfigured()) {
      return {
        ok: false,
        code: "NOT_CONFIGURED",
        error: "Connect Supabase to enable private incoming friend lists.",
      };
    }

    if (!session) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        error: "Verify your Codeforces account to see who added you.",
      };
    }

    const force = Boolean(message.force);
    const cached = await storage.getIncomingCache(session.handle);
    const cacheFresh =
      cached && Date.now() - cached.fetchedAt < config.INCOMING_CACHE_TTL_MS;

    if (cached && cacheFresh && !force) {
      return {
        ok: true,
        owner: session.handle,
        incoming: cached.handles,
        count: cached.handles.length,
        fetchedAt: cached.fetchedAt,
        fromCache: true,
      };
    }

    try {
      // Security: NO handle argument is sent; the backend derives the owner from the token.
      const data = await api.getMyIncomingFriends(session.token);
      const incoming = Array.isArray(data && data.incoming)
        ? [...new Set(data.incoming.map(utils.normalizeHandle).filter(utils.isValidHandle))].sort()
        : [];
      const fetchedAt = Date.now();
      await storage.setIncomingCache(session.handle, incoming);
      return {
        ok: true,
        owner: session.handle,
        incoming,
        count: incoming.length,
        fetchedAt,
        fromCache: false,
      };
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        await storage.clearSession();
        return {
          ok: false,
          code: "UNAUTHORIZED",
          error: "Your session expired or was revoked. Please verify again.",
        };
      }
      if (cached) {
        return {
          ok: true,
          owner: session.handle,
          incoming: cached.handles,
          count: cached.handles.length,
          fetchedAt: cached.fetchedAt,
          fromCache: true,
          warning: error.message,
        };
      }
      return { ok: false, code: error.code || "API_ERROR", error: error.message };
    }
  }

  async function handleVerifyStart(message) {
    const handle = utils.normalizeHandle(message && message.handle);
    if (!utils.isValidHandle(handle)) {
      return { ok: false, error: "Enter a valid Codeforces handle (3-24 chars: letters, numbers, _, -, .)." };
    }

    if (!config.isCloudConfigured()) {
      return {
        ok: false,
        code: "NOT_CONFIGURED",
        error: "Supabase backend is not configured yet. Follow README.md to add your Supabase URL and anon key.",
      };
    }

    try {
      const data = await api.verifyStart(handle);
      const pending = {
        handle: utils.normalizeHandle(data.handle || handle),
        code: data.code,
        expiresAt: data.expiresAt,
        field: data.field || "organization or firstName",
      };
      await storage.setPendingVerification(pending);
      return { ok: true, pending };
    } catch (error) {
      return { ok: false, code: error.code || "API_ERROR", error: error.message };
    }
  }

  async function handleVerifyFinish(message) {
    const pending = await storage.getPendingVerification();
    const handle = utils.normalizeHandle((message && message.handle) || (pending && pending.handle));
    const code = (message && message.code) || (pending && pending.code);

    if (!handle || !code) {
      return { ok: false, error: "No active verification challenge found. Start verification again." };
    }

    try {
      const data = await api.verifyFinish(handle, code);
      if (!data || !data.token || !data.handle) {
        return { ok: false, error: "Server did not return a valid session token." };
      }

      const session = {
        handle: utils.normalizeHandle(data.handle),
        token: data.token,
        verifiedAt: data.verifiedAt || new Date().toISOString(),
      };
      await storage.setSession(session);
      await storage.clearPendingVerification();

      // Pre-warm outgoing friends list for the newly verified account.
      try {
        const friendsData = await api.getMyFriends(session.token);
        const handles = Array.isArray(friendsData && friendsData.friends)
          ? friendsData.friends
          : [];
        await storage.setFriendsCache(session.handle, handles);
      } catch {
        // Non-fatal: popup will retry on open.
      }

      return {
        ok: true,
        session: {
          handle: session.handle,
          verifiedAt: session.verifiedAt,
        },
      };
    } catch (error) {
      return { ok: false, code: error.code || "API_ERROR", error: error.message };
    }
  }

  async function handleLogout() {
    const session = await storage.getSession();
    if (session && config.isCloudConfigured()) {
      try {
        await api.logout(session.token);
      } catch {
        // Best-effort revocation; local session is always cleared below.
      }
    }
    await storage.clearSession();
    return { ok: true };
  }

  browserApi.runtime.onMessage(async (message) => {
    if (!message || typeof message.type !== "string") {
      return { ok: false, error: "Invalid message." };
    }

    switch (message.type) {
      case "GET_STATE":
        return handleGetState(message);
      case "GET_PROFILE_STATE":
        return handleGetProfileState(message);
      case "SYNC_FRIENDS":
        return handleSyncFriends(message);
      case "ADD_FRIEND":
        return handleAddFriend(message);
      case "REMOVE_FRIEND":
        return handleRemoveFriend(message);
      case "GET_INCOMING_FRIENDS":
        return handleGetIncomingFriends(message);
      case "VERIFY_START":
        return handleVerifyStart(message);
      case "VERIFY_FINISH":
        return handleVerifyFinish(message);
      case "VERIFY_CANCEL":
        await storage.clearPendingVerification();
        return { ok: true };
      case "LOGOUT":
        return handleLogout();
      default:
        return { ok: false, error: `Unknown action: ${message.type}` };
    }
  });
})();
