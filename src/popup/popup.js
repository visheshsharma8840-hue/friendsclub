/**
 * Popup script for Friend'sClub.
 *
 * Uses safe DOM rendering (textContent + createEl) everywhere and communicates
 * with background.js via the cross-browser CFG_BROWSER shim.
 */
(function () {
  "use strict";

  const browserApi = globalThis.CFG_BROWSER;
  const utils = globalThis.CFG_UTILS;

  const els = {
    statusBadge: document.getElementById("statusBadge"),
    alertBanner: document.getElementById("alertBanner"),
    verifiedAtLabel: document.getElementById("verifiedAtLabel"),

    verifiedView: document.getElementById("verifiedView"),
    verifiedHandleLink: document.getElementById("verifiedHandleLink"),
    logoutBtn: document.getElementById("logoutBtn"),
    deleteAccountBtn: document.getElementById("deleteAccountBtn"),
    deleteConfirmBox: document.getElementById("deleteConfirmBox"),
    confirmDeleteBtn: document.getElementById("confirmDeleteBtn"),
    cancelDeleteBtn: document.getElementById("cancelDeleteBtn"),

    verifyStartView: document.getElementById("verifyStartView"),
    localModeNotice: document.getElementById("localModeNotice"),
    verifyStartForm: document.getElementById("verifyStartForm"),
    handleInput: document.getElementById("handleInput"),
    startVerifyBtn: document.getElementById("startVerifyBtn"),

    verifyPendingView: document.getElementById("verifyPendingView"),
    pendingHandleText: document.getElementById("pendingHandleText"),
    countdownText: document.getElementById("countdownText"),
    challengeCodeText: document.getElementById("challengeCodeText"),
    copyCodeBtn: document.getElementById("copyCodeBtn"),
    cfSettingsLink: document.getElementById("cfSettingsLink"),
    finishVerifyBtn: document.getElementById("finishVerifyBtn"),
    cancelVerifyBtn: document.getElementById("cancelVerifyBtn"),

    friendsCount: document.getElementById("friendsCount"),
    refreshFriendsBtn: document.getElementById("refreshFriendsBtn"),
    consentNotice: document.getElementById("consentNotice"),
    syncFriendsLink: document.getElementById("syncFriendsLink"),
    syncMetaRow: document.getElementById("syncMetaRow"),
    friendsLoading: document.getElementById("friendsLoading"),
    friendsEmpty: document.getElementById("friendsEmpty"),
    friendsList: document.getElementById("friendsList"),

    versionLabel: document.getElementById("versionLabel"),
  };

  let state = null;
  let countdownTimer = null;
  let alertTimer = null;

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

  function startCountdown(expiresAt) {
    stopCountdown();
    const target = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
    if (!Number.isFinite(target) || Date.now() >= target) {
      els.countdownText.textContent = "Expired";
      showAlert("Verification code expired. Please request a new one.", "error", 0);
      return;
    }
    function tick() {
      const text = utils.formatCountdown(target);
      els.countdownText.textContent = text ? `Expires in ${text}` : "";
      if (text === "00:00") {
        stopCountdown();
        showAlert("Verification code expired. Please request a new one.", "error", 0);
        loadState(false);
      }
    }
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  function renderFriends(friends) {
    const list = Array.isArray(friends) ? friends : [];
    els.friendsCount.textContent = String(list.length);
    els.friendsLoading.classList.add("hidden");
    els.friendsList.replaceChildren();

    if (list.length === 0) {
      els.friendsEmpty.classList.remove("hidden");
      return;
    }

    els.friendsEmpty.classList.add("hidden");

    for (const handle of list) {
      const link = utils.createEl("a", {
        className: "friend-link",
        text: handle,
        attrs: {
          href: utils.getProfileUrl(handle),
          target: "_blank",
          rel: "noopener noreferrer",
        },
      });

      const removeBtn = utils.createEl("button", {
        className: "remove-btn",
        text: "Remove",
        attrs: {
          type: "button",
          "aria-label": `Remove ${handle}`,
          title: "Remove here (re-syncing /friends re-adds friends still starred on Codeforces)",
        },
        on: {
          click: async () => {
            removeBtn.disabled = true;
            removeBtn.textContent = "...";
            const res = await send("REMOVE_FRIEND", { handle });
            if (!res.ok) {
              showAlert(res.error || "Failed to remove friend.", "error");
              removeBtn.disabled = false;
              removeBtn.textContent = "Remove";
              return;
            }
            showAlert(`Removed ${handle}.`, "info", 2500);
            renderFriends(res.friends || []);
          },
        },
      });

      els.friendsList.appendChild(
        utils.createEl("li", { className: "friend-item" }, [link, removeBtn])
      );
    }
  }

  function renderState(nextState) {
    state = nextState;
    stopCountdown();

    if (state.version) {
      els.versionLabel.textContent = `v${state.version}`;
    }

    if (state.socialSettingsUrl) {
      els.cfSettingsLink.setAttribute("href", state.socialSettingsUrl);
    }

    if (state.friendsPageUrl) {
      els.syncFriendsLink.setAttribute("href", state.friendsPageUrl);
    }

    if (state.consentText) {
      els.consentNotice.textContent = state.consentText;
    }

    if (state.syncMeta && state.syncMeta.lastSyncedAt) {
      const rel = utils.formatRelativeTime(Date.parse(state.syncMeta.lastSyncedAt));
      els.syncMetaRow.textContent = `Last synced ${state.syncMeta.lastSyncedCount} friend(s) ${rel}`;
      els.syncMetaRow.classList.remove("hidden");
    } else {
      els.syncMetaRow.classList.add("hidden");
      els.syncMetaRow.textContent = "";
    }

    // Status badge + account view
    els.verifiedView.classList.add("hidden");
    els.verifyStartView.classList.add("hidden");
    els.verifyPendingView.classList.add("hidden");
    els.localModeNotice.classList.add("hidden");
    els.verifiedAtLabel.textContent = "";

    if (state.session && state.session.handle) {
      els.statusBadge.textContent = "Verified";
      els.statusBadge.className = "badge badge-success";
      els.verifiedView.classList.remove("hidden");
      els.verifiedHandleLink.textContent = state.session.handle;
      els.verifiedHandleLink.setAttribute("href", utils.getProfileUrl(state.session.handle));
      if (state.session.verifiedAt) {
        const d = new Date(state.session.verifiedAt);
        if (!Number.isNaN(d.getTime())) {
          els.verifiedAtLabel.textContent = `Verified ${d.toLocaleDateString()}`;
        }
      }
    } else if (state.pendingVerification) {
      els.statusBadge.textContent = "Pending";
      els.statusBadge.className = "badge badge-warning";
      els.verifyPendingView.classList.remove("hidden");
      els.pendingHandleText.textContent = state.pendingVerification.handle;
      els.challengeCodeText.textContent = state.pendingVerification.code;
      startCountdown(state.pendingVerification.expiresAt);
    } else {
      els.statusBadge.textContent = state.cloudConfigured ? "Not verified" : "Local mode";
      els.statusBadge.className = state.cloudConfigured ? "badge badge-warning" : "badge badge-muted";
      els.verifyStartView.classList.remove("hidden");
      if (!state.cloudConfigured) {
        els.localModeNotice.classList.remove("hidden");
        els.verifyStartForm.classList.add("hidden");
      } else {
        els.verifyStartForm.classList.remove("hidden");
      }
    }

    if (state.sessionExpired) {
      showAlert("Your previous session expired or was revoked. Please verify again.", "error", 0);
    } else if (state.friendsWarning) {
      showAlert(`Showing cached friends (${state.friendsWarning})`, "info", 5000);
    }

    renderFriends(state.friends || []);
  }

  async function send(type, payload = {}) {
    try {
      const response = await browserApi.runtime.sendMessage({ type, ...payload });
      return response || { ok: false, error: "Empty response from background script." };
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
      showAlert(res.error || "Could not load extension state.", "error", 0);
      return;
    }
    renderState(res);
  }

  // Event listeners
  els.verifyStartForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearAlert();
    const handle = els.handleInput.value.trim();
    if (!utils.isValidHandle(handle)) {
      showAlert("Enter a valid Codeforces handle (3-24 characters).", "error");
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

    showAlert("Code generated! Paste it in your Codeforces settings.", "success");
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
      showAlert("Could not copy automatically. Please select and copy the code.", "info");
    }
  });

  els.finishVerifyBtn.addEventListener("click", async () => {
    clearAlert();
    if (!state || !state.pendingVerification) return;

    els.finishVerifyBtn.disabled = true;
    els.finishVerifyBtn.textContent = "Checking Codeforces...";

    const res = await send("VERIFY_FINISH", {
      handle: state.pendingVerification.handle,
      code: state.pendingVerification.code,
    });

    els.finishVerifyBtn.disabled = false;
    els.finishVerifyBtn.textContent = "Check & Verify";

    if (!res.ok) {
      showAlert(res.error || "Verification failed. Check your profile settings and try again.", "error", 7000);
      return;
    }

    showAlert(`Verified as ${res.session.handle}! You can now remove the code from Codeforces.`, "success", 7000);
    await loadState(true);
  });

  els.cancelVerifyBtn.addEventListener("click", async () => {
    await send("VERIFY_CANCEL");
    clearAlert();
    await loadState(false);
  });

  els.logoutBtn.addEventListener("click", async () => {
    els.logoutBtn.disabled = true;
    els.logoutBtn.textContent = "Logging out...";
    const res = await send("LOGOUT");
    els.logoutBtn.disabled = false;
    els.logoutBtn.textContent = "Logout";
    els.deleteConfirmBox.classList.add("hidden");
    if (res && res.serverRevoked === false) {
      showAlert(
        `Logged out locally, but could not revoke your token on the server (${res.warning || "offline"}).`,
        "error",
        8000
      );
    } else {
      showAlert("Logged out and revoked this browser's session.", "info", 3000);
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
    els.confirmDeleteBtn.textContent = "Yes, Delete";
    els.deleteConfirmBox.classList.add("hidden");
    if (!res.ok) {
      showAlert(res.error || "Could not delete account data.", "error", 7000);
      return;
    }
    showAlert("Your Friend'sClub account and synced data were deleted.", "success", 5000);
    await loadState(false);
  });

  els.refreshFriendsBtn.addEventListener("click", async () => {
    await loadState(true);
  });

  loadState(false);
})();
