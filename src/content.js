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

  // Dynamic context checked inside native star click handlers (never stale closure!).
  let activeStarContext = null;

  function showToast(message, variant = "info") {
    let container = document.getElementById(TOAST_ROOT_ID);
    if (!container) {
      container = utils.createEl("div", {
        id: TOAST_ROOT_ID,
        className: "cfg-toast-container",
        attrs: { role: "status", "aria-live": "polite" },
      });
      document.body.appendChild(container);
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
    if (root) return root;

    root = utils.createEl("section", {
      id: PANEL_ROOT_ID,
      className: "cfg-panel",
      attrs: { "aria-label": "People who added you" },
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
    btn.textContent = panelOpen ? "Hide" : "See who";
  }

  function renderPanelHeader(titleText, options = {}) {
    const titleChildren = [
      utils.createEl("h3", { className: "cfg-panel-title", text: titleText }),
    ];

    if (typeof options.count === "number") {
      titleChildren.push(
        utils.createEl("span", {
          className: "cfg-count-badge",
          text: String(options.count),
          attrs: { title: `${options.count} user(s) added you` },
        })
      );
    }

    if (options.privatePill !== false) {
      titleChildren.push(
        utils.createEl("span", { className: "cfg-private-pill", text: "Only visible to you" })
      );
    }

    const actionChildren = [];
    if (options.metaText) {
      actionChildren.push(
        utils.createEl("span", { className: "cfg-meta-time", text: options.metaText })
      );
    }
    if (typeof options.onRefresh === "function") {
      actionChildren.push(
        utils.createEl("button", {
          className: "cfg-btn cfg-btn-ghost",
          attrs: { type: "button", "aria-label": "Refresh incoming friends list" },
          text: "Refresh",
          on: { click: options.onRefresh },
        })
      );
    }

    return utils.createEl("div", { className: "cfg-panel-header" }, [
      utils.createEl("div", { className: "cfg-panel-title-wrap" }, titleChildren),
      actionChildren.length > 0
        ? utils.createEl("div", { className: "cfg-panel-actions" }, actionChildren)
        : null,
    ]);
  }

  function renderIncomingLoading(root) {
    root.replaceChildren(
      renderPanelHeader("People who added you"),
      utils.createEl("div", { className: "cfg-panel-body" }, [
        utils.createEl("div", { className: "cfg-loading-row" }, [
          utils.createEl("span", { className: "cfg-spinner" }),
          utils.createEl("span", { text: "Loading incoming friends..." }),
        ]),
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
      guideText = "Configure Supabase in src/lib/config.js, then open the extension popup to verify your Codeforces account.";
    } else if (verifiedHandle && currentProfileHandle && verifiedHandle !== currentProfileHandle) {
      guideText = `You are currently verified as ${verifiedHandle}. Log out in the Friend'sClub popup and verify ${currentProfileHandle} to view who added this profile.`;
    } else {
      guideText = "Click the Friend'sClub icon in your browser toolbar and verify your handle to view who added you.";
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
          showToast("Open the Friend'sClub popup in your toolbar to verify.", "info");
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

  function renderIncomingResult(root, data, onRefresh) {
    const handles = Array.isArray(data.incoming) ? data.incoming : [];
    const relTime = data.fetchedAt ? utils.formatRelativeTime(data.fetchedAt) : "";
    const metaText = relTime ? `${data.fromCache ? "Cached" : "Updated"} ${relTime}` : "";

    const body = utils.createEl("div", { className: "cfg-panel-body" });

    if (currentFriendOfCount !== null) {
      body.appendChild(
        utils.createEl("p", { className: "cfg-summary-line" }, [
          utils.createEl("span", { className: "cfg-summary-highlight", text: String(handles.length) }),
          " of ",
          utils.createEl("span", { className: "cfg-summary-highlight", text: String(currentFriendOfCount) }),
          " identified through this extension",
        ])
      );
    }

    if (data.warning) {
      body.appendChild(
        utils.createEl("div", {
          className: "cfg-warning-banner",
          text: `Showing cached results (${data.warning})`,
        })
      );
    }

    if (handles.length === 0) {
      body.appendChild(
        utils.createEl("div", { className: "cfg-state-box" }, [
          utils.createEl("div", { text: "Nobody has added you through this extension yet." }),
          utils.createEl("div", {
            className: "cfg-meta-time",
            text: "When verified users sync their Codeforces friends list and include your handle, they will appear privately here.",
          }),
        ])
      );
    } else {
      const list = utils.createEl("ol", { className: "cfg-incoming-list" });
      handles.forEach((handle, index) => {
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
            handle,
          ]
        );
        list.appendChild(utils.createEl("li", { className: "cfg-incoming-item" }, [link]));
      });
      body.appendChild(list);
    }

    root.replaceChildren(
      renderPanelHeader("People who added you", {
        count: handles.length,
        metaText,
        onRefresh,
      }),
      body
    );
  }

  async function loadIncomingPanel(friendOfItem, force = false) {
    const reqId = ++incomingRequestSeq;
    const root = ensureIncomingPanelRoot(friendOfItem);
    if (!root) return;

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
          (result && result.error) || "Failed to load incoming friends.",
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
        err.message || "Network error loading incoming friends.",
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
   * icon ONLY when the user is verified, has explicitly consented via a Cloud
   * Mode /friends sync, AND is logged into the matching Codeforces account.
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
          .sendMessage({ type: messageType, handle: targetHandle })
          .then((res) => {
            if (res && res.ok) {
              showToast(
                messageType === "ADD_FRIEND"
                  ? `Synced ${targetHandle} to Friend'sClub.`
                  : `Removed ${targetHandle} from Friend'sClub.`,
                "success"
              );
            }
          })
          .catch(() => {
            // Silent fail: user can always re-sync from /friends.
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
        incompletePagination: true,
      };
    }

    const otherPages = pagination.urls;
    const failedPages = [];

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
        const pageHandles = utils.extractFriendHandlesFromDocument(parsed, { excludeHandle: headerHandle });
        for (const h of pageHandles) collected.add(h);
      } catch {
        failedPages.push(otherPages[i]);
      }
    }

    return {
      handles: [...collected].sort(),
      headerHandle,
      totalPagesRead: otherPages.length + 1 - failedPages.length,
      failedPageCount: failedPages.length,
      incompletePagination: false,
    };
  }

  async function initFriendsPage() {
    if (document.getElementById(SYNC_BANNER_ID)) return;

    const anchor =
      document.querySelector("#pageContent .datatable") ||
      document.querySelector(".datatable") ||
      document.getElementById("pageContent");
    if (!anchor) return;

    let state = null;
    try {
      state = await browserApi.runtime.sendMessage({ type: "GET_STATE" });
    } catch {
      state = null;
    }

    const isCloud = Boolean(state && state.mode === "cloud");
    const modeLabel = isCloud
      ? `Cloud Mode (${state.session ? state.session.handle : "verified"})`
      : "Local Mode";

    const consentCopy = isCloud ? utils.SYNC_CONSENT_TEXT : utils.LOCAL_SYNC_NOTICE_TEXT;

    const statusLine = utils.createEl("p", {
      className: "cfg-sync-status cfg-sync-status-info",
      text: "",
    });

    if (state && state.syncMeta && state.syncMeta.lastSyncedAt) {
      const rel = utils.formatRelativeTime(Date.parse(state.syncMeta.lastSyncedAt));
      statusLine.textContent = `Last synced ${state.syncMeta.lastSyncedCount} friend(s) ${rel}.`;
    }

    const syncBtn = utils.createEl("button", {
      className: "cfg-btn cfg-btn-primary",
      attrs: { type: "button" },
      text: "Sync Friends Now",
    });

    let syncing = false;
    syncBtn.addEventListener("click", async () => {
      if (syncing) return;
      syncing = true;
      syncBtn.disabled = true;
      syncBtn.textContent = "Syncing...";
      statusLine.className = "cfg-sync-status cfg-sync-status-info";
      statusLine.textContent = "Reading friends from this page...";

      try {
        // Re-read fresh state right before syncing to avoid stale account mismatch.
        const freshState = await browserApi.runtime.sendMessage({ type: "GET_STATE" });
        const freshCloud = Boolean(freshState && freshState.mode === "cloud" && freshState.session);
        const headerHandle = utils.extractLoggedInHandle(document);

        if (freshCloud && (!headerHandle || headerHandle !== freshState.session.handle)) {
          throw new Error(
            headerHandle
              ? `Account mismatch: logged into Codeforces as "${headerHandle}", but verified in Friend'sClub as "${freshState.session.handle}".`
              : `Please log in to Codeforces as "${freshState.session.handle}" before syncing.`
          );
        }

        const collected = await collectAllFriendHandles((msg) => {
          statusLine.textContent = msg;
        });

        if (collected.incompletePagination) {
          throw new Error(
            "Sync cancelled: this friends list has too many pages (or truncated pagination '...'). Existing synced friends were left unchanged."
          );
        }

        if (collected.failedPageCount > 0) {
          throw new Error(
            `Sync cancelled: ${collected.failedPageCount} paginated page(s) could not be fetched. Your existing synced list was left unchanged — please retry.`
          );
        }

        if (collected.handles.length > utils.MAX_SYNC_HANDLES) {
          throw new Error(
            `Found ${collected.handles.length} handles, which exceeds the ${utils.MAX_SYNC_HANDLES}-handle sync limit.`
          );
        }

        const existingCount = freshState && Array.isArray(freshState.friends) ? freshState.friends.length : 0;
        if (collected.handles.length === 0 && existingCount > 0 && !pendingEmptySyncConfirm) {
          pendingEmptySyncConfirm = true;
          statusLine.className = "cfg-sync-status cfg-sync-status-warning";
          statusLine.textContent = `No friends were found on this page, but you currently have ${existingCount} synced friend(s). Click again to confirm clearing your list.`;
          syncBtn.textContent = "Confirm Clear (0)";
          return;
        }
        pendingEmptySyncConfirm = false;

        statusLine.textContent = freshCloud
          ? `Uploading ${collected.handles.length} friend handle(s)...`
          : `Saving ${collected.handles.length} friend handle(s) locally...`;

        const result = await browserApi.runtime.sendMessage({
          type: "SYNC_FRIENDS",
          handles: collected.handles,
          cfHeaderHandle: collected.headerHandle,
        });

        if (!result || !result.ok) {
          throw new Error((result && result.error) || "Sync failed.");
        }

        const summary = `Synced ${result.count} friend(s) (+${result.addedCount}, -${result.removedCount})`;
        statusLine.className = "cfg-sync-status cfg-sync-status-success";
        statusLine.textContent = `${summary} (${result.mode === "cloud" ? "cloud" : "local"}).`;
        showToast(`Synced ${result.count} Codeforces friend(s)!`, "success");
      } catch (err) {
        pendingEmptySyncConfirm = false;
        statusLine.className = "cfg-sync-status cfg-sync-status-error";
        statusLine.textContent = err.message || "Could not sync friends.";
        showToast(statusLine.textContent, "error");
      } finally {
        syncing = false;
        syncBtn.disabled = false;
        if (!pendingEmptySyncConfirm) {
          syncBtn.textContent = "Sync Friends Now";
        }
      }
    });

    const banner = utils.createEl(
      "section",
      {
        id: SYNC_BANNER_ID,
        className: "cfg-sync-banner",
        attrs: { "aria-label": "Friend'sClub sync" },
      },
      [
        utils.createEl("div", { className: "cfg-sync-copy" }, [
          utils.createEl("div", { className: "cfg-sync-title-row" }, [
            utils.createEl("h3", { className: "cfg-sync-title", text: "Friend'sClub" }),
            utils.createEl("span", { className: "cfg-mode-tag", text: modeLabel }),
          ]),
          utils.createEl("p", {
            className: "cfg-sync-consent",
            text: consentCopy,
          }),
          statusLine,
        ]),
        utils.createEl("div", { className: "cfg-sync-actions" }, [syncBtn]),
      ]
    );

    if (anchor.id === "pageContent") {
      anchor.prepend(banner);
    } else if (anchor.parentElement) {
      anchor.parentElement.insertBefore(banner, anchor);
    }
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
    runForCurrentPage();

    window.addEventListener("pageshow", (event) => {
      if (event.persisted) {
        runForCurrentPage();
      }
    });

    browserApi.storage.onChanged((changes) => {
      if (
        changes.cfg_session ||
        changes.cfg_local_friends ||
        changes.cfg_friends_cache ||
        changes.cfg_sync_meta
      ) {
        if (utils.extractHandleFromUrl(window.location.href)) {
          initProfilePage();
        }
      }
    });
  }
})();
