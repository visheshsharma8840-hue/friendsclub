/**
 * Popup script for Friend'sClub.
 *
 * Uses safe DOM rendering (textContent + createEl) everywhere and communicates
 * with background.js via the cross-browser CFG_BROWSER shim.
 * Reads theme and rank cache from storage.local (never calls Codeforces API directly).
 */
(function () {
  "use strict";

  const browserApi = globalThis.CFG_BROWSER;
  const utils = globalThis.CFG_UTILS;
  const storage = globalThis.CFG_STORAGE;

  const els = {
    statusBadge: document.getElementById("statusBadge"),
    alertBanner: document.getElementById("alertBanner"),
    verifiedAtLabel: document.getElementById("verifiedAtLabel"),
    themeButtons: Array.from(document.querySelectorAll(".theme-btn")),

    verifiedView: document.getElementById("verifiedView"),
    verifiedHandleLink: document.getElementById("verifiedHandleLink"),
    logoutBtn: document.getElementById("logoutBtn"),
    deleteAccountBtn: document.getElementById("deleteAccountBtn"),
    deleteConfirmBox: document.getElementById("deleteConfirmBox"),
    confirmDeleteBtn: document.getElementById("confirmDeleteBtn"),
    cancelDeleteBtn: document.getElementById("cancelDeleteBtn"),

    verifyStartView: document.getElementById("verifyStartView"),
    unavailableNotice: document.getElementById("unavailableNotice"),
    verifyStartForm: document.getElementById("verifyStartForm"),
    handleInput: document.getElementById("handleInput"),
    startVerifyBtn: document.getElementById("startVerifyBtn"),

    verifyPendingView: document.getElementById("verifyPendingView"),
    pendingHandleText: document.getElementById("pendingHandleText"),
    countdownText: document.getElementById("countdownText"),
    challengeCodeText: document.getElementById("challengeCodeText"),
    copyCodeBtn: document.getElementById("copyCodeBtn"),
    cfSettingsLink: document.getElementById("cfSettingsLink"),
    verifyWaitNote: document.getElementById("verifyWaitNote"),
    finishVerifyBtn: document.getElementById("finishVerifyBtn"),
    cancelVerifyBtn: document.getElementById("cancelVerifyBtn"),

    friendsCount: document.getElementById("friendsCount"),
    refreshFriendsBtn: document.getElementById("refreshFriendsBtn"),
    consentNotice: document.getElementById("consentNotice"),
    consentSubNotice: document.getElementById("consentSubNotice"),
    syncFriendsLink: document.getElementById("syncFriendsLink"),
    syncMetaRow: document.getElementById("syncMetaRow"),
    friendsLoading: document.getElementById("friendsLoading"),
    friendsEmpty: document.getElementById("friendsEmpty"),
    friendsList: document.getElementById("friendsList"),
  };

  let state = null;
  let countdownTimer = null;
  let alertTimer = null;
  let themeMode = "auto";
  let lastPageTheme = null;
  let rankCache = {};

  function getSystemPrefersDark() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch {
      return false;
    }
  }

  function applyTheme() {
    const effective = utils.resolveEffectiveTheme(themeMode, lastPageTheme, getSystemPrefersDark());
    document.documentElement.setAttribute("data-cfg-theme", effective);
    for (const btn of els.themeButtons) {
      const mode = btn.getAttribute("data-theme-mode");
      btn.setAttribute("aria-pressed", mode === themeMode ? "true" : "false");
    }
  }

  function getCachedRank(handle) {
    const h = utils.normalizeHandle(handle);
    const entry = rankCache[h];
    if (!entry || !Number.isFinite(entry.fetchedAt)) return null;
    if (Date.now() - entry.fetchedAt >= utils.RANK_CACHE_TTL_MS) return null;
    return typeof entry.rank === "string" ? entry.rank : null;
  }

  function showAlert(message, type = "info", durationMs = 4500) {
    if (alertTimer) clearTimeout(alertTimer);
    els.alertBanner.textContent = message;
    els.alertBanner.className = `alert alert-${type}`;
    if (durationMs > 0) {
      alertTimer = setTimeout(() => {
        els.alertBanner.classList.add("hidden");
      }, durationMs);
    }
  }

  function clearAlert() {
    if (alertTimer) clearTimeout(alertTimer);
    els.alertBanner.classList.add("hidden");
  }

  function stopCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  const MAX_VERIFY_AUTO_RETRIES = 10;
  const VERIFY_AUTO_RETRY_MS = 45000;
  const VERIFY_WAIT_MESSAGE =
    "Codeforces is as slow as your relationship, so sit back, relax, and drink some water for the next 2 minutes.";
  let retryTimer = null;
  let verifyAutoRetryCount = 0;
  let lastVerifyChallengeCode = null;
  let keepVerifySuccessAlert = false;
  let pendingCheckAfter = null;
  let verifyChecking = false;

  function stopVerifyRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function startCountdown(expiresAt, checkAfter) {
    stopCountdown();
    const target = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
    const readyAt = Number.isFinite(checkAfter) ? checkAfter : Date.parse(checkAfter);
    pendingCheckAfter = Number.isFinite(readyAt) ? readyAt : null;

    if (!Number.isFinite(target) || Date.now() >= target) {
      els.countdownText.textContent = "Expired";
      els.finishVerifyBtn.disabled = true;
      els.finishVerifyBtn.textContent = "Check & Verify";
      els.verifyWaitNote.classList.add("hidden");
      showAlert("Code expired. Request a new one.", "error", 0);
      return;
    }

    function tick() {
      const now = Date.now();
      const text = utils.formatCountdown(target);
      if (text === "00:00" || now >= target) {
        stopCountdown();
        els.countdownText.textContent = "Expired";
        els.finishVerifyBtn.disabled = true;
        els.finishVerifyBtn.textContent = "Check & Verify";
        els.verifyWaitNote.classList.add("hidden");
        showAlert("Code expired. Request a new one.", "error", 0);
        loadState(false);
        return;
      }

      if (pendingCheckAfter && now < pendingCheckAfter) {
        const waitText = utils.formatCountdown(pendingCheckAfter);
        els.countdownText.textContent = `Wait ${waitText}`;
        els.finishVerifyBtn.disabled = true;
        els.finishVerifyBtn.textContent = `Check & Verify (${waitText})`;
        els.verifyWaitNote.textContent = VERIFY_WAIT_MESSAGE;
        els.verifyWaitNote.classList.remove("hidden");
        return;
      }

      pendingCheckAfter = null;
      els.verifyWaitNote.classList.add("hidden");
      els.countdownText.textContent = text ? `Expires in ${text}` : "";
      if (!verifyChecking) {
        els.finishVerifyBtn.disabled = false;
        els.finishVerifyBtn.textContent = "Check & Verify";
      }
    }

    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  function renderVerifiedHandle() {
    if (!state || !state.session || !state.session.handle) return;
    const handle = state.session.handle;
    els.verifiedHandleLink.setAttribute("href", utils.getProfileUrl(handle));
    els.verifiedHandleLink.replaceChildren(
      utils.createRankHandleNode(handle, getCachedRank(handle))
    );
  }

  function renderFriends(friends) {
    const list = Array.isArray(friends) ? friends : [];
    els.friendsCount.textContent = `(${list.length})`;
    els.friendsLoading.classList.add("hidden");
    els.friendsList.replaceChildren();

    if (list.length === 0) {
      els.friendsEmpty.classList.remove("hidden");
      return;
    }

    els.friendsEmpty.classList.add("hidden");

    for (const handle of list) {
      const link = utils.createEl(
        "a",
        {
          className: "friend-link",
          attrs: {
            href: utils.getProfileUrl(handle),
            target: "_blank",
            rel: "noopener noreferrer",
          },
        },
        [utils.createRankHandleNode(handle, getCachedRank(handle))]
      );

      const removeBtn = utils.createEl("button", {
        className: "remove-btn",
        text: "Remove",
        attrs: {
          type: "button",
          "aria-label": `Remove ${handle}`,
          title: "Removes here; syncing again re-adds starred Codeforces friends",
        },
        on: {
          click: async () => {
            removeBtn.disabled = true;
            removeBtn.textContent = "...";
            const res = await send("REMOVE_FRIEND", { handle });
            if (!res.ok) {
              showAlert(res.error || "Could not remove friend.", "error");
              removeBtn.disabled = false;
              removeBtn.textContent = "Remove";
              return;
            }
            showAlert(`Removed ${handle}.`, "info", 2500);
            const nextFriends = Array.isArray(res.friends)
              ? res.friends
              : list.filter((h) => h !== handle);
            if (state) state.friends = nextFriends;
            renderFriends(nextFriends);
          },
        },
      });

      els.friendsList.appendChild(
        utils.createEl("li", { className: "friend-item" }, [link, removeBtn])
      );
    }
  }

  function renderState(nextState) {
    stopVerifyRetry();
    state = nextState;
    stopCountdown();

    if (state.socialSettingsUrl) {
      els.cfSettingsLink.setAttribute("href", state.socialSettingsUrl);
    }

    if (state.friendsPageUrl) {
      els.syncFriendsLink.setAttribute("href", state.friendsPageUrl);
    }

    const isCloud = state.mode === "cloud";
    els.consentNotice.textContent = state.consentMainText
      || (isCloud ? utils.SYNC_CONSENT_MAIN : utils.LOCAL_SYNC_NOTICE_TEXT);
    const subText = typeof state.consentSubText === "string"
      ? state.consentSubText
      : (isCloud ? utils.SYNC_CONSENT_SUB : "");
    els.consentSubNotice.textContent = subText;
    els.consentSubNotice.classList.toggle("hidden", !subText);

    if (state.syncMeta && state.syncMeta.lastSyncedAt) {
      const rel = utils.formatRelativeTime(Date.parse(state.syncMeta.lastSyncedAt));
      els.syncMetaRow.textContent = `Last synced ${state.syncMeta.lastSyncedCount} friend(s) ${rel}`;
      els.syncMetaRow.classList.remove("hidden");
    } else {
      els.syncMetaRow.classList.add("hidden");
      els.syncMetaRow.textContent = "";
    }

    // Account view
    els.verifiedView.classList.add("hidden");
    els.verifyStartView.classList.add("hidden");
    els.verifyPendingView.classList.add("hidden");
    els.verifyWaitNote.classList.add("hidden");
    pendingCheckAfter = null;
    els.unavailableNotice.classList.add("hidden");
    els.verifiedAtLabel.textContent = "";

    if (state.session && state.session.handle) {
      els.statusBadge.textContent = "Verified";
      els.statusBadge.className = "status-text status-ok";
      els.verifiedView.classList.remove("hidden");
      renderVerifiedHandle();
      if (state.session.verifiedAt) {
        const d = new Date(state.session.verifiedAt);
        if (!Number.isNaN(d.getTime())) {
          els.verifiedAtLabel.textContent = d.toLocaleDateString();
        }
      }
    } else if (state.pendingVerification) {
      if (state.pendingVerification.code !== lastVerifyChallengeCode) {
        lastVerifyChallengeCode = state.pendingVerification.code;
        verifyAutoRetryCount = 0;
      }
      els.statusBadge.textContent = "Pending";
      els.statusBadge.className = "status-text status-warn";
      els.verifyPendingView.classList.remove("hidden");
      els.pendingHandleText.textContent = state.pendingVerification.handle;
      els.challengeCodeText.textContent = state.pendingVerification.code;
      startCountdown(
        state.pendingVerification.expiresAt,
        state.pendingVerification.checkAfter
      );
    } else {
      els.statusBadge.textContent = state.cloudConfigured ? "Not verified" : "";
      els.statusBadge.className = state.cloudConfigured ? "status-text status-warn" : "status-text";
      els.verifyStartView.classList.remove("hidden");
      if (!state.cloudConfigured) {
        els.unavailableNotice.classList.remove("hidden");
        els.verifyStartForm.classList.add("hidden");
      } else {
        els.verifyStartForm.classList.remove("hidden");
      }
    }

    if (state.sessionExpired) {
      keepVerifySuccessAlert = false;
      showAlert("Your session expired. Please verify again.", "error", 0);
    } else if (state.friendsWarning && !keepVerifySuccessAlert) {
      showAlert(`Could not refresh friends (${state.friendsWarning})`, "info", 5000);
    }
    keepVerifySuccessAlert = false;

    renderFriends(state.friends || []);
  }

  async function send(type, payload = {}) {
    try {
      const response = await browserApi.runtime.sendMessage({ type, ...payload });
      return response || { ok: false, error: "No response." };
    } catch (error) {
      return { ok: false, error: error.message || "Extension error." };
    }
  }

  async function loadState(force = false) {
    els.friendsLoading.classList.remove("hidden");
    els.friendsEmpty.classList.add("hidden");
    const res = await send("GET_STATE", { force });
    if (!res.ok) {
      els.friendsLoading.classList.add("hidden");
      showAlert(res.error || "Could not load state.", "error", 0);
      return;
    }
    renderState(res);
  }

  async function initThemeAndCache() {
    try {
      themeMode = await storage.getThemeMode();
      lastPageTheme = await storage.getDetectedPageTheme();
      rankCache = await storage.getRankCache();
    } catch {
      themeMode = "auto";
    }
    applyTheme();
  }

  // Theme switch listeners
  for (const btn of els.themeButtons) {
    btn.addEventListener("click", async () => {
      const next = btn.getAttribute("data-theme-mode");
      themeMode = await storage.setThemeMode(next);
      applyTheme();
    });
  }

  // React to system color scheme changes while in Auto with no detected page theme
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (mq && typeof mq.addEventListener === "function") {
      mq.addEventListener("change", () => applyTheme());
    }
  } catch {
    // Ignore
  }

  // React immediately to storage changes (theme or newly cached ranks)
  browserApi.storage.onChanged((changes) => {
    if (changes.cfg_theme_mode) {
      themeMode = utils.normalizeThemeMode(changes.cfg_theme_mode.newValue);
      applyTheme();
    }
    if (changes.cfg_detected_page_theme) {
      const val = changes.cfg_detected_page_theme.newValue;
      lastPageTheme = val === "light" || val === "dark" ? val : null;
      applyTheme();
    }
    if (changes.cfg_rank_cache && changes.cfg_rank_cache.newValue) {
      rankCache = changes.cfg_rank_cache.newValue;
      renderVerifiedHandle();
      if (state) renderFriends(state.friends || []);
    }
  });

  // Event listeners
  els.verifyStartForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearAlert();
    const handle = els.handleInput.value.trim();
    if (!utils.isValidHandle(handle)) {
      showAlert("Enter a valid handle (3-24 characters).", "error");
      return;
    }

    els.startVerifyBtn.disabled = true;
    els.startVerifyBtn.textContent = "Starting...";

    const res = await send("VERIFY_START", { handle });
    els.startVerifyBtn.disabled = false;
    els.startVerifyBtn.textContent = "Verify";

    if (!res.ok) {
      showAlert(res.error || "Could not start verification.", "error", 6000);
      return;
    }

    showAlert("Code ready. Paste it in your Codeforces settings.", "success");
    await loadState(false);
  });

  els.copyCodeBtn.addEventListener("click", async () => {
    const code = els.challengeCodeText.textContent;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      els.copyCodeBtn.textContent = "Copied!";
      setTimeout(() => {
        els.copyCodeBtn.textContent = "Copy";
      }, 1500);
    } catch {
      showAlert("Select and copy the code manually.", "info");
    }
  });

  els.finishVerifyBtn.addEventListener("click", async () => {
    clearAlert();
    if (!state || !state.pendingVerification) return;
    if (pendingCheckAfter && Date.now() < pendingCheckAfter) return;

    verifyChecking = true;
    els.finishVerifyBtn.disabled = true;
    els.finishVerifyBtn.textContent = "Checking...";

    stopVerifyRetry();
    const res = await send("VERIFY_FINISH", {
      handle: state.pendingVerification.handle,
      code: state.pendingVerification.code,
    });

    verifyChecking = false;
    els.finishVerifyBtn.disabled = false;
    els.finishVerifyBtn.textContent = "Check & Verify";

    if (!res.ok) {
      if (/code not found yet/i.test(res.error || "")) {
        const targetMs = Date.parse(state.pendingVerification.expiresAt);
        const hasTimeLeft = !Number.isFinite(targetMs) || targetMs - Date.now() > VERIFY_AUTO_RETRY_MS;
        if (verifyAutoRetryCount < MAX_VERIFY_AUTO_RETRIES && hasTimeLeft) {
          verifyAutoRetryCount += 1;
          showAlert(
            `Codeforces hasn't shown your change yet. Keep this open and we'll check again (${verifyAutoRetryCount}/${MAX_VERIFY_AUTO_RETRIES}).`,
            "info",
            0
          );
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (state && state.pendingVerification && !els.finishVerifyBtn.disabled) {
              els.finishVerifyBtn.click();
            }
          }, VERIFY_AUTO_RETRY_MS);
          return;
        }
        showAlert(
          "Codeforces still hasn't shown your code. Save it on Codeforces and click Check & Verify when ready.",
          "error",
          0
        );
        return;
      }
      showAlert(res.error || "Verification failed. Try again.", "error", 7000);
      return;
    }

    verifyAutoRetryCount = 0;
    lastVerifyChallengeCode = null;
    keepVerifySuccessAlert = true;
    showAlert(
      "Thanks for joining the club ❤️ Please change your First Name or Organization back to your original value after verifying. 🙏",
      "success",
      0
    );
    await loadState(true);
  });

  els.cancelVerifyBtn.addEventListener("click", async () => {
    stopVerifyRetry();
    verifyAutoRetryCount = 0;
    lastVerifyChallengeCode = null;
    await send("VERIFY_CANCEL");
    clearAlert();
    await loadState(false);
  });

  els.logoutBtn.addEventListener("click", async () => {
    els.logoutBtn.disabled = true;
    els.logoutBtn.textContent = "...";
    const res = await send("LOGOUT");
    els.logoutBtn.disabled = false;
    els.logoutBtn.textContent = "Logout";
    els.deleteConfirmBox.classList.add("hidden");
    if (res && res.serverRevoked === false) {
      showAlert(
        `Logged out here, but could not confirm logout online (${res.warning || "offline"}).`,
        "error",
        8000
      );
    } else {
      showAlert("Logged out.", "info", 3000);
    }
    await loadState(false);
  });

  els.deleteAccountBtn.addEventListener("click", () => {
    els.deleteConfirmBox.classList.remove("hidden");
  });

  els.cancelDeleteBtn.addEventListener("click", () => {
    els.deleteConfirmBox.classList.add("hidden");
  });

  els.confirmDeleteBtn.addEventListener("click", async () => {
    els.confirmDeleteBtn.disabled = true;
    els.confirmDeleteBtn.textContent = "Deleting...";
    const res = await send("DELETE_ACCOUNT");
    els.confirmDeleteBtn.disabled = false;
    els.confirmDeleteBtn.textContent = "Yes, delete";
    els.deleteConfirmBox.classList.add("hidden");
    if (!res.ok) {
      showAlert(res.error || "Could not delete account.", "error", 7000);
      return;
    }
    showAlert("Account and synced friends deleted.", "success", 5000);
    await loadState(false);
  });

  els.refreshFriendsBtn.addEventListener("click", async () => {
    await loadState(true);
  });

  window.addEventListener("pagehide", stopVerifyRetry);

  initThemeAndCache().then(() => loadState(false));
})();

