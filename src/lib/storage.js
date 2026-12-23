/**
 * Local storage helpers wrapping browser/chrome storage.local.
 *
 * Stored keys:
 * - localFriends: string[]              (Local Mode synced friends, normalized lowercase)
 * - session: { handle, token, verifiedAt } | null
 * - pendingVerification: { handle, code, expiresAt, field } | null
 * - friendsCache: { owner, handles, fetchedAt } | null
 * - incomingCache: { owner, handles, fetchedAt } | null
 * - syncMeta: { consentedAt, lastSyncedAt, lastSyncedCount, owner } | null
 */
(function () {
  "use strict";

  const KEYS = {
    LOCAL_FRIENDS: "cfg_local_friends",
    SESSION: "cfg_session",
    PENDING_VERIFICATION: "cfg_pending_verification",
    FRIENDS_CACHE: "cfg_friends_cache",
    INCOMING_CACHE: "cfg_incoming_cache",
    SYNC_META: "cfg_sync_meta",
  };

  function getStore() {
    return globalThis.CFG_BROWSER.storage;
  }

  function norm(handle) {
    return globalThis.CFG_UTILS.normalizeHandle(handle);
  }

  async function getLocalFriends() {
    const data = await getStore().get([KEYS.LOCAL_FRIENDS]);
    const list = Array.isArray(data[KEYS.LOCAL_FRIENDS]) ? data[KEYS.LOCAL_FRIENDS] : [];
    // Deduplicate and normalize defensively.
    return [...new Set(list.map(norm).filter(globalThis.CFG_UTILS.isValidHandle))].sort();
  }

  async function addLocalFriend(handle) {
    const normalized = norm(handle);
    if (!globalThis.CFG_UTILS.isValidHandle(normalized)) {
      throw new Error("Invalid Codeforces handle.");
    }
    const friends = await getLocalFriends();
    if (!friends.includes(normalized)) {
      friends.push(normalized);
      friends.sort();
      await getStore().set({ [KEYS.LOCAL_FRIENDS]: friends });
      return { friends, added: true };
    }
    return { friends, added: false };
  }

  async function removeLocalFriend(handle) {
    const normalized = norm(handle);
    const friends = await getLocalFriends();
    const updated = friends.filter((h) => h !== normalized);
    await getStore().set({ [KEYS.LOCAL_FRIENDS]: updated });
    return { friends: updated, removed: updated.length !== friends.length };
  }

  async function replaceLocalFriends(handles, excludeHandle) {
    const excluded = norm(excludeHandle || "");
    const clean = [
      ...new Set(
        (Array.isArray(handles) ? handles : [])
          .map(norm)
          .filter((h) => globalThis.CFG_UTILS.isValidHandle(h) && h !== excluded)
      ),
    ].sort();
    await getStore().set({ [KEYS.LOCAL_FRIENDS]: clean });
    return clean;
  }

  async function getSyncMeta() {
    const data = await getStore().get([KEYS.SYNC_META]);
    const meta = data[KEYS.SYNC_META];
    if (!meta || typeof meta !== "object") return null;
    return {
      consentedAt: meta.consentedAt || null,
      cloudConsent: Boolean(meta.cloudConsent),
      lastSyncedAt: meta.lastSyncedAt || null,
      lastSyncedCount: Number.isFinite(meta.lastSyncedCount) ? meta.lastSyncedCount : 0,
      owner: meta.owner ? norm(meta.owner) : null,
    };
  }

  async function setSyncMeta(meta) {
    if (!meta) {
      await getStore().remove([KEYS.SYNC_META]);
      return;
    }
    await getStore().set({
      [KEYS.SYNC_META]: {
        consentedAt: meta.cloudConsent ? (meta.consentedAt || new Date().toISOString()) : null,
        cloudConsent: Boolean(meta.cloudConsent),
        lastSyncedAt: meta.lastSyncedAt || new Date().toISOString(),
        lastSyncedCount: Number.isFinite(meta.lastSyncedCount) ? meta.lastSyncedCount : 0,
        owner: meta.owner ? norm(meta.owner) : null,
      },
    });
  }

  async function getSession() {
    const data = await getStore().get([KEYS.SESSION]);
    const session = data[KEYS.SESSION];
    if (!session || typeof session.token !== "string" || typeof session.handle !== "string") {
      return null;
    }
    return {
      handle: norm(session.handle),
      token: session.token,
      verifiedAt: session.verifiedAt || null,
    };
  }

  async function setSession(session) {
    if (!session) {
      await clearSession();
      return;
    }
    const nextHandle = norm(session.handle);
    const prev = await getSession();
    if (prev && prev.handle !== nextHandle) {
      await getStore().remove([
        KEYS.FRIENDS_CACHE,
        KEYS.INCOMING_CACHE,
        KEYS.SYNC_META,
      ]);
    }
    await getStore().set({
      [KEYS.SESSION]: {
        handle: nextHandle,
        token: session.token,
        verifiedAt: session.verifiedAt || new Date().toISOString(),
      },
    });
  }

  async function clearSession() {
    // Always wipe private caches when logging out so another account on the
    // same browser cannot briefly see cached incoming friends.
    await getStore().remove([
      KEYS.SESSION,
      KEYS.PENDING_VERIFICATION,
      KEYS.FRIENDS_CACHE,
      KEYS.INCOMING_CACHE,
      KEYS.SYNC_META,
    ]);
  }

  async function clearAllLocalData() {
    await getStore().remove([
      KEYS.LOCAL_FRIENDS,
      KEYS.SESSION,
      KEYS.PENDING_VERIFICATION,
      KEYS.FRIENDS_CACHE,
      KEYS.INCOMING_CACHE,
      KEYS.SYNC_META,
    ]);
  }

  async function getPendingVerification() {
    const data = await getStore().get([KEYS.PENDING_VERIFICATION]);
    const pending = data[KEYS.PENDING_VERIFICATION];
    if (!pending || !pending.code || !pending.handle || !pending.challengeSecret) return null;
    const expiresMs = Date.parse(pending.expiresAt);
    if (!Number.isFinite(expiresMs) || Date.now() >= expiresMs) {
      await clearPendingVerification();
      return null;
    }
    return pending;
  }

  async function setPendingVerification(pending) {
    if (!pending) {
      await clearPendingVerification();
      return;
    }
    await getStore().set({ [KEYS.PENDING_VERIFICATION]: pending });
  }

  async function clearPendingVerification() {
    await getStore().remove([KEYS.PENDING_VERIFICATION]);
  }

  async function getFriendsCache(ownerHandle) {
    const data = await getStore().get([KEYS.FRIENDS_CACHE]);
    const cache = data[KEYS.FRIENDS_CACHE];
    if (!cache || cache.owner !== norm(ownerHandle) || !Array.isArray(cache.handles)) {
      return null;
    }
    return cache;
  }

  async function setFriendsCache(ownerHandle, handles) {
    const clean = [...new Set(handles.map(norm).filter(globalThis.CFG_UTILS.isValidHandle))].sort();
    await getStore().set({
      [KEYS.FRIENDS_CACHE]: {
        owner: norm(ownerHandle),
        handles: clean,
        fetchedAt: Date.now(),
      },
    });
  }

  async function getIncomingCache(ownerHandle) {
    const data = await getStore().get([KEYS.INCOMING_CACHE]);
    const cache = data[KEYS.INCOMING_CACHE];
    if (!cache || cache.owner !== norm(ownerHandle) || !Array.isArray(cache.handles)) {
      return null;
    }
    return cache;
  }

  async function setIncomingCache(ownerHandle, handles) {
    const clean = [...new Set(handles.map(norm).filter(globalThis.CFG_UTILS.isValidHandle))].sort();
    await getStore().set({
      [KEYS.INCOMING_CACHE]: {
        owner: norm(ownerHandle),
        handles: clean,
        fetchedAt: Date.now(),
      },
    });
  }

  globalThis.CFG_STORAGE = {
    KEYS,
    getLocalFriends,
    addLocalFriend,
    removeLocalFriend,
    replaceLocalFriends,
    getSyncMeta,
    setSyncMeta,
    getSession,
    setSession,
    clearSession,
    clearAllLocalData,
    getPendingVerification,
    setPendingVerification,
    clearPendingVerification,
    getFriendsCache,
    setFriendsCache,
    getIncomingCache,
    setIncomingCache,
  };
})();
