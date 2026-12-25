/**
 * Content script for Codeforces profile pages and /friends pages (v1.1.0).
 *
 * Security & reliability invariants:
 * - Uses safe DOM APIs only (createEl and textContent).
 * - Never scrapes /friends silently; requires explicit click & consent.
 * - Verifies logged-in Codeforces header handle matches verified session handle
 *   before showing incoming panel or uploading /friends (UI guard; server auth
 *   remains sole authority).
 * - Aborts sync if pagination is incomplete/failed or has ellipsis ("...").
 * - Uses monotonic request IDs so closing/reopening "See who" never stalls.
 * - Inserts panel OUTSIDE <ul>/<ol> lists for valid HTML.
 * - Checks event.isTrusted & live account state on native star clicks.
 */
(function () {
  "use strict";

  const browserApi = globalThis.CFG_BROWSER;
  const utils = globalThis.CFG_UTILS;
  const storage = globalThis.CFG_STORAGE;

  const SEE_WHO_BTN_ID = "cfg-see-who-btn";
  const PANEL_ROOT_ID = "cfg-incoming-panel-root";
  const SYNC_BANNER_ID = "cfg-sync-banner-root";
  const TOAST_ROOT_ID = "cfg-toast-root";
  const MAX_INIT_RETRIES = 3;

  let currentProfileHandle = null;
  let currentFriendOfCount = null;
  let panelOpen = false;
  let incomingRequestSeq = 0;
  let initRetryCount = 0;
  let initialized = false;
  let pendingEmptySyncConfirm = false;

  // Theme state
  let themeMode = "auto";
  let lastDetectedPageTheme = null;
  let currentEffectiveTheme = "light";
  let themeObserver = null;
  let themeCheckTimer = null;

  // Rank cache state (read from storage, fetched in batches with >= 2s spacing)
  let rankCache = {};
  const rankAttemptedHandles = new Set();
  const pendingRankHandles = new Set();
  let rankFetchInFlight = false;
  let lastRankFetchAt = 0;
  let lastIncomingHandles = [];

  // /friends banner state so it stays in sync with session/consent changes
  let bannerShownMode = null;
  let bannerSyncing = false;
  let bannerConsentMainEl = null;
  let bannerConsentSubEl = null;
  let bannerStatusEl = null;
  let bannerSyncBtn = null;

  // Dynamic context checked inside native star click handlers (never stale closure!).
  let activeStarContext = null;

  function applyThemeToInjectedRoots(theme) {
    currentEffectiveTheme = theme === "dark" ? "dark" : "light";
    for (const id of [SEE_WHO_BTN_ID, PANEL_ROOT_ID, SYNC_BANNER_ID, TOAST_ROOT_ID]) {
      const el = document.getElementById(id);
      if (el && el.getAttribute("data-cfg-theme") !== currentEffectiveTheme) {
        el.setAttribute("data-cfg-theme", currentEffectiveTheme);
      }
    }
  }

  function detectAndApplyTheme() {
    const detected = utils.detectPageTheme(document, window);
    if (detected !== lastDetectedPageTheme) {
      lastDetectedPageTheme = detected;
      if (storage && typeof storage.setDetectedPageTheme === "function") {
        storage.setDetectedPageTheme(detected).catch(() => {});
      }
    }
    const effective = utils.resolveEffectiveTheme(themeMode, detected, false);
    applyThemeToInjectedRoots(effective);
  }

  function scheduleThemeCheck() {
    if (themeCheckTimer) clearTimeout(themeCheckTimer);
    themeCheckTimer = setTimeout(() => {
      themeCheckTimer = null;
      detectAndApplyTheme();
    }, 150);
  }

  function isOwnElement(node) {
    if (!node || typeof node !== "object") return false;
    const id = node.id;
    if (
      id === SEE_WHO_BTN_ID ||
      id === PANEL_ROOT_ID ||
      id === SYNC_BANNER_ID ||
      id === TOAST_ROOT_ID
    ) {
      return true;
    }
    if (typeof node.closest === "function") {
      return Boolean(
        node.closest(`#${SEE_WHO_BTN_ID}, #${PANEL_ROOT_ID}, #${SYNC_BANNER_ID}, #${TOAST_ROOT_ID}`)
      );
    }
    return false;
  }

  function startThemeObserver() {
    if (themeObserver || typeof MutationObserver !== "function") return;
    themeObserver = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        if (m.attributeName === "data-cfg-theme") continue;
        if (isOwnElement(m.target)) continue;
        if (m.type === "attributes") {
          relevant = true;
          break;
        }
        if (m.type === "childList") {
          const nodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
          for (const n of nodes) {
            const tag = (n.tagName || "").toUpperCase();
            if (tag === "STYLE" || tag === "LINK") {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
        }
      }
      if (relevant) scheduleThemeCheck();
    });

    const attrOpts = {
      attributes: true,
      attributeFilter: ["style", "class", "data-darkreader-scheme", "data-darkreader-mode", "data-theme"],
    };
    if (document.documentElement) {
      themeObserver.observe(document.documentElement, attrOpts);
    }
    if (document.body) {
      themeObserver.observe(document.body, attrOpts);
    }
    if (document.head) {
      themeObserver.observe(document.head, { childList: true });
    }
  }

  async function initTheme() {
    if (storage && typeof storage.getThemeMode === "function") {
      try {
        themeMode = await storage.getThemeMode();
      } catch {
        themeMode = "auto";
      }
    }
    detectAndApplyTheme();
    startThemeObserver();
  }

  function getCachedRank(handle) {
    const h = utils.normalizeHandle(handle);
    const entry = rankCache[h];
    if (!entry || !Number.isFinite(entry.fetchedAt)) return null;
    if (Date.now() - entry.fetchedAt >= utils.RANK_CACHE_TTL_MS) return null;
    return typeof entry.rank === "string" ? entry.rank : null;
  }

  function refreshVisibleIncomingRanks() {
    const panel = document.getElementById(PANEL_ROOT_ID);
    if (!panel || lastIncomingHandles.length === 0) return;
    const slots = panel.querySelectorAll("[data-cfg-rank-handle]");
    for (const slot of slots) {
      const handle = slot.getAttribute("data-cfg-rank-handle");
      if (!handle) continue;
      slot.replaceChildren(utils.createRankHandleNode(handle, getCachedRank(handle)));
    }
  }

  async function ensureRanksLoaded(handles) {
    if (!Array.isArray(handles) || handles.length === 0) return;

    for (const raw of handles) {
      const h = utils.normalizeHandle(raw);
      if (utils.isValidHandle(h) && !rankAttemptedHandles.has(h)) {
        pendingRankHandles.add(h);
      }
    }

    if (rankFetchInFlight) return;

    rankFetchInFlight = true;
    try {
      while (pendingRankHandles.size > 0) {
        if (storage && typeof storage.getRankCache === "function") {
          try {
            rankCache = await storage.getRankCache();
          } catch {
            // Keep existing in-memory cache
          }
        }

        const now = Date.now();
        const ttl = utils.RANK_CACHE_TTL_MS;
        const batchCandidates = [...pendingRankHandles];
        pendingRankHandles.clear();

        const uniqueNeeded = [];
        for (const h of batchCandidates) {
          if (rankAttemptedHandles.has(h)) continue;
          const entry = rankCache[h];
          if (entry && Number.isFinite(entry.fetchedAt) && now - entry.fetchedAt < ttl) {
            continue;
          }
          uniqueNeeded.push(h);
        }

        if (uniqueNeeded.length === 0) continue;

        const result = await utils.fetchRanksBatched(uniqueNeeded, {
          lastRequestAt: lastRankFetchAt,
          delayMs: utils.RANK_FETCH_DELAY_MS,
          batchSize: utils.RANK_BATCH_SIZE,
          onBatch: async (partial) => {
            const ts = Date.now();
            for (const [h, r] of Object.entries(partial)) {
              rankCache[h] = { rank: r, fetchedAt: ts };
            }
            refreshVisibleIncomingRanks();
            if (storage && typeof storage.mergeRankCache === "function") {
              try {
                await storage.mergeRankCache(partial);
              } catch {
                // Non-fatal
              }
            }
          },
        });
        lastRankFetchAt = result.lastRequestAt || Date.now();
        for (const h of result.attempted) {
          rankAttemptedHandles.add(h);
        }
        // On failure, stop retrying these handles in this page session.
        if (result.failed) {
          for (const h of uniqueNeeded) {
            rankAttemptedHandles.add(h);
          }
        }
      }
    } finally {
      rankFetchInFlight = false;
    }
  }

  function showToast(message, variant = "info") {
    let container = document.getElementById(TOAST_ROOT_ID);
    if (!container) {
      container = utils.createEl("div", {
        id: TOAST_ROOT_ID,
        className: "cfg-toast-container",
        attrs: {
          role: "status",
          "aria-live": "polite",
          "data-cfg-theme": currentEffectiveTheme,
        },
      });
      document.body.appendChild(container);
    } else {
      container.setAttribute("data-cfg-theme", currentEffectiveTheme);
    }

    const toastClass =
      variant === "success"
        ? "cfg-toast cfg-toast-success"
        : variant === "error"
          ? "cfg-toast cfg-toast-error"
          : "cfg-toast";

    const toast = utils.createEl("div", { className: toastClass, text: message });
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add("cfg-toast-hide");
      setTimeout(() => toast.remove(), 220);
    }, 3200);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function removeElementById(id) {
    const existing = document.getElementById(id);
    if (existing) existing.remove();
  }

  function removeProfileUi() {
    incomingRequestSeq += 1; // Cancel any in-flight render
    lastIncomingHandles = [];
    removeElementById(SEE_WHO_BTN_ID);
    removeElementById(PANEL_ROOT_ID);
    panelOpen = false;
  }

  function findFallbackPanelAnchor() {
    const userbox = document.querySelector(".userbox");
    if (userbox && userbox.parentElement) return { target: userbox, mode: "after" };

    const pageContent = document.getElementById("pageContent");
    if (pageContent) return { target: pageContent, mode: "prepend" };

    return null;
  }

  function ensureIncomingPanelRoot(friendOfItem) {
    let root = document.getElementById(PANEL_ROOT_ID);
    if (root) {
      root.setAttribute("data-cfg-theme", currentEffectiveTheme);
      return root;
    }

    root = utils.createEl("section", {
      id: PANEL_ROOT_ID,
      className: "cfg-panel",
      attrs: {
        "aria-label": "People who added you",
        "data-cfg-theme": currentEffectiveTheme,
      },
    });

    if (friendOfItem && friendOfItem.element && friendOfItem.element.parentElement) {
      const parent = friendOfItem.element.parentElement;
      const parentTag = (parent.tagName || "").toUpperCase();
      // Never insert a <section> directly inside a <ul> or <ol>; insert after the list.
      if (parentTag === "UL" || parentTag === "OL") {
        parent.insertAdjacentElement("afterend", root);
        return root;
      }
      const next = friendOfItem.element.nextElementSibling;
      parent.insertBefore(root, next);
      return root;
    }

    const anchor = findFallbackPanelAnchor();
    if (!anchor) return null;
    if (anchor.mode === "prepend") {
      anchor.target.prepend(root);
    } else {
      anchor.target.insertAdjacentElement("afterend", root);
    }
    return root;
  }

  function updateSeeWhoButtonState() {
    const btn = document.getElementById(SEE_WHO_BTN_ID);
    if (!btn) return;
    btn.setAttribute("aria-expanded", panelOpen ? "true" : "false");
    btn.setAttribute("data-cfg-theme", currentEffectiveTheme);
    btn.textContent = panelOpen ? "Hide" : "See who";
  }

  function renderPanelHeader(titleText, options = {}) {
    const actionChildren = [];
    if (typeof options.onRefresh === "function") {
      actionChildren.push(
        utils.createEl("button", {
          className: "cfg-btn cfg-btn-ghost",
          attrs: { type: "button", "aria-label": "Refresh list" },
          text: "Refresh",
          on: { click: options.onRefresh },
        })
      );
    }

    return utils.createEl("div", { className: "cfg-panel-header" }, [
      utils.createEl("div", { className: "cfg-panel-title-wrap" }, [
        utils.createEl("h3", { className: "cfg-panel-title", text: titleText }),
      ]),
      actionChildren.length > 0
        ? utils.createEl("div", { className: "cfg-panel-actions" }, actionChildren)
        : null,
    ]);
  }

  function renderIncomingLoading(root) {
    root.replaceChildren(
      renderPanelHeader("People who added you"),
      utils.createEl("div", { className: "cfg-panel-body" }, [
        utils.createEl("div", { className: "cfg-loading-row", text: "Loading..." }),
      ])
    );
  }

  function renderIncomingError(root, message, onRetry) {
    const retryBtn = utils.createEl("button", {
      className: "cfg-btn cfg-btn-ghost",
      attrs: { type: "button" },
      text: "Retry",
      on: { click: onRetry },
    });

    root.replaceChildren(
      renderPanelHeader("People who added you"),
      utils.createEl("div", { className: "cfg-panel-body" }, [
        utils.createEl("div", { className: "cfg-state-box cfg-state-error" }, [
          utils.createEl("div", { text: message }),
          retryBtn,
        ]),
      ])
    );
  }

  function renderVerifyPrompt(root, state) {
    const cloudConfigured = typeof state === "boolean" ? state : Boolean(state && state.cloudConfigured);
    const verifiedHandle = typeof state === "object" && state ? state.verifiedHandle : null;

    let guideText;
    if (!cloudConfigured) {
      guideText = "Verification is unavailable right now.";
    } else if (verifiedHandle && currentProfileHandle && verifiedHandle !== currentProfileHandle) {
      guideText = `Verified as ${verifiedHandle}. Log out in the popup to verify ${currentProfileHandle}.`;
    } else {
      guideText = "Open the Friend'sClub popup and verify your handle.";
    }

    const guideMsg = utils.createEl("div", {
      className: "cfg-meta-time",
      text: "",
    });

    const verifyBtn = utils.createEl("button", {
      className: "cfg-btn cfg-btn-primary",
      attrs: { type: "button" },
      text: verifiedHandle && currentProfileHandle && verifiedHandle !== currentProfileHandle
        ? `Switch account to ${currentProfileHandle}`
        : "Verify your account to see who added you",
      on: {
        click: () => {
          guideMsg.textContent = guideText;
          showToast(guideText, "info");
        },
      },
    });

    root.replaceChildren(
      renderPanelHeader("People who added you"),
      utils.createEl("div", { className: "cfg-panel-body" }, [
        utils.createEl("div", { className: "cfg-state-box" }, [
          verifyBtn,
          guideMsg,
        ]),
      ])
    );
  }

  function buildInviteBox() {
    const storeUrl = typeof utils.STORE_URL === "string" ? utils.STORE_URL.trim() : "";
    const children = [
      utils.createEl("p", {
        className: "cfg-invite-text",
        text: "Recruit some members for the club by sharing Friend'sClub with your gang.",
      }),
    ];

    if (storeUrl) {
      const copyBtn = utils.createEl("button", {
        className: "cfg-btn cfg-btn-ghost",
        attrs: { type: "button" },
        text: "Copy invite link",
        on: {
          click: async () => {
            try {
              await navigator.clipboard.writeText(storeUrl);
              copyBtn.textContent = "Copied!";
              setTimeout(() => {
                copyBtn.textContent = "Copy invite link";
              }, 1500);
            } catch {
              showToast(`Invite link: ${storeUrl}`, "info");
            }
          },
        },
      });
      children.push(copyBtn);
      children.push(
        utils.createEl("p", {
          className: "cfg-invite-sub",
          text: "Go on, and recruit some members for club",
        })
      );
    }

    return utils.createEl("div", { className: "cfg-invite-box" }, children);
  }

  function renderIncomingResult(root, data, onRefresh) {
    const handles = Array.isArray(data.incoming) ? data.incoming : [];
    lastIncomingHandles = handles;

    const body = utils.createEl("div", { className: "cfg-panel-body" });

    if (currentFriendOfCount !== null) {
      body.appendChild(
        utils.createEl("p", { className: "cfg-summary-line" }, [
          utils.createEl("span", { className: "cfg-summary-highlight", text: String(handles.length) }),
          " of ",
          utils.createEl("span", { className: "cfg-summary-highlight", text: String(currentFriendOfCount) }),
          " identified",
        ])
      );
    }

    if (data.warning) {
      body.appendChild(
        utils.createEl("div", {
          className: "cfg-warning-banner",
          text: `Could not refresh right now (${data.warning})`,
        })
      );
    }

    if (handles.length === 0) {
      body.appendChild(
        utils.createEl("div", { className: "cfg-state-box" }, [
          utils.createEl("div", { text: "Nobody here yet." }),
        ])
      );
    } else {
      const list = utils.createEl("ol", { className: "cfg-incoming-list" });
      handles.forEach((handle, index) => {
        const handleSlot = utils.createEl(
          "span",
          { attrs: { "data-cfg-rank-handle": handle } },
          [utils.createRankHandleNode(handle, getCachedRank(handle))]
        );
        const link = utils.createEl(
          "a",
          {
            className: "cfg-handle-chip",
            attrs: {
              href: utils.getProfileUrl(handle),
              rel: "noopener noreferrer",
            },
          },
          [
            utils.createEl("span", { className: "cfg-handle-chip-index", text: `${index + 1}.` }),
            handleSlot,
          ]
        );
        list.appendChild(utils.createEl("li", { className: "cfg-incoming-item" }, [link]));
      });
      body.appendChild(list);
    }

    body.appendChild(buildInviteBox());

    root.replaceChildren(
      renderPanelHeader("People who added you", { onRefresh }),
      body
    );

    if (handles.length > 0) {
      ensureRanksLoaded(handles).catch(() => {});
    }
  }

  async function loadIncomingPanel(friendOfItem, force = false) {
    const reqId = ++incomingRequestSeq;
    const root = ensureIncomingPanelRoot(friendOfItem);
    if (!root) return;

    if (storage && typeof storage.getRankCache === "function") {
      try {
        rankCache = await storage.getRankCache();
      } catch {
        // Non-fatal
      }
    }

    renderIncomingLoading(root);

    try {
      const result = await browserApi.runtime.sendMessage({
        type: "GET_INCOMING_FRIENDS",
        force,
      });

      // Discard stale response if user closed or reopened panel while loading.
      if (reqId !== incomingRequestSeq || !panelOpen) return;

      const currentRoot = document.getElementById(PANEL_ROOT_ID);
      if (!currentRoot) return;

      if (!result || !result.ok) {
        if (result && result.code === "UNAUTHORIZED") {
          renderVerifyPrompt(currentRoot, true);
          return;
        }
        renderIncomingError(
          currentRoot,
          (result && result.error) || "Could not load list.",
          () => loadIncomingPanel(friendOfItem, true)
        );
        return;
      }

      renderIncomingResult(currentRoot, result, () => loadIncomingPanel(friendOfItem, true));
    } catch (err) {
      if (reqId !== incomingRequestSeq || !panelOpen) return;
      const currentRoot = document.getElementById(PANEL_ROOT_ID);
      if (!currentRoot) return;
      renderIncomingError(
        currentRoot,
        err.message || "Network error. Please retry.",
        () => loadIncomingPanel(friendOfItem, true)
      );
    }
  }

  function ensureSeeWhoButton(friendOfItem, state) {
    let btn = document.getElementById(SEE_WHO_BTN_ID);
    const parentTarget =
      (friendOfItem && friendOfItem.element) ||
      document.querySelector(".userbox .info .main-info") ||
      document.querySelector(".userbox .info");

    if (!parentTarget) return;

    if (!btn) {
      btn = utils.createEl("button", {
        id: SEE_WHO_BTN_ID,
        className: "cfg-see-who-btn",
        attrs: {
          type: "button",
          "aria-expanded": panelOpen ? "true" : "false",
          "aria-controls": PANEL_ROOT_ID,
          "data-cfg-theme": currentEffectiveTheme,
        },
        text: panelOpen ? "Hide" : "See who",
      });
      parentTarget.appendChild(btn);
    }

    btn.onclick = async () => {
      panelOpen = !panelOpen;
      updateSeeWhoButtonState();

      if (!panelOpen) {
        incomingRequestSeq += 1;
        lastIncomingHandles = [];
        removeElementById(PANEL_ROOT_ID);
        return;
      }

      const root = ensureIncomingPanelRoot(friendOfItem);
      if (!root) return;

      if (state.mode === "cloud" && state.isSelf) {
        await loadIncomingPanel(friendOfItem, false);
      } else {
        renderVerifyPrompt(root, state);
      }
    };

    updateSeeWhoButtonState();
  }

  /**
   * Optional enhancement: mirrors trusted clicks on Codeforces' native star
   * icon ONLY when the user is verified, has explicitly consented via a synced
   * /friends upload, AND is logged into the matching Codeforces account.
   */
  function syncNativeStarContext(state, headerHandle) {
    if (
      state.mode === "cloud" &&
      state.hasSyncedConsent &&
      !state.isSelf &&
      headerHandle &&
      state.verifiedHandle &&
      headerHandle === state.verifiedHandle
    ) {
      activeStarContext = {
        profileHandle: state.profileHandle,
        verifiedHandle: state.verifiedHandle,
      };
    } else {
      activeStarContext = null;
      return;
    }

    const stars = document.querySelectorAll(
      ".userbox .addFriend, .userbox .removeFriend, .userbox img.addFriend, .userbox img.removeFriend"
    );

    for (const star of stars) {
      if (star.dataset && star.dataset.cfgBound === "1") continue;
      if (star.dataset) star.dataset.cfgBound = "1";

      star.addEventListener("click", (event) => {
        // Reject synthetic programmatic clicks.
        if (!event.isTrusted) return;
        // Re-check live context (never rely on a stale closure after account switch/logout).
        if (!activeStarContext) return;
        const liveHeader = utils.extractLoggedInHandle(document);
        if (!liveHeader || liveHeader !== activeStarContext.verifiedHandle) return;
        if (star.dataset && star.dataset.cfgPending === "1") return;
        if (star.dataset) star.dataset.cfgPending = "1";

        const cls = (star.className || "").toLowerCase();
        const isCurrentlyRemove = cls.includes("removefriend");
        const messageType = isCurrentlyRemove ? "REMOVE_FRIEND" : "ADD_FRIEND";
        const targetHandle = activeStarContext.profileHandle;

        browserApi.runtime
          .sendMessage({
            type: messageType,
            handle: targetHandle,
            source: "star",
            cfHeaderHandle: liveHeader,
          })
          .then((res) => {
            if (res && res.ok) {
              showToast(
                messageType === "ADD_FRIEND"
                  ? `Added ${targetHandle}.`
                  : `Removed ${targetHandle}.`,
                "success"
              );
            } else {
              showToast(
                (res && res.error) ||
                  (messageType === "ADD_FRIEND"
                    ? `Could not add ${targetHandle}.`
                    : `Could not remove ${targetHandle}.`),
                "error"
              );
            }
          })
          .catch(() => {
            showToast(
              messageType === "ADD_FRIEND"
                ? `Could not add ${targetHandle}.`
                : `Could not remove ${targetHandle}.`,
              "error"
            );
          })
          .finally(() => {
            setTimeout(() => {
              if (star.dataset) delete star.dataset.cfgPending;
            }, 600);
          });
      }, { capture: true });
    }
  }

  async function initProfilePage() {
    const rawHandle = utils.extractHandleFromUrl(window.location.href);
    if (!rawHandle) return;

    currentProfileHandle = utils.normalizeHandle(rawHandle);

    let state;
    try {
      state = await browserApi.runtime.sendMessage({
        type: "GET_PROFILE_STATE",
        profileHandle: currentProfileHandle,
      });
      initRetryCount = 0;
    } catch {
      if (initRetryCount < MAX_INIT_RETRIES) {
        initRetryCount += 1;
        setTimeout(initProfilePage, 400 * initRetryCount);
      }
      return;
    }

    if (!state || !state.ok) return;

    // UI hint: compare top-right Codeforces header handle to profile handle.
    // If logged out of Codeforces entirely (headerHandle === null), hide the private panel.
    const headerHandle = utils.extractLoggedInHandle(document);
    const isOwnProfileUi = Boolean(headerHandle && headerHandle === currentProfileHandle);

    if (!isOwnProfileUi) {
      removeProfileUi();
      syncNativeStarContext(state, headerHandle);
      return;
    }

    activeStarContext = null;
    const friendOfItem = utils.findFriendOfListItem(document);
    currentFriendOfCount = friendOfItem ? friendOfItem.count : null;

    ensureSeeWhoButton(friendOfItem, state);

    if (panelOpen) {
      const root = ensureIncomingPanelRoot(friendOfItem);
      if (!root) return;
      if (state.mode === "cloud" && state.isSelf) {
        await loadIncomingPanel(friendOfItem, false);
      } else {
        renderVerifyPrompt(root, state);
      }
    }
  }

  async function collectAllFriendHandles(onProgress) {
    const headerHandle = utils.extractLoggedInHandle(document);
    if (!headerHandle || !utils.hasFriendsTable(document)) {
      return {
        handles: [],
        headerHandle,
        totalPagesRead: 0,
        failedPageCount: 0,
        invalidPageCount: 1,
        invalidCurrentPage: true,
        incompletePagination: false,
      };
    }

    const collected = new Set(
      utils.extractFriendHandlesFromDocument(document, { excludeHandle: headerHandle })
    );

    const pagination = utils.inspectFriendsPagination(document, window.location.href, 20);
    if (pagination.hasUnparsedEllipsis || pagination.exceededMaxPages) {
      return {
        handles: [],
        headerHandle,
        totalPagesRead: 1,
        failedPageCount: 0,
        invalidPageCount: 0,
        invalidCurrentPage: false,
        incompletePagination: true,
      };
    }

    const otherPages = pagination.urls;
    const failedPages = [];
    const invalidPages = [];

    for (let i = 0; i < otherPages.length; i++) {
      if (typeof onProgress === "function") {
        onProgress(`Reading page ${i + 2} of ${otherPages.length + 1}...`);
      }
      await sleep(350);
      try {
        const res = await fetch(otherPages[i], { credentials: "same-origin" });
        if (!res.ok) {
          failedPages.push(otherPages[i]);
          continue;
        }
        const html = await res.text();
        const parsed = new DOMParser().parseFromString(html, "text/html");
        const pageHeader = utils.extractLoggedInHandle(parsed);
        if (!pageHeader || pageHeader !== headerHandle || !utils.hasFriendsTable(parsed)) {
          invalidPages.push(otherPages[i]);
          continue;
        }
        const pageHandles = utils.extractFriendHandlesFromDocument(parsed, { excludeHandle: headerHandle });
        if (pageHandles.length === 0) {
          invalidPages.push(otherPages[i]);
          continue;
        }
        for (const h of pageHandles) collected.add(h);
      } catch {
        failedPages.push(otherPages[i]);
      }
    }

    return {
      handles: [...collected].sort(),
      headerHandle,
      totalPagesRead: otherPages.length + 1 - failedPages.length - invalidPages.length,
      failedPageCount: failedPages.length,
      invalidPageCount: invalidPages.length,
      invalidCurrentPage: false,
      incompletePagination: false,
    };
  }

  function applyFriendsBannerState(state, options = {}) {
    const isCloud = Boolean(state && state.mode === "cloud" && state.session);
    bannerShownMode = isCloud ? "cloud" : "local";

    if (bannerConsentMainEl) {
      bannerConsentMainEl.textContent = isCloud
        ? utils.SYNC_CONSENT_MAIN
        : utils.LOCAL_SYNC_NOTICE_TEXT;
    }

    if (bannerConsentSubEl) {
      const subText = isCloud ? utils.SYNC_CONSENT_SUB : "";
      bannerConsentSubEl.textContent = subText;
      bannerConsentSubEl.style.display = subText ? "" : "none";
    }

    if (!options.preserveStatus && bannerStatusEl) {
      bannerStatusEl.className = "cfg-sync-status cfg-sync-status-info";
      if (state && state.syncMeta && state.syncMeta.lastSyncedAt) {
        const rel = utils.formatRelativeTime(Date.parse(state.syncMeta.lastSyncedAt));
        bannerStatusEl.textContent = isCloud
          ? `Last synced ${state.syncMeta.lastSyncedCount} friend(s) ${rel}.`
          : `Saved on this device: ${state.syncMeta.lastSyncedCount} friend(s) ${rel}.`;
      } else {
        bannerStatusEl.textContent = "";
      }
    }
  }

  async function refreshFriendsBanner(options = {}) {
    if (bannerSyncing || !document.getElementById(SYNC_BANNER_ID)) return;
    let state = null;
    try {
      state = await browserApi.runtime.sendMessage({ type: "GET_STATE" });
    } catch {
      return;
    }
    if (!state || !state.ok || bannerSyncing) return;
    applyFriendsBannerState(state, { preserveStatus: pendingEmptySyncConfirm });
    if (options.loadRanks && Array.isArray(state.friends) && state.friends.length > 0) {
      ensureRanksLoaded(state.friends).catch(() => {});
    }
  }

  async function initFriendsPage() {
    if (document.getElementById(SYNC_BANNER_ID)) {
      await refreshFriendsBanner();
      return;
    }

    const anchor =
      document.querySelector("#pageContent .datatable") ||
      document.querySelector(".datatable") ||
      document.getElementById("pageContent");
    if (!anchor) return;

    // Render the banner immediately from local storage (no network wait) so the
    // Sync button shows up right away even when the backend is cold-starting.
    let initialState = null;
    if (storage && typeof storage.getSession === "function") {
      try {
        const [cachedSession, cachedSyncMeta] = await Promise.all([
          storage.getSession(),
          typeof storage.getSyncMeta === "function" ? storage.getSyncMeta() : null,
        ]);
        initialState = {
          mode: cachedSession ? "cloud" : "local",
          session: cachedSession ? { handle: cachedSession.handle } : null,
          syncMeta: cachedSyncMeta || null,
        };
      } catch {
        initialState = null;
      }
    }

    // Re-check after awaiting storage so overlapping calls never insert two banners.
    if (document.getElementById(SYNC_BANNER_ID)) return;

    bannerConsentMainEl = utils.createEl("p", {
      className: "cfg-sync-consent",
      text: "",
    });
    bannerConsentSubEl = utils.createEl("p", {
      className: "cfg-sync-sub",
      text: "",
    });
    bannerStatusEl = utils.createEl("p", {
      className: "cfg-sync-status cfg-sync-status-info",
      text: "",
    });
    bannerSyncBtn = utils.createEl("button", {
      className: "cfg-btn cfg-btn-primary",
      attrs: { type: "button" },
      text: "Sync Friends Now",
    });

    applyFriendsBannerState(initialState);

    bannerSyncBtn.addEventListener("click", async () => {
      if (bannerSyncing) return;
      bannerSyncing = true;
      bannerSyncBtn.disabled = true;
      bannerSyncBtn.textContent = "Syncing...";
      bannerStatusEl.className = "cfg-sync-status cfg-sync-status-info";
      bannerStatusEl.textContent = "Checking account...";
      let modeChangedNeedsReclick = false;

      try {
        // Re-read fresh state right before syncing to avoid stale notice or account mismatch.
        const freshState = await browserApi.runtime.sendMessage({ type: "GET_ACCOUNT" });
        if (!freshState || !freshState.ok) {
          throw new Error("Could not check your account right now. Please retry.");
        }

        const freshCloud = Boolean(freshState.mode === "cloud" && freshState.session);
        const freshMode = freshCloud ? "cloud" : "local";

        if (freshMode !== bannerShownMode) {
          modeChangedNeedsReclick = true;
          pendingEmptySyncConfirm = false;
          applyFriendsBannerState(freshState, { preserveStatus: true });
          bannerStatusEl.className = "cfg-sync-status cfg-sync-status-warning";
          bannerStatusEl.textContent = freshCloud
            ? "Account changed. Review the upload notice above and click Sync Friends Now again."
            : "Account changed. Friends will be saved on this device only. Click Sync Friends Now again.";
          bannerSyncBtn.textContent = "Sync Friends Now";
          return;
        }

        const headerHandle = utils.extractLoggedInHandle(document);
        if (!headerHandle) {
          throw new Error("Could not confirm your Codeforces login. Please log in and retry.");
        }

        if (freshCloud && headerHandle !== freshState.session.handle) {
          throw new Error(
            `Logged into Codeforces as "${headerHandle}", but verified as "${freshState.session.handle}".`
          );
        }

        bannerStatusEl.textContent = "Reading friends from this page...";
        const collected = await collectAllFriendHandles((msg) => {
          bannerStatusEl.textContent = msg;
        });

        if (collected.invalidCurrentPage) {
          throw new Error(
            "Sync cancelled: this page does not look like a logged-in Codeforces friends table. Nothing was changed."
          );
        }

        if (collected.incompletePagination) {
          throw new Error(
            "Sync cancelled: too many pages (or truncated pagination '...'). Your list was left unchanged."
          );
        }

        if (collected.invalidPageCount > 0) {
          throw new Error(
            `Sync cancelled: ${collected.invalidPageCount} page(s) returned an unexpected login, challenge, or empty page. Nothing was changed.`
          );
        }

        if (collected.failedPageCount > 0) {
          throw new Error(
            `Sync cancelled: ${collected.failedPageCount} page(s) could not be read. Please retry.`
          );
        }

        if (collected.handles.length > utils.MAX_SYNC_HANDLES) {
          throw new Error(
            `Found ${collected.handles.length} handles (limit is ${utils.MAX_SYNC_HANDLES}).`
          );
        }

        if (collected.handles.length === 0) {
          // Only an empty result needs the server list, to avoid wiping it by mistake.
          const full = await browserApi.runtime.sendMessage({ type: "GET_STATE", force: true });
          if (
            !full ||
            full.sessionExpired ||
            full.friendsWarning ||
            !Array.isArray(full.friends)
          ) {
            throw new Error(
              full && full.sessionExpired
                ? "Sync cancelled: your session expired. Verify again before syncing an empty list."
                : "Sync cancelled: could not confirm your existing friend list right now. Refusing to overwrite with an empty list."
            );
          }

          const existingCount = full.friends.length;
          if (existingCount > 0 && !pendingEmptySyncConfirm) {
            pendingEmptySyncConfirm = true;
            bannerStatusEl.className = "cfg-sync-status cfg-sync-status-warning";
            bannerStatusEl.textContent = `No friends found here, but you have ${existingCount} synced. Click again to clear.`;
            bannerSyncBtn.textContent = "Confirm Clear (0)";
            return;
          }
        }
        pendingEmptySyncConfirm = false;

        bannerStatusEl.textContent = freshCloud
          ? `Uploading ${collected.handles.length} handle(s)...`
          : `Saving ${collected.handles.length} handle(s) on this device...`;

        const result = await browserApi.runtime.sendMessage({
          type: "SYNC_FRIENDS",
          handles: collected.handles,
          cfHeaderHandle: collected.headerHandle,
        });

        if (!result || !result.ok) {
          throw new Error((result && result.error) || "Sync failed.");
        }

        const summary = result.mode === "cloud"
          ? `Synced ${result.count} friend(s) (+${result.addedCount}, -${result.removedCount}).`
          : `Saved on this device: ${result.count} friend(s) (+${result.addedCount}, -${result.removedCount}).`;
        bannerStatusEl.className = "cfg-sync-status cfg-sync-status-success";
        bannerStatusEl.textContent = summary;
        showToast(summary, "success");

        if (collected.handles.length > 0) {
          ensureRanksLoaded(collected.handles).catch(() => {});
        }
      } catch (err) {
        pendingEmptySyncConfirm = false;
        bannerStatusEl.className = "cfg-sync-status cfg-sync-status-error";
        bannerStatusEl.textContent = err.message || "Could not sync friends.";
        showToast(bannerStatusEl.textContent, "error");
      } finally {
        bannerSyncing = false;
        bannerSyncBtn.disabled = false;
        if (!pendingEmptySyncConfirm && !modeChangedNeedsReclick) {
          bannerSyncBtn.textContent = "Sync Friends Now";
        }
      }
    });

    const banner = utils.createEl(
      "section",
      {
        id: SYNC_BANNER_ID,
        className: "cfg-sync-banner",
        attrs: {
          "aria-label": "Friend'sClub sync",
          "data-cfg-theme": currentEffectiveTheme,
        },
      },
      [
        utils.createEl("div", { className: "cfg-sync-copy" }, [
          utils.createEl("h3", { className: "cfg-sync-title", text: "Friend'sClub" }),
          bannerConsentMainEl,
          bannerConsentSubEl,
          bannerStatusEl,
        ]),
        utils.createEl("div", { className: "cfg-sync-actions" }, [bannerSyncBtn]),
      ]
    );

    if (anchor.id === "pageContent") {
      anchor.prepend(banner);
    } else if (anchor.parentElement) {
      anchor.parentElement.insertBefore(banner, anchor);
    }

    // Refresh banner copy and warm rank cache in the background without blocking render.
    refreshFriendsBanner({ loadRanks: true }).catch(() => {});
  }

  function runForCurrentPage() {
    if (utils.isFriendsPageUrl(window.location.href)) {
      initFriendsPage();
    } else if (utils.extractHandleFromUrl(window.location.href)) {
      initProfilePage();
    }
  }

  if (!initialized) {
    initialized = true;
    initTheme().then(() => {
      runForCurrentPage();
    });

    window.addEventListener("pageshow", (event) => {
      if (event.persisted) {
        detectAndApplyTheme();
        runForCurrentPage();
      }
    });

    browserApi.storage.onChanged((changes) => {
      if (changes.cfg_theme_mode) {
        themeMode = utils.normalizeThemeMode(changes.cfg_theme_mode.newValue);
        detectAndApplyTheme();
      }
      if (changes.cfg_rank_cache && changes.cfg_rank_cache.newValue) {
        rankCache = changes.cfg_rank_cache.newValue;
        refreshVisibleIncomingRanks();
      }
      if (
        changes.cfg_session ||
        changes.cfg_local_friends ||
        changes.cfg_friends_cache ||
        changes.cfg_sync_meta
      ) {
        if (utils.isFriendsPageUrl(window.location.href)) {
          refreshFriendsBanner();
        } else if (utils.extractHandleFromUrl(window.location.href)) {
          initProfilePage();
        }
      }
    });
  }
})();

