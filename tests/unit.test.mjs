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

function loadExtensionContext({ browserMode = "firefox", supabaseUrl = "", anonKey = "", mockFetch = null } = {}) {
  const storageLocal = createMemoryStorage();
  let messageListener = null;

  const apiSurface = {
    storage: { local: storageLocal, onChanged: storageLocal.onChanged },
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        if (!messageListener) {
          const err = new Error("No listener");
          if (cb) return cb(undefined);
          return Promise.reject(err);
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
        return { version: "1.0.0" };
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
  if (browserMode === "firefox") {
    sandbox.browser = apiSurface;
  } else {
    sandbox.chrome = apiSurface;
  }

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
    if (rel === "src/lib/config.js" && supabaseUrl && anonKey) {
      code = code
        .replace('const SUPABASE_URL = "";', `const SUPABASE_URL = ${JSON.stringify(supabaseUrl)};`)
        .replace('const SUPABASE_ANON_KEY = "";', `const SUPABASE_ANON_KEY = ${JSON.stringify(anonKey)};`);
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

test("utils: handle normalization and validation", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.normalizeHandle("  TourisT "), "tourist");
  assert.equal(u.normalizeHandle("BenQ"), "benq");
  assert.equal(u.isValidHandle("tourist"), true);
  assert.equal(u.isValidHandle("um_nik-1.2"), true);
  assert.equal(u.isValidHandle("ab"), false); // too short
  assert.equal(u.isValidHandle("a".repeat(25)), false); // too long
  assert.equal(u.isValidHandle("bad handle"), false);
  assert.equal(u.isValidHandle("<script>"), false);
  assert.equal(u.isValidHandle("tourist/friends"), false);
});

test("utils: extractHandleFromUrl strictly matches profile root URLs", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.extractHandleFromUrl("https://codeforces.com/profile/tourist"), "tourist");
  assert.equal(u.extractHandleFromUrl("https://codeforces.com/profile/Benq/"), "Benq");
  assert.equal(u.extractHandleFromUrl("https://www.codeforces.com/profile/Um_nik?locale=en"), "Um_nik");
  assert.equal(u.extractHandleFromUrl("https://codeforces.com/profile/tourist/friends"), null);
  assert.equal(u.extractHandleFromUrl("https://codeforces.com/contests"), null);
  assert.equal(u.extractHandleFromUrl("https://evil.example/profile/tourist"), null);
  assert.equal(u.extractHandleFromUrl("javascript:alert(1)"), null);
});

test("utils: getProfileUrl builds safe URLs", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.getProfileUrl("Tourist"), "https://codeforces.com/profile/tourist");
  assert.equal(u.getProfileUrl("<script>alert(1)</script>"), "https://codeforces.com/");
});

for (const browserMode of ["firefox", "chrome"]) {
  test(`background (${browserMode}): Phase 1 local friend add, dedupe, remove`, async () => {
    const { send } = loadExtensionContext({ browserMode });

    const initial = await send({ type: "GET_STATE" });
    assert.equal(initial.ok, true);
    assert.equal(initial.mode, "local");
    assert.deepEqual([...initial.friends], []);

    const add1 = await send({ type: "ADD_FRIEND", handle: "Tourist" });
    assert.equal(add1.ok, true);
    assert.equal(add1.added, true);
    assert.deepEqual([...add1.friends], ["tourist"]);

    // Duplicate addition (different case) must be prevented.
    const dup = await send({ type: "ADD_FRIEND", handle: "tourist" });
    assert.equal(dup.ok, true);
    assert.equal(dup.added, false);
    assert.deepEqual([...dup.friends], ["tourist"]);

    const profile = await send({ type: "GET_PROFILE_STATE", profileHandle: "TOURIST" });
    assert.equal(profile.ok, true);
    assert.equal(profile.isFriend, true);
    assert.equal(profile.isSelf, false);

    const remove = await send({ type: "REMOVE_FRIEND", handle: "Tourist" });
    assert.equal(remove.ok, true);
    assert.equal(remove.removed, true);
    assert.deepEqual([...remove.friends], []);
  });
}

test("background (cloud mode): verify flow, owner-only incoming request, cache, and logout wipe", async () => {
  const calls = [];
  const token = "cfg_" + "a".repeat(64);
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    const endpoint = url.split("/functions/v1/")[1];

    if (endpoint === "verify-start") {
      return new Response(
        JSON.stringify({
          handle: "tourist",
          code: "CFG-ABCD-2345",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          field: "organization or firstName",
        }),
        { status: 200 }
      );
    }

    if (endpoint === "verify-finish") {
      return new Response(
        JSON.stringify({
          handle: "tourist",
          token,
          verifiedAt: new Date().toISOString(),
        }),
        { status: 200 }
      );
    }

    if (endpoint === "my-friends") {
      return new Response(JSON.stringify({ handle: "tourist", count: 0, friends: [] }), { status: 200 });
    }

    if (endpoint === "my-incoming-friends") {
      return new Response(
        JSON.stringify({ handle: "tourist", count: 3, incoming: ["aman", "rahul", "vishesh"] }),
        { status: 200 }
      );
    }

    if (endpoint === "logout") {
      return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };

  const { send, storage } = loadExtensionContext({
    browserMode: "firefox",
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "public-anon-key-example",
    mockFetch,
  });

  // Start verification
  const started = await send({ type: "VERIFY_START", handle: "Tourist" });
  assert.equal(started.ok, true);
  assert.equal(started.pending.handle, "tourist");
  assert.equal(started.pending.code, "CFG-ABCD-2345");

  // Finish verification
  const finished = await send({ type: "VERIFY_FINISH", handle: "tourist", code: "CFG-ABCD-2345" });
  assert.equal(finished.ok, true);
  assert.equal(finished.session.handle, "tourist");

  // Self profile check
  const selfState = await send({ type: "GET_PROFILE_STATE", profileHandle: "Tourist" });
  assert.equal(selfState.isSelf, true);
  assert.equal(selfState.mode, "cloud");

  // Visiting someone else's profile must NOT mark isSelf
  const otherState = await send({ type: "GET_PROFILE_STATE", profileHandle: "vishesh" });
  assert.equal(otherState.isSelf, false);

  // Incoming friends fetch: must send NO handle parameter anywhere!
  const inc1 = await send({ type: "GET_INCOMING_FRIENDS" });
  assert.equal(inc1.ok, true);
  assert.equal(inc1.fromCache, false);
  assert.deepEqual([...inc1.incoming], ["aman", "rahul", "vishesh"]);

  const incomingCall = calls.find((c) => c.url.includes("my-incoming-friends"));
  assert.ok(incomingCall);
  assert.equal(incomingCall.url.includes("?"), false);
  assert.equal(incomingCall.headers.Authorization, `Bearer ${token}`);
  assert.equal(incomingCall.body, undefined);

  // Second call hits cache without extra network request
  const incCallsBefore = calls.filter((c) => c.url.includes("my-incoming-friends")).length;
  const inc2 = await send({ type: "GET_INCOMING_FRIENDS" });
  assert.equal(inc2.ok, true);
  assert.equal(inc2.fromCache, true);
  const incCallsAfter = calls.filter((c) => c.url.includes("my-incoming-friends")).length;
  assert.equal(incCallsAfter, incCallsBefore);

  // Logout revokes server token and wipes local session + incoming cache
  const loggedOut = await send({ type: "LOGOUT" });
  assert.equal(loggedOut.ok, true);
  assert.equal(storage._data.has("cfg_session"), false);
  assert.equal(storage._data.has("cfg_incoming_cache"), false);
  assert.equal(storage._data.has("cfg_friends_cache"), false);
  assert.ok(calls.some((c) => c.url.includes("/logout")));
});

test("background (cloud mode): Add Friend sends friend=X with Y's Bearer token, isSelf is false on X", async () => {
  const requests = [];
  const tokenY = "cfg_" + "y".repeat(64);
  const mockFetch = async (url, opts) => {
    requests.push({
      url,
      method: opts.method,
      headers: opts.headers,
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    const endpoint = url.split("/functions/v1/")[1];
    if (endpoint === "my-friends") {
      return new Response(JSON.stringify({ handle: "user_y", count: 0, friends: [] }), { status: 200 });
    }
    if (endpoint === "friend-add") {
      return new Response(
        JSON.stringify({ ok: true, added: true, friend: "user_x", friends: ["user_x"] }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };

  const { send, storage } = loadExtensionContext({
    browserMode: "firefox",
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "public-anon-key-example",
    mockFetch,
  });

  // Logged in as user_y
  await storage.set({
    cfg_session: { handle: "user_y", token: tokenY, verifiedAt: new Date().toISOString() },
  });

  // Visiting profile user_x: isSelf must be false (so "People who added you" panel is NOT shown)
  const profileX = await send({ type: "GET_PROFILE_STATE", profileHandle: "User_X" });
  assert.equal(profileX.isSelf, false);
  assert.equal(profileX.verifiedHandle, "user_y");

  // Visiting own profile user_y: isSelf must be true
  const profileY = await send({ type: "GET_PROFILE_STATE", profileHandle: "USER_Y" });
  assert.equal(profileY.isSelf, true);

  // Clicking "Add Friend" on profile user_x while logged in as user_y
  const addRes = await send({ type: "ADD_FRIEND", handle: "User_X" });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.added, true);

  const addReq = requests.find((r) => r.url.endsWith("/friend-add"));
  assert.ok(addReq);
  assert.equal(addReq.method, "POST");
  assert.equal(addReq.headers.Authorization, `Bearer ${tokenY}`);
  assert.deepEqual(addReq.body, { friend: "user_x" });
  assert.equal("owner" in addReq.body, false);
});

test("utils: /friends DOM extraction, pagination, Friend of parsing, and header handle", () => {
  const { ctx } = loadExtensionContext();
  const u = ctx.CFG_UTILS;

  assert.equal(u.isFriendsPageUrl("https://codeforces.com/friends"), true);
  assert.equal(u.isFriendsPageUrl("https://codeforces.com/friends/page/2"), true);
  assert.equal(u.isFriendsPageUrl("https://www.codeforces.com/friends?locale=en"), true);
  assert.equal(u.isFriendsPageUrl("https://codeforces.com/profile/tourist"), false);
  assert.equal(u.isFriendsPageUrl("https://evil.example/friends"), false);

  assert.equal(u.parseFriendOfCount("Friend of: 42 users"), 42);
  assert.equal(u.parseFriendOfCount("Friend of: 1 user"), 1);
  assert.equal(u.parseFriendOfCount("Friend of: 92,310 users"), 92310);
  assert.equal(u.parseFriendOfCount("Contribution: +110"), null);

  function makeLink(href) {
    return { getAttribute: (name) => (name === "href" ? href : null) };
  }

  // Mock /friends document with duplicate handles, self handle, subpage link, and pagination.
  const friendsLinks = [
    makeLink("/profile/Tourist"),
    makeLink("/profile/tourist"),
    makeLink("/profile/Benq"),
    makeLink("/profile/Vishesh"), // should be excluded as self
    makeLink("/profile/tourist/friends"), // should be ignored
    makeLink("https://codeforces.com/profile/Errichto"),
  ];
  const paginationLinks = [
    makeLink("/friends"),
    makeLink("/friends/page/2"),
    makeLink("/friends/page/3"),
    makeLink("/contests"),
    makeLink("https://evil.example/friends/page/99"),
  ];
  const mockFriendsDoc = {
    querySelectorAll(sel) {
      if (sel.includes(".datatable table tbody")) return friendsLinks;
      if (sel.includes(".pagination")) return paginationLinks;
      return [];
    },
  };

  assert.deepEqual(
    [...u.extractFriendHandlesFromDocument(mockFriendsDoc, { excludeHandle: "vishesh" })],
    ["benq", "errichto", "tourist"]
  );
  assert.deepEqual(
    [...u.extractFriendsPaginationUrls(mockFriendsDoc, "https://codeforces.com/friends")],
    ["https://codeforces.com/friends/page/2", "https://codeforces.com/friends/page/3"]
  );

  // Mock top-right header with logged-in handle next to Logout
  const mockHeaderDoc = {
    querySelector(sel) {
      if (sel === "#header") return mockHeaderDoc;
      if (sel.includes("logout")) {
        return {
          parentElement: {
            querySelectorAll() {
              return [makeLink("/profile/Vishesh_CF")];
            },
          },
        };
      }
      return null;
    },
  };
  assert.equal(u.extractLoggedInHandle(mockHeaderDoc), "vishesh_cf");
});

test("background (cloud mode): SYNC_FRIENDS deduplicates, strips self, saves consent metadata", async () => {
  const requests = [];
  const token = "cfg_" + "s".repeat(64);
  const mockFetch = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method: opts.method, headers: opts.headers, body });
    if (url.endsWith("/friends-sync")) {
      return new Response(
        JSON.stringify({
          ok: true,
          handle: "vishesh",
          count: 2,
          addedCount: 2,
          removedCount: 0,
          friends: body.handles,
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/my-friends")) {
      return new Response(JSON.stringify({ friends: ["benq", "tourist"] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };

  const { send, storage } = loadExtensionContext({
    browserMode: "firefox",
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "public-anon-key-example",
    mockFetch,
  });

  await storage.set({
    cfg_session: { handle: "vishesh", token, verifiedAt: new Date().toISOString() },
  });

  const before = await send({ type: "GET_PROFILE_STATE", profileHandle: "tourist" });
  assert.equal(before.hasSyncedConsent, false);

  const synced = await send({
    type: "SYNC_FRIENDS",
    handles: ["Tourist", "tourist", "Benq", "VISHESH", "<invalid>"],
  });
  assert.equal(synced.ok, true);
  assert.equal(synced.mode, "cloud");
  assert.deepEqual([...synced.friends], ["benq", "tourist"]);
  assert.equal(synced.syncMeta.lastSyncedCount, 2);

  const req = requests.find((r) => r.url.endsWith("/friends-sync"));
  assert.ok(req);
  assert.equal(req.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(req.body, { handles: ["benq", "tourist"] });

  const after = await send({ type: "GET_PROFILE_STATE", profileHandle: "tourist" });
  assert.equal(after.hasSyncedConsent, true);
});

test("content.js removes custom Add Friend button and defines See who + /friends sync banner", () => {
  const content = fs.readFileSync(path.join(ROOT, "src/content.js"), "utf8");
  const popup = fs.readFileSync(path.join(ROOT, "src/popup/popup.html"), "utf8");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifests/manifest.base.json"), "utf8"));

  // No custom Add/Remove Friend button injected on profile pages
  assert.equal(content.includes("+ Add Friend"), false);
  assert.equal(content.includes("cfg-btn-add"), false);
  // Own-profile "See who" trigger + "identified through this extension" framing
  assert.match(content, /See who/);
  assert.match(content, /identified through this extension/);
  assert.match(content, /Verify your account to see who added you/);
  // Explicit /friends sync banner
  assert.match(content, /Sync Friends Now/);
  assert.match(popup, /Sync my CF Friends/);
  assert.match(popup, /Your Codeforces friends list will be uploaded so those users can see you added them if they verify their account\./);
  // Minimal permissions + /friends* match
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.ok(manifest.content_scripts[0].matches.includes("https://codeforces.com/friends*"));
  // Pagination failure must abort sync instead of overwriting server list with partial data
  assert.match(content, /Sync cancelled:.*failedPageCount/);
  // Native star listener must use capture phase and debounce
  assert.match(content, /\{\s*capture:\s*true\s*\}/);
  assert.match(content, /cfgPending/);
});

test("storage: invalid pending expiresAt is treated as expired and account switch clears caches", async () => {
  const { ctx, storage } = loadExtensionContext({ browserMode: "firefox" });
  const s = ctx.CFG_STORAGE;

  await storage.set({
    cfg_pending_verification: { handle: "alice", code: "CFG-ABCD-2345", expiresAt: "not-a-date" },
  });
  assert.equal(await s.getPendingVerification(), null);
  assert.equal(storage._data.has("cfg_pending_verification"), false);

  await s.setSession({ handle: "alice", token: "cfg_" + "a".repeat(64) });
  await s.setIncomingCache("alice", ["bob"]);
  await s.setFriendsCache("alice", ["charlie"]);
  await s.setSyncMeta({ owner: "alice", lastSyncedCount: 1 });

  await s.setSession({ handle: "bob", token: "cfg_" + "b".repeat(64) });
  assert.equal(storage._data.has("cfg_incoming_cache"), false);
  assert.equal(storage._data.has("cfg_friends_cache"), false);
  assert.equal(storage._data.has("cfg_sync_meta"), false);
});

test("background: HTTP 401 on incoming friends clears stale session", async () => {
  const token = "cfg_" + "b".repeat(64);
  const mockFetch = async () =>
    new Response(JSON.stringify({ error: "Token revoked" }), { status: 401 });

  const { send, storage } = loadExtensionContext({
    browserMode: "chrome",
    supabaseUrl: "https://exampleproject.supabase.co",
    anonKey: "public-anon-key-example",
    mockFetch,
  });

  await storage.set({
    cfg_session: { handle: "tourist", token, verifiedAt: new Date().toISOString() },
    cfg_incoming_cache: { owner: "tourist", handles: ["vishesh"], fetchedAt: 0 },
  });

  const res = await send({ type: "GET_INCOMING_FRIENDS", force: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, "UNAUTHORIZED");
  assert.equal(storage._data.has("cfg_session"), false);
  assert.equal(storage._data.has("cfg_incoming_cache"), false);
});
