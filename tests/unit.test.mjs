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
    assert.match(initial.consentText, /will not be uploaded/i);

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

  const state = await send({ type: "GET_STATE" });
  assert.equal("challengeSecret" in state.pendingVerification, false);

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
