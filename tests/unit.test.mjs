import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createMemoryStorage() {
  const data = new Map();
  const listeners = [];
  return {
    _data: data,
    get(keys, cb) {
      const out = {};
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        if (data.has(k)) out[k] = structuredClone(data.get(k));
      }
      if (cb) {
        cb(out);
        return;
      }
      return Promise.resolve(out);
    },
    set(items, cb) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: data.get(k), newValue: structuredClone(v) };
        data.set(k, structuredClone(v));
      }
      for (const fn of listeners) fn(changes, "local");
      if (cb) {
        cb();
        return;
      }
      return Promise.resolve();
    },
    remove(keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      for (const k of list) {
        if (data.has(k)) {
          changes[k] = { oldValue: data.get(k), newValue: undefined };
          data.delete(k);
        }
      }
      for (const fn of listeners) fn(changes, "local");
      if (cb) {
        cb();
        return;
      }
      return Promise.resolve();
    },
    onChanged: {
      addListener(fn) {
        listeners.push(fn);
      },
    },
  };
}

/**
 * Always overrides SUPABASE_URL and SUPABASE_ANON_KEY (even when src/lib/config.js
 * contains real production values) so Local Mode tests genuinely run offline!
 */
function loadExtensionContext({ browserMode = "firefox", supabaseUrl = "", anonKey = "", mockFetch = null } = {}) {
  const storageLocal = createMemoryStorage();
  let messageListener = null;

  const apiSurface = {
    storage: { local: storageLocal, onChanged: storageLocal.onChanged },
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        if (!messageListener) {
          if (cb) return cb(undefined);
          return Promise.reject(new Error("No listener"));
        }
        return new Promise((resolve) => {
          const keepOpen = messageListener(msg, {}, (resp) => {
            if (cb) cb(resp);
            resolve(resp);
          });
          if (!keepOpen) {
            if (cb) cb(undefined);
            resolve(undefined);
          }
        });
      },
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
      getURL(p) {
        return `moz-extension://test/${p}`;
      },
      getManifest() {
        return { version: "1.1.0" };
      },
    },
  };

  const sandbox = {
    console,
    URL,
    Date,
    Set,
    Map,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: mockFetch || (() => Promise.reject(new Error("Unexpected fetch call"))),
  };
  sandbox.globalThis = sandbox;
  if (browserMode === "firefox") sandbox.browser = apiSurface;
  else sandbox.chrome = apiSurface;

  const context = vm.createContext(sandbox);
  const files = [
    "src/lib/browser-api.js",
    "src/lib/config.js",
    "src/lib/utils.js",
    "src/lib/storage.js",
    "src/lib/api.js",
    "src/background.js",
  ];

  for (const rel of files) {
    let code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    if (rel === "src/lib/config.js") {
      code = code
        .replace(/const SUPABASE_URL\s*=\s*"[^"]*";/, `const SUPABASE_URL = ${JSON.stringify(supabaseUrl)};`)
        .replace(/const SUPABASE_ANON_KEY\s*=\s*"[^"]*";/, `const SUPABASE_ANON_KEY = ${JSON.stringify(anonKey)};`);
    }
    vm.runInContext(code, context, { filename: rel });
  }

  return {
    ctx: context,
    send(msg) {
      return new Promise((resolve) => {
        messageListener(msg, {}, resolve);
      });
    },
    storage: storageLocal,
  };
}

test("utils: handle normalization, validation, URL extraction", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.normalizeHandle("  TourisT "), "tourist");
  assert.equal(u.isValidHandle("um_nik-1.2"), true);
  assert.equal(u.isValidHandle("ab"), false);
  assert.equal(u.isValidHandle("<script>"), false);
  assert.equal(u.extractHandleFromUrl("https://codeforces.com/profile/tourist"), "tourist");
  assert.equal(u.extractHandleFromUrl("https://codeforces.com/profile/tourist/friends"), null);
  assert.equal(u.extractHandleFromUrl("https://evil.example/profile/tourist"), null);
  assert.equal(u.getProfileUrl("Tourist"), "https://codeforces.com/profile/tourist");
  assert.equal(u.getProfileUrl("<bad>"), "https://codeforces.com/");
});

for (const browserMode of ["firefox", "chrome"]) {
  test(`background (${browserMode}): genuine Local Mode works offline even with real config.js`, async () => {
    const { ctx, send } = loadExtensionContext({ browserMode });
    assert.equal(ctx.CFG_CONFIG.isCloudConfigured(), false);

    const initial = await send({ type: "GET_STATE" });
    assert.equal(initial.mode, "local");
    assert.equal(initial.cloudConfigured, false);
    assert.match(initial.consentText, /not uploaded/i);
    assert.equal(initial.consentSubText, "");

    // Local sync must NOT grant cloud upload consent
    const localSync = await send({
      type: "SYNC_FRIENDS",
      handles: ["Tourist", "tourist", "Benq"],
      cfHeaderHandle: "vishesh",
    });
    assert.equal(localSync.ok, true);
    assert.equal(localSync.mode, "local");
    assert.equal(localSync.syncMeta.cloudConsent, false);

    const profile = await send({ type: "GET_PROFILE_STATE", profileHandle: "tourist" });
    assert.equal(profile.hasSyncedConsent, false);
    assert.equal(profile.isFriend, true);
  });
}

test("api.js: rejects non-JSON 200 OK responses instead of returning empty data", async () => {
  const mockFetch = async () => new Response("<html>oops</html>", { status: 200 });
  const { ctx } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch,
  });

  await assert.rejects(
    () => ctx.CFG_API.getMyIncomingFriends("cfg_" + "a".repeat(64)),
    (err) => err.code === "INVALID_RESPONSE"
  );
});

test("background: HTTP 503 never erases a valid session (only 401 does)", async () => {
  const token = "cfg_" + "a".repeat(64);
  let status = 503;
  const mockFetch = async () => new Response(JSON.stringify({ error: "DB down" }), { status });

  const { send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch,
  });

  await storage.set({ cfg_session: { handle: "alice", token, verifiedAt: new Date().toISOString() } });

  const res503 = await send({ type: "GET_INCOMING_FRIENDS", force: true });
  assert.equal(res503.ok, false);
  assert.equal(storage._data.has("cfg_session"), true, "503 must keep session intact");

  status = 401;
  const res401 = await send({ type: "GET_INCOMING_FRIENDS", force: true });
  assert.equal(res401.code, "UNAUTHORIZED");
  assert.equal(storage._data.has("cfg_session"), false, "401 must clear session");
});

test("background: verify flow binds challengeSecret, never leaks it in GET_STATE", async () => {
  const secret = "chs_" + "s".repeat(64);
  const token = "cfg_" + "t".repeat(64);
  let sentFinishBody = null;

  const mockFetch = async (url, opts) => {
    const ep = url.split("/functions/v1/")[1];
    if (ep === "verify-start") {
      return new Response(
        JSON.stringify({
          handle: "alice",
          code: "CFG-ABCD-2345",
          challengeSecret: secret,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        { status: 200 }
      );
    }
    if (ep === "verify-finish") {
      sentFinishBody = JSON.parse(opts.body);
      return new Response(
        JSON.stringify({ handle: "alice", token, verifiedAt: new Date().toISOString() }),
        { status: 200 }
      );
    }
    if (ep === "my-friends") {
      return new Response(JSON.stringify({ friends: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  const { send } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch,
  });

  const started = await send({ type: "VERIFY_START", handle: "Alice" });
  assert.equal(started.ok, true);
  assert.equal("challengeSecret" in started.pending, false);
  assert.ok(
    started.pending.checkAfter > Date.now() + 100_000 &&
      started.pending.checkAfter <= Date.now() + 125_000,
    "checkAfter should be ~2 minutes after starting verification"
  );

  const state = await send({ type: "GET_STATE" });
  assert.equal("challengeSecret" in state.pendingVerification, false);
  assert.equal(state.pendingVerification.checkAfter, started.pending.checkAfter);

  const finished = await send({ type: "VERIFY_FINISH" });
  assert.equal(finished.ok, true);
  assert.equal(sentFinishBody.challengeSecret, secret);
});

test("background: late response from old session cannot restore cache or wipe newer session", async () => {
  let resolveOld;
  const oldPromise = new Promise((r) => { resolveOld = r; });

  const mockFetch = async () => oldPromise;

  const { send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch,
  });

  const oldToken = "cfg_" + "1".repeat(64);
  const newToken = "cfg_" + "2".repeat(64);
  await storage.set({ cfg_session: { handle: "alice", token: oldToken, verifiedAt: new Date().toISOString() } });

  const pendingReq = send({ type: "GET_INCOMING_FRIENDS", force: true });

  // Switch to bob before alice's request finishes
  await storage.set({ cfg_session: { handle: "bob", token: newToken, verifiedAt: new Date().toISOString() } });

  // Alice's old request resolves with 401 — MUST NOT wipe bob's session!
  resolveOld(new Response(JSON.stringify({ error: "revoked" }), { status: 401 }));
  await pendingReq;

  const current = (await storage.get(["cfg_session"])).cfg_session;
  assert.equal(current.handle, "bob");
  assert.equal(current.token, newToken);
});

test("background: cloud SYNC_FRIENDS blocks mismatched Codeforces account, logout surfaces offline failure, DELETE_ACCOUNT wipes data", async () => {
  let logoutShouldFail = true;
  let deleteCalled = false;
  const token = "cfg_" + "z".repeat(64);

  const mockFetch = async (url) => {
    const ep = url.split("/functions/v1/")[1];
    if (ep === "logout") {
      if (logoutShouldFail) throw new Error("offline");
      return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
    }
    if (ep === "account-delete") {
      deleteCalled = true;
      return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ friends: ["bob"] }), { status: 200 });
  };

  const { send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch,
  });

  await storage.set({ cfg_session: { handle: "alice", token, verifiedAt: new Date().toISOString() } });

  // Mismatched CF header handle MUST be rejected
  const mismatch = await send({ type: "SYNC_FRIENDS", handles: ["bob"], cfHeaderHandle: "mallory" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "HANDLE_MISMATCH");

  // Offline logout reports serverRevoked: false with warning
  const offlineLogout = await send({ type: "LOGOUT" });
  assert.equal(offlineLogout.ok, true);
  assert.equal(offlineLogout.serverRevoked, false);
  assert.ok(offlineLogout.warning);

  // Re-login & delete account
  await storage.set({
    cfg_session: { handle: "alice", token, verifiedAt: new Date().toISOString() },
    cfg_local_friends: ["bob"],
  });
  const del = await send({ type: "DELETE_ACCOUNT" });
  assert.equal(del.ok, true);
  assert.equal(deleteCalled, true);
  assert.equal(storage._data.has("cfg_session"), false);
  assert.equal(storage._data.has("cfg_local_friends"), false);
});

test("utils: inspectFriendsPagination detects ellipsis and page extraction", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  const mockDoc = {
    querySelectorAll(sel) {
      if (sel === ".pagination, .page-index") return [{ textContent: "1 2 ... 15" }];
      if (sel.includes("a[href]")) {
        return [
          { getAttribute: () => "/friends/page/2" },
          { getAttribute: () => "/friends/page/15" },
        ];
      }
      return [];
    },
  };
  const info = u.inspectFriendsPagination(mockDoc, "https://codeforces.com/friends");
  assert.equal(info.hasUnparsedEllipsis, true);
  assert.deepEqual([...info.urls], ["https://codeforces.com/friends/page/2", "https://codeforces.com/friends/page/15"]);
});

test("storage: invalid expiresAt expires immediately and account switch clears caches", async () => {
  const { ctx, storage } = loadExtensionContext();
  const s = ctx.CFG_STORAGE;

  await storage.set({
    cfg_pending_verification: { handle: "alice", code: "CFG-ABCD-2345", challengeSecret: "chs_" + "x".repeat(64), expiresAt: "bad" },
  });
  assert.equal(await s.getPendingVerification(), null);

  await s.setSession({ handle: "alice", token: "cfg_" + "a".repeat(64) });
  await s.setIncomingCache("alice", ["bob"]);
  await s.setSession({ handle: "bob", token: "cfg_" + "b".repeat(64) });
  assert.equal(storage._data.has("cfg_incoming_cache"), false);
});

test("utils: rank colors and legendary grandmaster first-letter node", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.getRankClass("newbie"), "cfg-rank-newbie");
  assert.equal(u.getRankClass("pupil"), "cfg-rank-pupil");
  assert.equal(u.getRankClass("specialist"), "cfg-rank-specialist");
  assert.equal(u.getRankClass("expert"), "cfg-rank-expert");
  assert.equal(u.getRankClass("candidate master"), "cfg-rank-candidate-master");
  assert.equal(u.getRankClass("master"), "cfg-rank-master");
  assert.equal(u.getRankClass("international master"), "cfg-rank-master");
  assert.equal(u.getRankClass("grandmaster"), "cfg-rank-grandmaster");
  assert.equal(u.getRankClass("international grandmaster"), "cfg-rank-grandmaster");
  assert.equal(u.getRankClass("legendary grandmaster"), "cfg-rank-legendary-grandmaster");
  assert.equal(u.getRankClass(null), "cfg-rank-unrated");
  assert.equal(u.getRankClass("unknown rank"), "cfg-rank-unrated");

  // Minimal DOM mock to test createRankHandleNode safely in Node
  const makeNode = (tag) => ({
    tag,
    className: "",
    textContent: "",
    children: [],
    setAttribute() {},
    addEventListener() {},
    appendChild(child) {
      this.children.push(child);
    },
  });
  ctx.document = {
    createElement: makeNode,
    createTextNode: (t) => ({ textContent: t }),
  };

  const lgm = u.createRankHandleNode("tourist", "legendary grandmaster");
  assert.equal(lgm.className, "cfg-rank-legendary-grandmaster");
  assert.equal(lgm.children.length, 2);
  assert.equal(lgm.children[0].className, "cfg-lgm-first");
  assert.equal(lgm.children[0].textContent, "t");
  assert.equal(lgm.children[1].textContent, "ourist");

  const normal = u.createRankHandleNode("newuser", "pupil");
  assert.equal(normal.className, "cfg-rank-pupil");
  assert.equal(normal.textContent, "newuser");
});

test("utils: fetchRanksBatched isolates missing handles, spaces requests by >=2s, and stops on errors", async () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(
    u.extractMissingHandleFromComment("handles: User with handle Old_Name not found"),
    "old_name"
  );
  assert.equal(u.buildRankBatchUrl(["Tourist", "Benq"]), "https://codeforces.com/api/user.info?handles=tourist;benq");

  let now = 10000;
  const sleeps = [];
  const urls = [];
  const fetchMissingOk = async (url) => {
    urls.push(url);
    if (url.includes("ghost")) {
      return new Response(
        JSON.stringify({ status: "FAILED", comment: "handles: User with handle ghost not found" }),
        { status: 400 }
      );
    }
    return new Response(
      JSON.stringify({
        status: "OK",
        result: [{ handle: "tourist", rank: "legendary grandmaster" }],
      }),
      { status: 200 }
    );
  };

  const res = await u.fetchRanksBatched(["tourist", "ghost", "unrated_guy"], {
    fetchFn: fetchMissingOk,
    nowFn: () => now,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    delayMs: 2000,
    batchSize: 50,
  });

  assert.equal(res.failed, false);
  assert.equal(urls.length, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(res.ranks.tourist, "legendary grandmaster");
  assert.equal(res.ranks.ghost, null);
  assert.equal(res.ranks.unrated_guy, null);

  // Network/429 failure stops cleanly without throwing or endless retry
  let failCalls = 0;
  const resFail = await u.fetchRanksBatched(["a_user", "b_user", "c_user"], {
    fetchFn: async () => {
      failCalls += 1;
      return new Response("Too Many Requests", { status: 429 });
    },
    nowFn: () => 50000,
    sleepFn: async () => {},
    batchSize: 1,
    delayMs: 2000,
  });

  assert.equal(resFail.failed, true);
  assert.equal(failCalls, 1, "Must stop immediately on rate limit instead of retrying every batch");
});

test("utils: theme detection and effective theme selection", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.isColorDark(u.parseRgbColor("rgb(255, 255, 255)")), false);
  assert.equal(u.isColorDark(u.parseRgbColor("rgb(24, 26, 27)")), true);
  assert.equal(u.isColorDark(u.parseRgbColor("#1e2025")), true);
  assert.equal(u.isColorDark(u.parseRgbColor("rgb(20 22 25 / 100%)")), true);

  // Transparent #body falls through to dark body (e.g. Dark Reader)
  const darkDoc = {
    getElementById(id) {
      return id === "body" ? { id } : null;
    },
    body: { id: "real-body" },
    documentElement: { id: "html" },
  };
  const darkWin = {
    getComputedStyle(el) {
      if (el.id === "body") return { backgroundColor: "rgba(0, 0, 0, 0)" };
      if (el.id === "real-body") return { backgroundColor: "rgb(24, 26, 27)" };
      return { backgroundColor: "rgb(255, 255, 255)" };
    },
  };
  assert.equal(u.detectPageTheme(darkDoc, darkWin), "dark");

  const lightWin = {
    getComputedStyle() {
      return { backgroundColor: "rgb(255, 255, 255)" };
    },
  };
  assert.equal(u.detectPageTheme(darkDoc, lightWin), "light");

  assert.equal(u.resolveEffectiveTheme("light", "dark", true), "light");
  assert.equal(u.resolveEffectiveTheme("dark", "light", false), "dark");
  assert.equal(u.resolveEffectiveTheme("auto", "dark", false), "dark");
  assert.equal(u.resolveEffectiveTheme("auto", "light", true), "light");
  assert.equal(u.resolveEffectiveTheme("auto", null, true), "dark");
  assert.equal(u.resolveEffectiveTheme("auto", null, false), "light");
  assert.equal(u.normalizeThemeMode("invalid"), "auto");
});

test("storage: theme preference and 24h rank cache pruning", async () => {
  const { ctx, storage } = loadExtensionContext();
  const s = ctx.CFG_STORAGE;

  assert.equal(await s.getThemeMode(), "auto");
  await s.setThemeMode("dark");
  assert.equal(await s.getThemeMode(), "dark");
  await s.setDetectedPageTheme("light");
  assert.equal(await s.getDetectedPageTheme(), "light");

  const oldTs = Date.now() - 25 * 60 * 60 * 1000;
  await storage.set({
    cfg_rank_cache: {
      stale_user: { rank: "pupil", fetchedAt: oldTs },
      fresh_user: { rank: "expert", fetchedAt: Date.now() },
    },
  });
  await s.mergeRankCache({ Tourist: "Legendary Grandmaster" });
  const cache = await s.getRankCache();
  assert.equal("stale_user" in cache, false);
  assert.equal(cache.fresh_user.rank, "expert");
  assert.equal(cache.tourist.rank, "legendary grandmaster");

  // Logging out preserves theme preference and rank cache
  await s.setSession({ handle: "alice", token: "cfg_" + "a".repeat(64) });
  await s.clearSession();
  assert.equal(await s.getThemeMode(), "dark");
  assert.equal((await s.getRankCache()).tourist.rank, "legendary grandmaster");
});

test("UI copy, club rules, STORE_URL gating, and cloud consent text", async () => {
  const token = "cfg_" + "c".repeat(64);
  const { ctx, send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch: async () => new Response(JSON.stringify({ friends: ["bob"] }), { status: 200 }),
  });

  await storage.set({ cfg_session: { handle: "alice", token, verifiedAt: new Date().toISOString() } });
  const state = await send({ type: "GET_STATE" });
  assert.equal(
    state.consentMainText,
    "Sync your friends. It's a club rule. Verified members you add can see that you added them."
  );
  assert.equal(state.consentSubText, "Your Codeforces friends list is uploaded.");
  assert.equal(ctx.CFG_UTILS.STORE_URL, "https://addons.mozilla.org/firefox/addon/friend-sclub/");

  const popupHtml = fs.readFileSync(path.join(ROOT, "src/popup/popup.html"), "utf8");
  const popupJs = fs.readFileSync(path.join(ROOT, "src/popup/popup.js"), "utf8");
  const contentJs = fs.readFileSync(path.join(ROOT, "src/content.js"), "utf8");
  const privacy = fs.readFileSync(path.join(ROOT, "PRIVACY_POLICY.md"), "utf8");

  assert.equal(popupHtml.includes("Private incoming friends"), false);
  assert.equal(popupHtml.includes("Owner-only privacy enforced server-side"), false);
  assert.equal(popupHtml.includes("versionLabel"), false);
  assert.equal(popupHtml.includes("Local Mode"), false);
  assert.equal(popupHtml.includes("Supabase"), false);
  assert.ok(popupHtml.includes("1st rule of Friend'sClub: do not talk about Friend'sClub."));
  assert.ok(popupHtml.includes("2nd rule: DO NOT talk about Friend'sClub."));
  assert.ok(popupHtml.includes("Thanks for joining the club ❤️"));
  assert.ok(popupHtml.includes("data-theme-mode=\"auto\""));
  assert.ok(popupHtml.includes("data-theme-mode=\"light\""));
  assert.ok(popupHtml.includes("data-theme-mode=\"dark\""));
  assert.ok(popupJs.includes("Thanks for joining the club ❤️"));

  assert.equal(contentJs.includes("Only visible to you"), false);
  assert.equal(contentJs.includes("Supabase"), false);
  assert.equal(contentJs.includes("src/lib/config.js"), false);
  assert.ok(contentJs.includes("Recruit some members for the club by sharing Friend'sClub with your gang."));
  assert.ok(contentJs.includes("Copy invite link"));
  assert.ok(contentJs.includes("Go on, and recruit some members for club"));
  assert.ok(contentJs.includes("if (storeUrl)"));

  assert.ok(privacy.includes("codeforces.com/api/user.info"));
  assert.ok(privacy.includes("Sync your friends. It's a club rule. Verified members you add can see that you added them."));
  assert.ok(popupHtml.includes("Never paste a code someone else sends you."));
  assert.ok(popupHtml.includes("You can change your First Name or Organization back after verifying. 🙏"));
  assert.ok(popupHtml.includes("id=\"verifyWaitNote\""));
  assert.ok(popupJs.includes("Please change your First Name or Organization back to your original value after verifying. 🙏"));
  assert.ok(popupJs.includes("Codeforces is as slow as your relationship, so sit back, relax, and drink some water for the next 2 minutes."));
});

test("api.js: keeps timeout active while reading body and hides Supabase/config.js message", async () => {
  // Unconfigured message
  const unconfigured = loadExtensionContext();
  await assert.rejects(
    () => unconfigured.ctx.CFG_API.getMyFriends("cfg_" + "a".repeat(64)),
    (err) => err.code === "NOT_CONFIGURED" && err.message === "This feature is unavailable right now."
  );

  // Body read stalls past REQUEST_TIMEOUT_MS -> must abort and throw TIMEOUT
  const slowBodyFetch = async (_url, opts) => ({
    ok: true,
    status: 200,
    json() {
      return new Promise((_resolve, reject) => {
        if (opts.signal.aborted) {
          const e = new Error("aborted");
          e.name = "AbortError";
          return reject(e);
        }
        opts.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    },
  });
  const { ctx } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch: slowBodyFetch,
  });
  ctx.CFG_CONFIG.REQUEST_TIMEOUT_MS = 25;

  await assert.rejects(
    () => ctx.CFG_API.getMyFriends("cfg_" + "a".repeat(64)),
    (err) => err.code === "TIMEOUT"
  );
});

test("background & storage: star actions enforce header match + cloudConsent, popup works, remove never caches []", async () => {
  const token = "cfg_" + "s".repeat(64);
  const { ctx, send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch: async (url) => {
      const ep = url.split("/functions/v1/")[1];
      if (ep === "friend-remove") {
        return new Response(
          JSON.stringify({ ok: true, removed: true, friends: null, listRefreshFailed: true }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true, added: true, friends: ["bob"] }), { status: 200 });
    },
  });

  // Confirm storage.js persists and returns cloudConsent explicitly
  await ctx.CFG_STORAGE.setSyncMeta({ cloudConsent: false, owner: "alice", lastSyncedCount: 1 });
  assert.equal((await ctx.CFG_STORAGE.getSyncMeta()).cloudConsent, false);

  await storage.set({ cfg_session: { handle: "alice", token, verifiedAt: new Date().toISOString() } });

  // Star action with missing or mismatched header handle rejected
  const noHeader = await send({ type: "ADD_FRIEND", handle: "bob", source: "star" });
  assert.equal(noHeader.code, "HANDLE_MISMATCH");
  const wrongHeader = await send({ type: "ADD_FRIEND", handle: "bob", source: "star", cfHeaderHandle: "mallory" });
  assert.equal(wrongHeader.code, "HANDLE_MISMATCH");

  // Star action with matching header handle but cloudConsent=false rejected
  const noConsent = await send({ type: "ADD_FRIEND", handle: "bob", source: "star", cfHeaderHandle: "alice" });
  assert.equal(noConsent.code, "CONSENT_REQUIRED");

  // Star action with matching header handle AND cloudConsent=true succeeds
  await ctx.CFG_STORAGE.setSyncMeta({ cloudConsent: true, owner: "alice", lastSyncedCount: 1 });
  assert.equal((await ctx.CFG_STORAGE.getSyncMeta()).cloudConsent, true);
  const okStar = await send({ type: "ADD_FRIEND", handle: "bob", source: "star", cfHeaderHandle: "alice" });
  assert.equal(okStar.ok, true);

  // Popup REMOVE_FRIEND (no source:"star") works even without cache; listRefreshFailed must NOT cache []
  await storage.remove(["cfg_friends_cache"]);
  const rem = await send({ type: "REMOVE_FRIEND", handle: "bob" });
  assert.equal(rem.ok, true);
  assert.equal(rem.friends, null);
  assert.equal(storage._data.has("cfg_friends_cache"), false, "Must not cache [] when there is no cache and server sends no list");
});

/**
 * Lightweight DOM harness that loads and executes the REAL src/content.js file
 * for testing /friends pagination checks, stale banner handling, empty-state
 * refusal, star click error toasts, and queued rank lookups.
 */
function loadRealContentScript({ url, makeDoc, mockFetch, sendMessageImpl, initialStorage = {} }) {
  const storageLocal = createMemoryStorage();
  for (const [k, v] of Object.entries(initialStorage)) {
    storageLocal._data.set(k, structuredClone(v));
  }

  const elementsById = new Map();
  const toasts = [];
  const sentMessages = [];

  function makeEl(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      style: {},
      dataset: {},
      disabled: false,
      children: [],
      parentElement: null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") {
          el.id = String(v);
          elementsById.set(el.id, el);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.id) elementsById.set(child.id, child);
        child.parentElement = el;
        el.children.push(child);
        if (el.id === "cfg-toast-root" && child.className && child.className.includes("cfg-toast")) {
          toasts.push({ text: child.textContent, className: child.className });
        }
        return child;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) if (n) el.appendChild(n);
      },
      prepend(child) {
        if (child.id) elementsById.set(child.id, child);
        child.parentElement = el;
        el.children.unshift(child);
      },
      insertBefore(child) {
        return el.appendChild(child);
      },
      insertAdjacentElement(_pos, child) {
        return el.appendChild(child);
      },
      remove() {
        if (el.id) elementsById.delete(el.id);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, event = { isTrusted: true }) {
        const list = listeners.get(type) || [];
        for (const fn of list) await fn(event);
      },
      closest() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      classList: {
        add(c) { if (!el.className.includes(c)) el.className = `${el.className} ${c}`.trim(); },
        remove(c) { el.className = el.className.replace(c, "").trim(); },
      },
    };
    return el;
  }

  const pageContent = makeEl("div");
  pageContent.id = "pageContent";
  elementsById.set("pageContent", pageContent);
  const body = makeEl("body");

  const doc = makeDoc({ makeEl, elementsById, pageContent, body });
  doc.createElement = (tag) => makeEl(tag);
  doc.createTextNode = (t) => ({ textContent: String(t) });
  doc.body = doc.body || body;
  doc.documentElement = doc.documentElement || makeEl("html");
  doc.head = doc.head || makeEl("head");
  const origGetById = doc.getElementById ? doc.getElementById.bind(doc) : null;
  doc.getElementById = (id) => elementsById.get(id) || (origGetById ? origGetById(id) : null);

  const apiSurface = {
    storage: { local: storageLocal, onChanged: storageLocal.onChanged },
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        sentMessages.push(msg);
        const p = Promise.resolve(sendMessageImpl(msg));
        if (cb) {
          p.then((res) => cb(res));
          return;
        }
        return p;
      },
      onMessage: { addListener() {} },
      getURL: (p) => p,
      getManifest: () => ({ version: "1.1.0" }),
    },
  };

  const sandbox = {
    console,
    URL,
    Date,
    Set,
    Map,
    Promise,
    AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 5)),
    clearTimeout,
    document: doc,
    window: {
      location: { href: url },
      getComputedStyle: () => ({ backgroundColor: "rgb(255, 255, 255)" }),
      addEventListener() {},
    },
    DOMParser: class {
      parseFromString(html) {
        return sandbox.__parseHtml(html);
      }
    },
    __parseHtml: () => ({ querySelector: () => null, querySelectorAll: () => [] }),
    MutationObserver: undefined,
    fetch: mockFetch || (() => Promise.reject(new Error("Unexpected fetch"))),
    browser: apiSurface,
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  for (const rel of ["src/lib/browser-api.js", "src/lib/utils.js", "src/lib/storage.js", "src/content.js"]) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    vm.runInContext(code, context, { filename: rel });
  }

  return { ctx: context, doc, elementsById, toasts, sentMessages, storage: storageLocal };
}

function makeFakeCfDoc(htmlHeaderHandle, { hasTable = true, isLogin = false, friendHandles = [], paginationUrls = [] } = {}) {
  const headerLinks = htmlHeaderHandle
    ? [{ getAttribute: () => `/profile/${htmlHeaderHandle}` }]
    : [];
  const logoutLink = htmlHeaderHandle
    ? { parentElement: { querySelectorAll: (s) => (s.includes("/profile/") ? headerLinks : []) } }
    : null;
  const tableEl = hasTable && !isLogin ? { tagName: "TABLE" } : null;
  const friendLinks = friendHandles.map((h) => ({ getAttribute: () => `/profile/${h}` }));
  const pageLinks = paginationUrls.map((h) => ({ getAttribute: () => h }));
  const headerObj = {
    querySelector(s) {
      if (s.includes("logout")) return logoutLink;
      return null;
    },
  };
  return {
    querySelector(s) {
      if (s === "#header") return headerObj;
      if (s.includes("input[type=\"password\"]") || s.includes("#enterForm")) {
        return isLogin ? { tagName: "INPUT" } : null;
      }
      if (s === ".datatable table") return tableEl;
      if (s === "#pageContent .datatable" || s === ".datatable") return hasTable && !isLogin ? { parentElement: null } : null;
      return null;
    },
    querySelectorAll(s) {
      if (s.includes(".datatable table tbody a")) return friendLinks;
      if (s === ".pagination, .page-index") return paginationUrls.length ? [{ textContent: "1 2" }] : [];
      if (s.includes(".pagination a[href]")) return pageLinks;
      return [];
    },
  };
}

test("real content.js: rejects 200 login/wrong-user/empty page 2, refreshes stale banner, requires re-click on mode change, refuses empty sync on warning/expired, says Saved on this device", async () => {
  let stateMode = "local";
  let stateSession = null;
  let stateFriends = ["bob"];
  let stateFriendsWarning = null;
  let stateSessionExpired = false;
  let page2ResponseHtml = "LOGIN_PAGE";

  const mainDocHolder = {};
  const harness = loadRealContentScript({
    url: "https://codeforces.com/friends",
    makeDoc: ({ pageContent }) => {
      const base = makeFakeCfDoc("alice", {
        hasTable: true,
        friendHandles: ["bob"],
        paginationUrls: ["/friends/page/2"],
      });
      mainDocHolder.doc = {
        getElementById: (id) => (id === "pageContent" ? pageContent : null),
        querySelector: (s) => (s === "#pageContent .datatable" ? { parentElement: pageContent } : base.querySelector(s)),
        querySelectorAll: (s) => base.querySelectorAll(s),
      };
      return mainDocHolder.doc;
    },
    mockFetch: async (url) => {
      if (String(url).includes("/friends/page/2")) {
        return new Response(page2ResponseHtml, { status: 200 });
      }
      return new Response(JSON.stringify({ status: "OK", result: [] }), { status: 200 });
    },
    sendMessageImpl: async (msg) => {
      if (msg.type === "GET_STATE") {
        return {
          ok: true,
          mode: stateMode,
          session: stateSession,
          friends: stateFriends,
          friendsWarning: stateFriendsWarning,
          sessionExpired: stateSessionExpired,
          syncMeta: null,
        };
      }
      if (msg.type === "SYNC_FRIENDS") {
        return { ok: true, mode: stateMode, count: msg.handles.length, addedCount: 0, removedCount: 0, friends: msg.handles };
      }
      return { ok: true };
    },
  });

  harness.ctx.__parseHtml = (html) => {
    if (html === "LOGIN_PAGE") return makeFakeCfDoc(null, { isLogin: true, hasTable: false });
    if (html === "WRONG_USER") return makeFakeCfDoc("mallory", { hasTable: true, friendHandles: ["evil"] });
    if (html === "EMPTY_PAGE2") return makeFakeCfDoc("alice", { hasTable: true, friendHandles: [] });
    return makeFakeCfDoc("alice", { hasTable: true, friendHandles: ["charlie"] });
  };

  await new Promise((r) => setTimeout(r, 25));
  const banner = harness.elementsById.get("cfg-sync-banner-root");
  assert.ok(banner, "Banner must be injected");
  const syncBtn = banner.children[1].children[0];
  const consentMain = banner.children[0].children[1];
  const statusEl = banner.children[0].children[3];

  // Initial local mode notice
  assert.match(consentMain.textContent, /Not uploaded/i);

  // Bug 3: storage change updates stale banner immediately
  stateMode = "cloud";
  stateSession = { handle: "alice" };
  await harness.storage.set({ cfg_session: { handle: "alice", token: "cfg_" + "a".repeat(64) } });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(consentMain.textContent, /Sync your friends\. It's a club rule/i);

  // Bug 3: switch back to local silently (without storage event) -> first click updates banner and does NOT sync
  stateMode = "local";
  stateSession = null;
  await syncBtn.trigger("click");
  assert.equal(harness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);
  assert.match(statusEl.textContent, /click Sync Friends Now again/i);

  // Bug 2: page 2 returns 200 login page -> cancelled
  page2ResponseHtml = "LOGIN_PAGE";
  await syncBtn.trigger("click");
  assert.equal(harness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);
  assert.match(statusEl.textContent, /unexpected login, challenge, or empty page/i);

  // Bug 2: page 2 returns 200 wrong user -> cancelled
  page2ResponseHtml = "WRONG_USER";
  await syncBtn.trigger("click");
  assert.equal(harness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);

  // Bug 2: page 2 returns 200 empty friends table -> cancelled
  page2ResponseHtml = "EMPTY_PAGE2";
  await syncBtn.trigger("click");
  assert.equal(harness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);

  // Valid page 2 succeeds and local save says "Saved on this device", NOT "Synced"
  page2ResponseHtml = "VALID_PAGE2";
  await syncBtn.trigger("click");
  assert.equal(harness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), true);
  assert.match(statusEl.textContent, /Saved on this device/i);
  assert.equal(/Synced/i.test(statusEl.textContent), false);

  // Bug 4: empty current page with friendsWarning refuses empty sync (never treats count as 0)
  const emptyHarness = loadRealContentScript({
    url: "https://codeforces.com/friends",
    makeDoc: ({ pageContent }) => {
      const base = makeFakeCfDoc("alice", { hasTable: true, friendHandles: [] });
      return {
        getElementById: (id) => (id === "pageContent" ? pageContent : null),
        querySelector: (s) => (s === "#pageContent .datatable" ? { parentElement: pageContent } : base.querySelector(s)),
        querySelectorAll: (s) => base.querySelectorAll(s),
      };
    },
    sendMessageImpl: async (msg) => {
      if (msg.type === "GET_STATE") {
        return { ok: true, mode: "cloud", session: { handle: "alice" }, friends: [], friendsWarning: "offline" };
      }
      return { ok: true };
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  const eBtn = emptyHarness.elementsById.get("cfg-sync-banner-root").children[1].children[0];
  await eBtn.trigger("click");
  await eBtn.trigger("click");
  assert.equal(emptyHarness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);
});

test("real content.js: star click sends source/header & shows error toast on failure; rank lookup queues concurrent calls", async () => {
  const starEl = {
    tagName: "IMG",
    className: "addFriend",
    dataset: {},
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
  };
  const fetchedRankUrls = [];
  let releaseFirstFetch;

  const harness = loadRealContentScript({
    url: "https://codeforces.com/profile/bob",
    makeDoc: () => {
      const base = makeFakeCfDoc("alice");
      return {
        querySelector: (s) => base.querySelector(s),
        querySelectorAll: (s) => {
          if (s.includes("addFriend")) return [starEl];
          return base.querySelectorAll(s);
        },
      };
    },
    mockFetch: (url) => {
      fetchedRankUrls.push(String(url));
      if (String(url).includes("alpha")) {
        return new Promise((resolve) => {
          releaseFirstFetch = () =>
            resolve(new Response(JSON.stringify({ status: "OK", result: [{ handle: "alpha", rank: "pupil" }] }), { status: 200 }));
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: "OK", result: [{ handle: "beta", rank: "expert" }] }), { status: 200 })
      );
    },
    sendMessageImpl: async (msg) => {
      if (msg.type === "GET_PROFILE_STATE") {
        return {
          ok: true,
          mode: "cloud",
          cloudConfigured: true,
          profileHandle: "bob",
          verifiedHandle: "alice",
          isSelf: false,
          isFriend: false,
          hasSyncedConsent: true,
        };
      }
      if (msg.type === "ADD_FRIEND") {
        return { ok: false, error: "Add failed test" };
      }
      return { ok: true };
    },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.ok(typeof starEl.listeners.click === "function", "Star listener must be attached");

  // Trigger trusted star click -> must send source:"star" & cfHeaderHandle:"alice" and show error toast
  starEl.listeners.click({ isTrusted: true });
  await new Promise((r) => setTimeout(r, 25));

  const addMsg = harness.sentMessages.find((m) => m.type === "ADD_FRIEND");
  assert.ok(addMsg);
  assert.equal(addMsg.source, "star");
  assert.equal(addMsg.cfHeaderHandle, "alice");
  assert.ok(
    harness.toasts.some((t) => t.className.includes("cfg-toast-error") && t.text.includes("Add failed test")),
    "Must show error toast when star click add fails"
  );

  // Verify rank queuing inside real content.js by triggering two overlapping /friends sync rank loads
  const qBannerHarness = loadRealContentScript({
    url: "https://codeforces.com/friends",
    makeDoc: ({ pageContent }) => {
      const base = makeFakeCfDoc("alice", { hasTable: true, friendHandles: ["beta"] });
      return {
        getElementById: (id) => (id === "pageContent" ? pageContent : null),
        querySelector: (s) => (s === "#pageContent .datatable" ? { parentElement: pageContent } : base.querySelector(s)),
        querySelectorAll: (s) => base.querySelectorAll(s),
      };
    },
    mockFetch: (url) => {
      fetchedRankUrls.push(String(url));
      if (String(url).includes("alpha")) {
        return new Promise((resolve) => {
          releaseFirstFetch = () =>
            resolve(new Response(JSON.stringify({ status: "OK", result: [{ handle: "alpha", rank: "pupil" }] }), { status: 200 }));
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: "OK", result: [{ handle: "beta", rank: "expert" }] }), { status: 200 })
      );
    },
    sendMessageImpl: async (msg) => {
      if (msg.type === "GET_STATE" || msg.type === "GET_ACCOUNT") {
        return { ok: true, mode: "cloud", session: { handle: "alice" }, friends: ["alpha"] };
      }
      if (msg.type === "SYNC_FRIENDS") {
        return { ok: true, mode: "cloud", count: 1, addedCount: 1, removedCount: 0, friends: ["beta"] };
      }
      return { ok: true };
    },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.ok(fetchedRankUrls.some((u) => u.includes("alpha")), "First rank lookup must start for alpha");

  // Trigger sync while alpha rank fetch is still in flight -> beta must be queued, NOT dropped!
  const qBtn = qBannerHarness.elementsById.get("cfg-sync-banner-root").children[1].children[0];
  await qBtn.trigger("click");
  assert.ok(typeof releaseFirstFetch === "function");
  releaseFirstFetch();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(fetchedRankUrls.some((u) => u.includes("beta")), "Queued handle beta must be fetched after alpha finishes");
});

test("v1.2.1: /friends banner renders immediately while GET_STATE hangs, and GET_PROFILE_STATE skips network fetch", async () => {
  // 1) GET_PROFILE_STATE in Cloud Mode must NOT call fetch() even with no friends cache
  let fetchCalled = false;
  const { send, storage } = loadExtensionContext({
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "sb_publishable_test",
    mockFetch: async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ friends: ["bob"] }), { status: 200 });
    },
  });
  await storage.set({
    cfg_session: { handle: "alice", token: "cfg_" + "p".repeat(64), verifiedAt: new Date().toISOString() },
  });
  const profile = await send({ type: "GET_PROFILE_STATE", profileHandle: "alice" });
  assert.equal(profile.ok, true);
  assert.equal(profile.isSelf, true);
  assert.equal(fetchCalled, false, "GET_PROFILE_STATE must not block on a live /my-friends network call");

  // 2) /friends banner renders immediately even when GET_STATE never resolves
  const slowHarness = loadRealContentScript({
    url: "https://codeforces.com/friends",
    initialStorage: {
      cfg_session: { handle: "alice", token: "cfg_" + "s".repeat(64), verifiedAt: new Date().toISOString() },
    },
    makeDoc: ({ pageContent }) => {
      const base = makeFakeCfDoc("alice", { hasTable: true, friendHandles: ["bob"] });
      return {
        getElementById: (id) => (id === "pageContent" ? pageContent : null),
        querySelector: (s) => (s === "#pageContent .datatable" ? { parentElement: pageContent } : base.querySelector(s)),
        querySelectorAll: (s) => base.querySelectorAll(s),
      };
    },
    sendMessageImpl: () => new Promise(() => {}), // Never resolves (simulates cold start / timeout)
  });

  await new Promise((r) => setTimeout(r, 25));
  const banner = slowHarness.elementsById.get("cfg-sync-banner-root");
  assert.ok(banner, "Sync banner must render immediately without waiting for GET_STATE");
  assert.match(banner.children[0].children[1].textContent, /Sync your friends\. It's a club rule/i);

  // 3) GET_ACCOUNT reads local storage only and never exposes the session token
  const acct = await send({ type: "GET_ACCOUNT" });
  assert.equal(acct.ok, true);
  assert.equal(acct.mode, "cloud");
  assert.equal(acct.session.handle, "alice");
  assert.equal("token" in acct.session, false, "GET_ACCOUNT must never expose session token");
  assert.equal(fetchCalled, false, "GET_ACCOUNT must never trigger a network fetch");

  // 4) Empty /friends sync when GET_STATE returns null must fail cleanly (no TypeError crash!)
  const nullStateHarness = loadRealContentScript({
    url: "https://codeforces.com/friends",
    initialStorage: {
      cfg_session: { handle: "alice", token: "cfg_" + "n".repeat(64), verifiedAt: new Date().toISOString() },
    },
    makeDoc: ({ pageContent }) => {
      const base = makeFakeCfDoc("alice", { hasTable: true, friendHandles: [] });
      return {
        getElementById: (id) => (id === "pageContent" ? pageContent : null),
        querySelector: (s) => (s === "#pageContent .datatable" ? { parentElement: pageContent } : base.querySelector(s)),
        querySelectorAll: (s) => base.querySelectorAll(s),
      };
    },
    sendMessageImpl: async (msg) => {
      if (msg.type === "GET_ACCOUNT") {
        return { ok: true, mode: "cloud", session: { handle: "alice" }, syncMeta: null };
      }
      if (msg.type === "GET_STATE") return null;
      return { ok: true };
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  const nullBanner = nullStateHarness.elementsById.get("cfg-sync-banner-root");
  const nullBtn = nullBanner.children[1].children[0];
  const nullStatus = nullBanner.children[0].children[3];
  await nullBtn.trigger("click");
  assert.match(nullStatus.textContent, /could not confirm your existing friend list/i);
  assert.equal(nullStateHarness.sentMessages.some((m) => m.type === "SYNC_FRIENDS"), false);
});

