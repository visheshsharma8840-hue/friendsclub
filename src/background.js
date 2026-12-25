/**
 * Background script for Friend'sClub (v1.1.0).
 *
 * Cross-browser loading:
 * - Firefox MV3 loads helper scripts listed in manifest.firefox.json background.scripts.
 * - Chrome MV3 runs this file as a service worker and loads them via importScripts().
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

  /**
   * Check whether the exact session token used to start an async request is
   * still active. Prevents late responses from an old session from restoring
   * cleared caches or erasing a newer session.
   */
  async function isTokenStillActive(expectedToken) {
    if (!expectedToken) return false;
    const current = await storage.getSession();
    return Boolean(current && current.token === expectedToken);
  }

  async function clearIfStillActive(expectedToken) {
    if (await isTokenStillActive(expectedToken)) {
      await storage.clearSession();
    }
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

    const requestToken = session.token;
    const requestHandle = session.handle;
    const cached = await storage.getFriendsCache(requestHandle);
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
      const data = await api.getMyFriends(requestToken);
      const handles = Array.isArray(data && data.friends) ? data.friends : [];
      const clean = [...new Set(handles.map(utils.normalizeHandle).filter(utils.isValidHandle))].sort();
      if (await isTokenStillActive(requestToken)) {
        await storage.setFriendsCache(requestHandle, clean);
      }
      return {
        handles: clean,
        fetchedAt: Date.now(),
        source: "server",
      };
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        await clearIfStillActive(requestToken);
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
          pendingVerification: pendingVerification
            ? {
                handle: pendingVerification.handle,
                code: pendingVerification.code,
                expiresAt: pendingVerification.expiresAt,
                checkAfter: Number.isFinite(pendingVerification.checkAfter)
                  ? pendingVerification.checkAfter
                  : null,
                field: pendingVerification.field,
              }
            : null,
          syncMeta,
          friends: [],
          friendsWarning: error.message,
          sessionExpired,
          version: browserApi.runtime.getVersion(),
          socialSettingsUrl: config.CODEFORCES_SOCIAL_SETTINGS_URL,
          friendsPageUrl: "https://codeforces.com/friends",
          storeUrl: utils.STORE_URL,
          consentMainText: mode === "cloud" ? utils.SYNC_CONSENT_MAIN : utils.LOCAL_SYNC_NOTICE_TEXT,
          consentSubText: mode === "cloud" ? utils.SYNC_CONSENT_SUB : "",
          consentText: mode === "cloud" ? utils.SYNC_CONSENT_TEXT : utils.LOCAL_SYNC_NOTICE_TEXT,
        };
      }
    }

    const activeMode = sessionExpired ? "local" : mode;
    return {
      ok: true,
      mode: activeMode,
      cloudConfigured,
      session: sessionExpired || !session
        ? null
        : { handle: session.handle, verifiedAt: session.verifiedAt },
      pendingVerification: pendingVerification
        ? {
            handle: pendingVerification.handle,
            code: pendingVerification.code,
            expiresAt: pendingVerification.expiresAt,
            checkAfter: Number.isFinite(pendingVerification.checkAfter)
              ? pendingVerification.checkAfter
              : null,
            field: pendingVerification.field,
          }
        : null,
      syncMeta: sessionExpired ? null : syncMeta,
      friends: friendsResult.handles,
      friendsFetchedAt: friendsResult.fetchedAt,
      friendsSource: friendsResult.source,
      friendsWarning: friendsResult.warning || null,
      sessionExpired,
      version: browserApi.runtime.getVersion(),
      socialSettingsUrl: config.CODEFORCES_SOCIAL_SETTINGS_URL,
      friendsPageUrl: "https://codeforces.com/friends",
      storeUrl: utils.STORE_URL,
      consentMainText: activeMode === "cloud" ? utils.SYNC_CONSENT_MAIN : utils.LOCAL_SYNC_NOTICE_TEXT,
      consentSubText: activeMode === "cloud" ? utils.SYNC_CONSENT_SUB : "",
      consentText: activeMode === "cloud" ? utils.SYNC_CONSENT_TEXT : utils.LOCAL_SYNC_NOTICE_TEXT,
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

    // Read only local storage / cache here so "See who" renders immediately
    // on profile pages without waiting for a live /my-friends network call.
    let friends = [];
    if (mode === "cloud" && session) {
      const cached = await storage.getFriendsCache(session.handle);
      friends = cached && Array.isArray(cached.handles) ? cached.handles : [];
    } else {
      friends = await storage.getLocalFriends();
    }

    const isSelf = Boolean(session && session.handle === profileHandle);
    const isFriend = friends.includes(profileHandle);
    // Cloud consent MUST come from a real Cloud Mode sync for this exact handle.
    // A local-only sync never grants consent to upload!
    const hasSyncedConsent = Boolean(
      session &&
      mode === "cloud" &&
      syncMeta &&
      syncMeta.cloudConsent === true &&
      syncMeta.owner === session.handle
    );

    return {
      ok: true,
      mode: session ? mode : "local",
      cloudConfigured,
      profileHandle,
      verifiedHandle: session ? session.handle : null,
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
    const cfHeaderHandle = utils.normalizeHandle(message && message.cfHeaderHandle || message && message.excludeHandle || "");

    // Prevent uploading one Codeforces account's friends under a different verified account.
    if (cloudMode && (!cfHeaderHandle || cfHeaderHandle !== session.handle)) {
      return {
        ok: false,
        code: "HANDLE_MISMATCH",
        error: cfHeaderHandle
          ? `You are logged into Codeforces as "${cfHeaderHandle}", but verified as "${session.handle}". Switch accounts before syncing.`
          : `Could not confirm your Codeforces login. Sign in as "${session.handle}" and retry.`,
      };
    }

    const excludeHandle = cloudMode ? session.handle : cfHeaderHandle;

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
      const requestToken = session.token;
      const requestHandle = session.handle;
      try {
        const result = await api.syncFriends(requestToken, cleanHandles);
        const synced = Array.isArray(result && result.friends)
          ? result.friends
          : cleanHandles;

        const existingMeta = await storage.getSyncMeta();
        const syncMeta = {
          consentedAt:
            (existingMeta && existingMeta.cloudConsent && existingMeta.owner === requestHandle && existingMeta.consentedAt) ||
            nowIso,
          cloudConsent: true,
          lastSyncedAt: nowIso,
          lastSyncedCount: synced.length,
          owner: requestHandle,
        };

        if (await isTokenStillActive(requestToken)) {
          await storage.setFriendsCache(requestHandle, synced);
          await storage.setSyncMeta(syncMeta);
        }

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
          await clearIfStillActive(requestToken);
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify again.",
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

    // Local-only sync NEVER records cloud upload consent!
    const syncMeta = {
      consentedAt: null,
      cloudConsent: false,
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

  async function validateStarAction(message, session, cloudMode) {
    if (!message || message.source !== "star") return null;
    if (!cloudMode || !session) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        error: "Verify your handle before using star sync.",
      };
    }
    const cfHeaderHandle = utils.normalizeHandle(message.cfHeaderHandle || "");
    if (!cfHeaderHandle || cfHeaderHandle !== session.handle) {
      return {
        ok: false,
        code: "HANDLE_MISMATCH",
        error: cfHeaderHandle
          ? `Logged into Codeforces as "${cfHeaderHandle}", but verified as "${session.handle}".`
          : `Could not confirm your Codeforces login as "${session.handle}".`,
      };
    }
    const syncMeta = await storage.getSyncMeta();
    const hasConsent = Boolean(
      syncMeta &&
      syncMeta.cloudConsent === true &&
      syncMeta.owner === session.handle
    );
    if (!hasConsent) {
      return {
        ok: false,
        code: "CONSENT_REQUIRED",
        error: "Sync your friends list once before using star sync.",
      };
    }
    return null;
  }

  async function handleAddFriend(message) {
    const friendHandle = utils.normalizeHandle(message && message.handle);
    if (!utils.isValidHandle(friendHandle)) {
      return { ok: false, error: "Invalid Codeforces handle." };
    }

    const session = await storage.getSession();
    const cloudMode = config.isCloudConfigured() && Boolean(session);

    const starErr = await validateStarAction(message, session, cloudMode);
    if (starErr) return starErr;

    if (cloudMode) {
      if (session.handle === friendHandle) {
        return { ok: false, error: "You cannot add yourself as a friend." };
      }
      const requestToken = session.token;
      const requestHandle = session.handle;
      try {
        const result = await api.addFriend(requestToken, friendHandle);
        const cached = await storage.getFriendsCache(requestHandle);
        const friends = Array.isArray(result && result.friends)
          ? result.friends
          : [...new Set([...(cached ? cached.handles : []), friendHandle])].sort();
        if (await isTokenStillActive(requestToken)) {
          await storage.setFriendsCache(requestHandle, friends);
        }
        return {
          ok: true,
          mode: "cloud",
          added: result ? Boolean(result.added) : true,
          listRefreshFailed: Boolean(result && result.listRefreshFailed),
          friends,
        };
      } catch (error) {
        if (error && error.code === "UNAUTHORIZED") {
          await clearIfStillActive(requestToken);
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify again.",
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

    const starErr = await validateStarAction(message, session, cloudMode);
    if (starErr) return starErr;

    if (cloudMode) {
      const requestToken = session.token;
      const requestHandle = session.handle;
      try {
        const result = await api.removeFriend(requestToken, friendHandle);
        const cached = await storage.getFriendsCache(requestHandle);
        let friends = null;
        if (Array.isArray(result && result.friends)) {
          friends = result.friends;
        } else if (cached) {
          friends = cached.handles.filter((h) => h !== friendHandle);
        }
        if (friends !== null && (await isTokenStillActive(requestToken))) {
          await storage.setFriendsCache(requestHandle, friends);
        }
        return {
          ok: true,
          mode: "cloud",
          removed: result ? Boolean(result.removed) : true,
          listRefreshFailed: Boolean(result && result.listRefreshFailed),
          friends,
        };
      } catch (error) {
        if (error && error.code === "UNAUTHORIZED") {
          await clearIfStillActive(requestToken);
          return {
            ok: false,
            code: "UNAUTHORIZED",
            error: "Your session expired. Please verify again.",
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
        error: "This feature is unavailable right now.",
      };
    }

    if (!session) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        error: "Verify your handle to see who added you.",
      };
    }

    const requestToken = session.token;
    const requestHandle = session.handle;
    const force = Boolean(message.force);
    const cached = await storage.getIncomingCache(requestHandle);
    const cacheFresh =
      cached && Date.now() - cached.fetchedAt < config.INCOMING_CACHE_TTL_MS;

    if (cached && cacheFresh && !force) {
      return {
        ok: true,
        owner: requestHandle,
        incoming: cached.handles,
        count: cached.handles.length,
        fetchedAt: cached.fetchedAt,
        fromCache: true,
      };
    }

    try {
      // Security: NO handle argument is sent; the backend derives the owner from the token.
      const data = await api.getMyIncomingFriends(requestToken);
      const incoming = Array.isArray(data && data.incoming)
        ? [...new Set(data.incoming.map(utils.normalizeHandle).filter(utils.isValidHandle))].sort()
        : [];
      const fetchedAt = Date.now();
      if (await isTokenStillActive(requestToken)) {
        await storage.setIncomingCache(requestHandle, incoming);
      }
      return {
        ok: true,
        owner: requestHandle,
        incoming,
        count: incoming.length,
        fetchedAt,
        fromCache: false,
      };
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        await clearIfStillActive(requestToken);
        return {
          ok: false,
          code: "UNAUTHORIZED",
          error: "Your session expired. Please verify again.",
        };
      }
      if (cached && (await isTokenStillActive(requestToken))) {
        return {
          ok: true,
          owner: requestHandle,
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
      return { ok: false, error: "Enter a valid handle (3-24 chars: letters, numbers, _, -, .)." };
    }

    if (!config.isCloudConfigured()) {
      return {
        ok: false,
        code: "NOT_CONFIGURED",
        error: "Verification is unavailable right now.",
      };
    }

    try {
      const data = await api.verifyStart(handle);
      if (!data.code || !data.challengeSecret) {
        return { ok: false, error: "Could not start verification. Please try again." };
      }
      const pending = {
        handle: utils.normalizeHandle(data.handle || handle),
        code: data.code,
        challengeSecret: data.challengeSecret,
        expiresAt: data.expiresAt,
        checkAfter: Date.now() + 2 * 60 * 1000, // Wait 2 min for Codeforces API cache
        field: data.field || "organization or firstName",
      };
      await storage.setPendingVerification(pending);
      return {
        ok: true,
        pending: {
          handle: pending.handle,
          code: pending.code,
          expiresAt: pending.expiresAt,
          checkAfter: pending.checkAfter,
          field: pending.field,
        },
      };
    } catch (error) {
      return { ok: false, code: error.code || "API_ERROR", error: error.message };
    }
  }

  async function handleVerifyFinish(message) {
    const pending = await storage.getPendingVerification();
    const handle = utils.normalizeHandle((message && message.handle) || (pending && pending.handle));
    const code = (message && message.code) || (pending && pending.code);
    const challengeSecret = (pending && pending.challengeSecret) || "";

    if (!handle || !code || !challengeSecret) {
      return { ok: false, error: "No active verification code. Start again." };
    }

    try {
      const data = await api.verifyFinish(handle, code, challengeSecret);
      if (!data || !data.token || !data.handle) {
        return { ok: false, error: "Could not complete verification. Please try again." };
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
        if (await isTokenStillActive(session.token)) {
          await storage.setFriendsCache(session.handle, handles);
        }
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
    let serverRevoked = true;
    let warning = null;

    if (session && config.isCloudConfigured()) {
      try {
        await api.logout(session.token);
      } catch (error) {
        serverRevoked = false;
        warning = error instanceof Error
          ? error.message
          : "Could not confirm logout.";
      }
    }

    await storage.clearSession();
    return { ok: true, serverRevoked, warning };
  }

  async function handleDeleteAccount() {
    const session = await storage.getSession();
    if (!session || !config.isCloudConfigured()) {
      await storage.clearAllLocalData();
      return { ok: true, deletedRemote: false };
    }

    try {
      await api.deleteAccount(session.token);
      await storage.clearAllLocalData();
      return { ok: true, deletedRemote: true };
    } catch (error) {
      if (error && error.code === "UNAUTHORIZED") {
        await storage.clearAllLocalData();
        return {
          ok: false,
          code: "UNAUTHORIZED",
          error: "Your session expired before deletion finished. Verify again to delete your account.",
        };
      }
      return {
        ok: false,
        code: error.code || "API_ERROR",
        error: error.message || "Could not delete your account.",
      };
    }
  }

  browserApi.runtime.onMessage(async (message) => {
    if (!message || typeof message.type !== "string") {
      return { ok: false, error: "Invalid message." };
    }

    switch (message.type) {
      case "GET_ACCOUNT": {
        // Local storage only, so the Sync button never waits on the server.
        const session = await storage.getSession();
        return {
          ok: true,
          mode: getMode(session),
          session: session ? { handle: session.handle } : null,
          syncMeta: await storage.getSyncMeta(),
        };
      }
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
      case "DELETE_ACCOUNT":
        return handleDeleteAccount();
      default:
        return { ok: false, error: `Unknown action: ${message.type}` };
    }
  });
})();

