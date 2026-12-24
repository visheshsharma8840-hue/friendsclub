/**
 * Backend API client for Supabase Edge Functions.
 */
(function () {
  "use strict";

  async function request(endpoint, options = {}) {
    const config = globalThis.CFG_CONFIG;
    if (!config.isCloudConfigured()) {
      const err = new Error("This feature is unavailable right now.");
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
    let payload = null;
    let parseFailed = false;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      try {
        payload = await response.json();
      } catch (jsonError) {
        if (jsonError && jsonError.name === "AbortError") {
          throw jsonError;
        }
        payload = null;
        parseFailed = true;
      }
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
            : response.status >= 500
              ? "SERVER_ERROR"
              : "API_ERROR";
      throw err;
    }

    // Reject non-JSON or non-object 2xx responses instead of silently treating them as empty data.
    if (parseFailed || !payload || typeof payload !== "object" || Array.isArray(payload)) {
      const err = new Error("Server returned an invalid response.");
      err.status = response.status;
      err.code = "INVALID_RESPONSE";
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

  function verifyFinish(handle, code, challengeSecret) {
    return request("verify-finish", {
      method: "POST",
      body: {
        handle: globalThis.CFG_UTILS.normalizeHandle(handle),
        code,
        challengeSecret,
      },
    });
  }

  function logout(token) {
    return request("logout", {
      method: "POST",
      token,
    });
  }

  function deleteAccount(token) {
    return request("account-delete", {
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
    deleteAccount,
    addFriend,
    removeFriend,
    syncFriends,
    getMyFriends,
    getMyIncomingFriends,
  };
})();
