/**
 * Backend API client for Supabase Edge Functions.
 *
 * All sensitive operations (verification, token issuance, friendships, and
 * owner-only incoming friend queries) happen on the server inside Supabase
 * Edge Functions. This client only sends the public anon key and, for
 * authenticated endpoints, the user's Bearer session token.
 */
(function () {
  "use strict";

  async function request(endpoint, options = {}) {
    const config = globalThis.CFG_CONFIG;
    if (!config.isCloudConfigured()) {
      const err = new Error("Backend is not configured yet. Add your Supabase URL and anon key in src/lib/config.js.");
      err.code = "NOT_CONFIGURED";
      throw err;
    }

    const { method = "GET", body = null, token = null } = options;
    const url = `${config.SUPABASE_URL}/functions/v1/${endpoint}`;

    const headers = {
      apikey: config.SUPABASE_ANON_KEY,
      "Content-Type": "application/json",
    };

    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (error && error.name === "AbortError") {
        const err = new Error("Request timed out. Please check your internet connection.");
        err.code = "TIMEOUT";
        throw err;
      }
      const err = new Error("Network error while contacting server.");
      err.code = "NETWORK_ERROR";
      throw err;
    } finally {
      clearTimeout(timer);
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const message =
        (payload && (payload.error || payload.message)) ||
        `Server returned HTTP ${response.status}.`;
      const err = new Error(message);
      err.status = response.status;
      err.code =
        response.status === 401
          ? "UNAUTHORIZED"
          : response.status === 429
            ? "RATE_LIMITED"
            : "API_ERROR";
      throw err;
    }

    return payload;
  }

  function verifyStart(handle) {
    return request("verify-start", {
      method: "POST",
      body: { handle: globalThis.CFG_UTILS.normalizeHandle(handle) },
    });
  }

  function verifyFinish(handle, code) {
    return request("verify-finish", {
      method: "POST",
      body: {
        handle: globalThis.CFG_UTILS.normalizeHandle(handle),
        code,
      },
    });
  }

  function logout(token) {
    return request("logout", {
      method: "POST",
      token,
    });
  }

  function addFriend(token, friendHandle) {
    return request("friend-add", {
      method: "POST",
      token,
      body: { friend: globalThis.CFG_UTILS.normalizeHandle(friendHandle) },
    });
  }

  function removeFriend(token, friendHandle) {
    return request("friend-remove", {
      method: "POST",
      token,
      body: { friend: globalThis.CFG_UTILS.normalizeHandle(friendHandle) },
    });
  }

  function syncFriends(token, handles) {
    return request("friends-sync", {
      method: "POST",
      token,
      body: { handles: Array.isArray(handles) ? handles : [] },
    });
  }

  function getMyFriends(token) {
    return request("my-friends", {
      method: "GET",
      token,
    });
  }

  /**
   * Notice this function takes NO target handle argument.
   * The server ALWAYS derives the target handle from the verified Bearer token.
   */
  function getMyIncomingFriends(token) {
    return request("my-incoming-friends", {
      method: "GET",
      token,
    });
  }

  globalThis.CFG_API = {
    request,
    verifyStart,
    verifyFinish,
    logout,
    addFriend,
    removeFriend,
    syncFriends,
    getMyFriends,
    getMyIncomingFriends,
  };
})();
