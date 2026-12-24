/**
 * Executes the REAL Supabase Edge Function TypeScript modules directly in Node 24
 * (using built-in module.stripTypeScriptTypes) against a faithful in-memory DB stub
 * and mocked Codeforces API fetch — zero copy-pasted simulations!
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createFakeDb() {
  const users = new Map(); // handle -> row
  const sessions = new Map(); // token_hash -> row
  const challenges = new Map(); // id -> row
  const friendships = new Map(); // "owner->friend" -> { owner, friend }
  const rateLimits = new Map(); // key -> { count, window_start }

  const state = {
    users,
    sessions,
    challenges,
    friendships,
    rateLimits,
    failSessionQuery: false,
    failRateLimitRpc: false,
    failResetRpc: false,
    failListSelect: false,
  };

  function makeQuery(table) {
    let op = "select";
    let payload = null;
    const filters = [];
    let orderCol = null;
    let ascending = true;
    let rangeFrom = null;
    let rangeTo = null;
    let headOnly = false;
    let wantCount = false;

    const builder = {
      select(_cols, opts) {
        if (op === "select") op = "select";
        if (opts && opts.head) headOnly = true;
        if (opts && opts.count === "exact") wantCount = true;
        return builder;
      },
      insert(row) { op = "insert"; payload = row; return builder; },
      upsert(row) { op = "upsert"; payload = row; return builder; },
      update(row) { op = "update"; payload = row; return builder; },
      delete() { op = "delete"; return builder; },
      eq(col, val) { filters.push((r) => r[col] === val); return builder; },
      in(col, vals) { filters.push((r) => vals.includes(r[col])); return builder; },
      gt(col, val) { filters.push((r) => String(r[col]) > String(val)); return builder; },
      lte(col, val) { filters.push((r) => String(r[col]) <= String(val)); return builder; },
      not(col, kind, val) {
        if (kind === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
        return builder;
      },
      order(col, opts) { orderCol = col; ascending = !opts || opts.ascending !== false; return builder; },
      range(from, to) { rangeFrom = from; rangeTo = to; return builder; },
      async maybeSingle() {
        const res = await run();
        if (res.error) return res;
        return { data: res.data && res.data.length > 0 ? res.data[0] : null, error: null };
      },
      then(resolve, reject) { return run().then(resolve, reject); },
    };

    function tableMap() {
      if (table === "users") return users;
      if (table === "sessions") return sessions;
      if (table === "verification_challenges") return challenges;
      if (table === "friendships") return friendships;
      throw new Error(`Unknown table: ${table}`);
    }

    async function run() {
      if (table === "sessions" && state.failSessionQuery) {
        return { data: null, error: { message: "simulated db outage" } };
      }
      if (table === "friendships" && op === "select" && state.failListSelect) {
        return { data: null, error: { message: "simulated list select outage" } };
      }

      const map = tableMap();
      const match = (r) => filters.every((fn) => fn(r));

      if (op === "select") {
        let rows = [...map.values()].filter(match).map((r) => ({ ...r }));
        if (orderCol) {
          rows.sort((a, b) => {
            if (a[orderCol] < b[orderCol]) return ascending ? -1 : 1;
            if (a[orderCol] > b[orderCol]) return ascending ? 1 : -1;
            return 0;
          });
        }
        const total = rows.length;
        if (rangeFrom !== null && rangeTo !== null) {
          rows = rows.slice(rangeFrom, rangeTo + 1);
        }
        if (headOnly) return { data: null, count: total, error: null };
        return { data: rows, count: wantCount ? total : undefined, error: null };
      }

      if (op === "insert") {
        if (table === "verification_challenges") {
          const id = crypto.randomUUID();
          map.set(id, { id, ...payload });
          return { data: [{ id, ...payload }], error: null };
        }
        if (table === "sessions") {
          map.set(payload.token_hash, { ...payload });
          return { data: [{ ...payload }], error: null };
        }
        if (table === "users") {
          map.set(payload.handle, { ...payload });
          return { data: [{ ...payload }], error: null };
        }
        if (table === "friendships") {
          const k = `${payload.owner}->${payload.friend}`;
          map.set(k, { ...payload });
          return { data: [{ ...payload }], error: null };
        }
      }

      if (op === "upsert") {
        if (table === "users") {
          const existing = map.get(payload.handle) || {};
          const next = { ...existing, ...payload };
          map.set(payload.handle, next);
          return { data: [next], error: null };
        }
      }

      if (op === "update") {
        const updated = [];
        for (const [k, r] of map.entries()) {
          if (match(r)) {
            const next = { ...r, ...payload };
            map.set(k, next);
            updated.push(next);
          }
        }
        return { data: updated, error: null };
      }

      if (op === "delete") {
        const removed = [];
        for (const [k, r] of [...map.entries()]) {
          if (match(r)) {
            removed.push(r);
            map.delete(k);
          }
        }
        return { data: removed, error: null };
      }

      return { data: null, error: null };
    }

    return builder;
  }

  return {
    state,
    from: makeQuery,
    async rpc(name, args) {
      if (name === "check_rate_limit") {
        if (state.failRateLimitRpc) return { data: null, error: { message: "rpc down" } };
        const now = Date.now();
        const edge = now - args.p_window_seconds * 1000;
        const prev = rateLimits.get(args.p_key);
        const count = !prev || prev.window_start < edge ? 1 : prev.count + 1;
        const window_start = !prev || prev.window_start < edge ? now : prev.window_start;
        rateLimits.set(args.p_key, { count, window_start });
        return { data: count <= args.p_max_requests, error: null };
      }

      if (name === "cleanup_expired_state") {
        const nowIso = new Date().toISOString();
        for (const [k, r] of [...challenges.entries()]) if (r.expires_at <= nowIso) challenges.delete(k);
        for (const [k, r] of [...sessions.entries()]) if (r.expires_at <= nowIso) sessions.delete(k);
        return { data: null, error: null };
      }

      if (name === "increment_challenge_attempt") {
        for (const [k, r] of challenges.entries()) {
          if (r.handle === args.p_handle && r.secret_hash === args.p_secret_hash && r.expires_at > new Date().toISOString()) {
            r.attempts += 1;
            challenges.set(k, r);
            return { data: r.attempts, error: null };
          }
        }
        return { data: null, error: null };
      }

      if (name === "consume_verification_challenge") {
        for (const [k, r] of [...challenges.entries()]) {
          if (
            r.handle === args.p_handle &&
            r.code_hash === args.p_code_hash &&
            r.secret_hash === args.p_secret_hash &&
            r.expires_at > new Date().toISOString()
          ) {
            challenges.delete(k);
            return { data: true, error: null };
          }
        }
        return { data: false, error: null };
      }

      if (name === "reset_user_for_reregistration") {
        if (state.failResetRpc) return { data: null, error: { message: "simulated reset error" } };
        const h = args.p_handle;
        for (const [k, r] of [...sessions.entries()]) if (r.handle === h) sessions.delete(k);
        for (const [k, r] of [...friendships.entries()]) if (r.owner === h || r.friend === h) friendships.delete(k);
        for (const [k, r] of [...challenges.entries()]) if (r.handle === h) challenges.delete(k);
        const u = users.get(h);
        if (u) {
          users.set(h, {
            ...u,
            verified_at: null,
            token_hash: null,
            registration_time_seconds: args.p_new_reg_time ?? u.registration_time_seconds,
          });
        }
        return { data: null, error: null };
      }

      if (name === "cleanup_stale_incoming_friendships") {
        const h = args.p_handle;
        const regMs = Number(args.p_reg_time_seconds) * 1000;
        let removed = 0;
        for (const [k, r] of [...friendships.entries()]) {
          const createdMs = r.created_at ? Date.parse(r.created_at) : Date.now();
          if (r.friend === h && createdMs < regMs) {
            friendships.delete(k);
            removed++;
          }
        }
        return { data: removed, error: null };
      }

      if (name === "delete_user_account") {
        const h = args.p_handle;
        for (const [k, r] of [...sessions.entries()]) if (r.handle === h) sessions.delete(k);
        for (const [k, r] of [...friendships.entries()]) if (r.owner === h || r.friend === h) friendships.delete(k);
        for (const [k, r] of [...challenges.entries()]) if (r.handle === h) challenges.delete(k);
        users.delete(h);
        return { data: null, error: null };
      }

      if (name === "sync_user_friends") {
        const owner = args.p_owner;
        const clean = [...new Set(args.p_friends)].filter((f) => f !== owner).sort();
        let removed = 0;
        let added = 0;
        for (const [k, r] of [...friendships.entries()]) {
          if (r.owner === owner && !clean.includes(r.friend)) {
            friendships.delete(k);
            removed++;
          }
        }
        for (const f of clean) {
          const k = `${owner}->${f}`;
          if (!friendships.has(k)) {
            friendships.set(k, { owner, friend: f });
            added++;
          }
        }
        return { data: [{ added_count: added, removed_count: removed, total_count: clean.length }], error: null };
      }

      if (name === "add_user_friend") {
        const owner = args.p_owner;
        const friend = args.p_friend;
        const k = `${owner}->${friend}`;
        if (friendships.has(k)) return { data: [{ added: false, limit_reached: false }], error: null };
        const count = [...friendships.values()].filter((r) => r.owner === owner).length;
        if (count >= args.p_max) return { data: [{ added: false, limit_reached: true }], error: null };
        friendships.set(k, { owner, friend });
        return { data: [{ added: true, limit_reached: false }], error: null };
      }

      throw new Error(`Unknown RPC: ${name}`);
    },
  };
}

/**
 * Compile and load a real Supabase Edge Function using Node 24 stripTypeScriptTypes
 * with mocked `./db.ts` and `Deno.serve`.
 */
function loadEdgeFunction(relPath, { db, mockFetch }) {
  const fullPath = path.join(ROOT, relPath);
  const cache = new Map();
  let servedHandler = null;

  function loadTsModule(filePath) {
    const abs = path.resolve(filePath);
    if (cache.has(abs)) return cache.get(abs);

    if (abs.endsWith(path.join("_shared", "db.ts"))) {
      const mod = { getAdminClient: () => db };
      cache.set(abs, mod);
      return mod;
    }

    const raw = fs.readFileSync(abs, "utf8");
    const stripped = stripTypeScriptTypes(raw, { mode: "transform" });

    // Rewrite simple relative ESM imports/exports to CJS calls for vm execution.
    const fixedCjs = stripped
      .replace(/import\s+type\s+\{[^}]*\}\s+from\s+["'][^"']+["'];?/g, "")
      .replace(/import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["'];?/g, (_m, names, spec) => {
        return `const {${names.replace(/\bas\b/g, ":")}} = __req(${JSON.stringify(spec)});`;
      })
      .replace(/export\s+(async\s+)?function\s+(\w+)/g, (_m, asyncKw, name) => {
        return `${asyncKw || ""}function ${name}`;
      })
      .replace(/export\s+const\s+(\w+)\s*=/g, "const $1 =");

    const exportedNames = [
      ...stripped.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(\w+)/g),
    ].map((m) => m[1]);

    const footer = exportedNames.map((n) => `exports.${n} = ${n};`).join("\n");
    const exportsObj = {};
    cache.set(abs, exportsObj);

    const sandbox = {
      exports: exportsObj,
      __req: (spec) => loadTsModule(path.resolve(path.dirname(abs), spec)),
      Deno: {
        serve(fn) { servedHandler = fn; },
        env: { get: () => undefined },
      },
      fetch: mockFetch || (() => Promise.reject(new Error("Unexpected fetch"))),
      crypto: globalThis.crypto,
      TextEncoder,
      TextDecoder,
      URL,
      Request,
      Response,
      Headers,
      ReadableStream,
      DOMException,
      AbortController,
      setTimeout,
      clearTimeout,
      Date,
      Math,
      Number,
      Boolean,
      Array,
      Set,
      Map,
      JSON,
      Object,
      String,
      Error,
      console: { error() {}, log() {}, warn() {} },
    };

    vm.runInNewContext(`${fixedCjs}\n${footer}`, vm.createContext(sandbox), { filename: abs });
    return exportsObj;
  }

  const exportsObj = loadTsModule(fullPath);
  return { handler: servedHandler, exports: exportsObj };
}

function makeCfFetch(profiles) {
  return async (url) => {
    const parsed = new URL(url);
    const h = (parsed.searchParams.get("handles") || "").toLowerCase();
    const p = profiles[h];
    if (!p) return new Response(JSON.stringify({ status: "FAILED", comment: "not found" }), { status: 400 });
    return new Response(JSON.stringify({ status: "OK", result: [p] }), { status: 200 });
  };
}

test("real Edge Functions: secret-bound verification blocks takeover, overwrite, and wrong-code DoS", async () => {
  const db = createFakeDb();
  const profiles = {
    alice: { handle: "Alice", organization: "", firstName: "Alice", registrationTimeSeconds: 1000 },
  };
  const cfFetch = makeCfFetch(profiles);
  const startFn = loadEdgeFunction("supabase/functions/verify-start/index.ts", { db, mockFetch: cfFetch }).handler;
  const finishFn = loadEdgeFunction("supabase/functions/verify-finish/index.ts", { db, mockFetch: cfFetch }).handler;

  // Alice starts verification
  const r1 = await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "1.1.1.1", "content-type": "application/json" },
    body: JSON.stringify({ handle: "alice" }),
  }));
  assert.equal(r1.status, 200);
  const aliceChal = await r1.json();
  assert.ok(aliceChal.challengeSecret.startsWith("chs_"));

  // Stranger starts verification too — MUST NOT overwrite Alice's active challenge
  const rStrangerStart = await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "2.2.2.2", "content-type": "application/json" },
    body: JSON.stringify({ handle: "alice" }),
  }));
  assert.equal(rStrangerStart.status, 200);
  const strangerChal = await rStrangerStart.json();

  // Alice puts HER code on Codeforces
  profiles.alice.organization = aliceChal.code;

  // Attacker sees Alice's public code on Codeforces and tries to submit it with their OWN secret -> REJECTED!
  const steal = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "2.2.2.2", "content-type": "application/json" },
    body: JSON.stringify({ handle: "alice", code: aliceChal.code, challengeSecret: strangerChal.challengeSecret }),
  }));
  assert.equal(steal.status, 400);

  // Attacker submits 6 wrong codes against their own secret -> Alice's challenge is UNTOUCHED!
  for (let i = 0; i < 6; i++) {
    await finishFn(new Request("https://x/verify-finish", {
      method: "POST",
      headers: { "cf-connecting-ip": `3.3.3.${i}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "alice", code: "CFG-AAAA-AAAA", challengeSecret: strangerChal.challengeSecret }),
    }));
  }

  // Alice redeems with HER code + HER secret -> SUCCEEDS!
  const ok1 = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "1.1.1.1", "content-type": "application/json" },
    body: JSON.stringify({ handle: "alice", code: aliceChal.code, challengeSecret: aliceChal.challengeSecret }),
  }));
  assert.equal(ok1.status, 200);
  const session1 = await ok1.json();
  assert.ok(session1.token.startsWith("cfg_"));

  // Replaying Alice's challenge immediately fails (atomic single-use!)
  const replay = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "1.1.1.1", "content-type": "application/json" },
    body: JSON.stringify({ handle: "alice", code: aliceChal.code, challengeSecret: aliceChal.challengeSecret }),
  }));
  assert.equal(replay.status, 400);
});

test("real Edge Functions: multi-device sessions, DB error returns 503 (not 401), dotted handle reuse wipe", async () => {
  const db = createFakeDb();
  const handle = "a.b.c";
  const profiles = {
    [handle]: { handle: "a.b.c", organization: "", registrationTimeSeconds: 1111 },
  };
  const cfFetch = makeCfFetch(profiles);
  const startFn = loadEdgeFunction("supabase/functions/verify-start/index.ts", { db, mockFetch: cfFetch }).handler;
  const finishFn = loadEdgeFunction("supabase/functions/verify-finish/index.ts", { db, mockFetch: cfFetch }).handler;
  const incomingFn = loadEdgeFunction("supabase/functions/my-incoming-friends/index.ts", { db, mockFetch: cfFetch }).handler;
  const logoutFn = loadEdgeFunction("supabase/functions/logout/index.ts", { db, mockFetch: cfFetch }).handler;

  async function verifyBrowser(ip) {
    const s = await (await startFn(new Request("https://x/verify-start", {
      method: "POST",
      headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
      body: JSON.stringify({ handle }),
    }))).json();
    profiles[handle].organization = s.code;
    const f = await finishFn(new Request("https://x/verify-finish", {
      method: "POST",
      headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
      body: JSON.stringify({ handle, code: s.code, challengeSecret: s.challengeSecret }),
    }));
    assert.equal(f.status, 200);
    return (await f.json()).token;
  }

  const tok1 = await verifyBrowser("10.0.0.1");
  const tok2 = await verifyBrowser("10.0.0.2");

  // Both browsers stay signed in!
  assert.equal((await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok1}` } }))).status, 200);
  assert.equal((await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok2}` } }))).status, 200);

  // DB outage during auth returns 503 (never 401!)
  db.state.failSessionQuery = true;
  const errRes = await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok1}` } }));
  assert.equal(errRes.status, 503);
  db.state.failSessionQuery = false;

  // Logging out browser 1 does NOT sign out browser 2
  assert.equal((await logoutFn(new Request("https://x/logout", { method: "POST", headers: { Authorization: `Bearer ${tok1}` } }))).status, 200);
  assert.equal((await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok1}` } }))).status, 401);
  assert.equal((await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok2}` } }))).status, 200);

  // Seed incoming friendship pointing to dotted handle "a.b.c"
  db.state.friendships.set("bob->a.b.c", { owner: "bob", friend: "a.b.c" });

  // Released handle re-registered by new owner (different registrationTimeSeconds)
  profiles[handle].registrationTimeSeconds = 9999;

  // If reset RPC fails, verify-finish MUST abort with 500 (never ignore error!)
  db.state.failResetRpc = true;
  const s3 = await (await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.0.0.3", "content-type": "application/json" },
    body: JSON.stringify({ handle }),
  }))).json();
  profiles[handle].organization = s3.code;
  const failReuse = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.0.0.3", "content-type": "application/json" },
    body: JSON.stringify({ handle, code: s3.code, challengeSecret: s3.challengeSecret }),
  }));
  assert.equal(failReuse.status, 500);
  assert.equal(db.state.friendships.has("bob->a.b.c"), true);

  // With RPC working, reuse wipe deletes old sessions & dotted-handle friendships
  db.state.failResetRpc = false;
  const tok3 = await verifyBrowser("10.0.0.4");
  assert.equal(db.state.friendships.has("bob->a.b.c"), false);
  assert.equal((await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok2}` } }))).status, 401);
  const newIncoming = await (await incomingFn(new Request("https://x/my-incoming-friends", { headers: { Authorization: `Bearer ${tok3}` } }))).json();
  assert.deepEqual(newIncoming.incoming, []);
});

test("real Edge Functions: incoming pagination >1000 rows, friend-add cap re-add & listRefreshFailed, account-delete", async () => {
  const db = createFakeDb();
  const aliceTok = "cfg_" + "a".repeat(64);
  const aliceHash = crypto.createHash("sha256").update(aliceTok).digest("hex");
  db.state.users.set("alice", {
    handle: "alice",
    verified_at: new Date().toISOString(),
    registration_time_seconds: 100,
    reg_checked_at: new Date().toISOString(),
  });
  db.state.sessions.set(aliceHash, {
    token_hash: aliceHash,
    handle: "alice",
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });

  // 1,250 incoming friends to alice
  for (let i = 0; i < 1250; i++) {
    const owner = `fan_${String(i).padStart(4, "0")}`;
    db.state.friendships.set(`${owner}->alice`, { owner, friend: "alice" });
  }
  // 1,000 outgoing friends from alice (at the cap!)
  for (let i = 0; i < 1000; i++) {
    const friend = `out_${String(i).padStart(4, "0")}`;
    db.state.friendships.set(`alice->${friend}`, { owner: "alice", friend });
  }

  const incomingFn = loadEdgeFunction("supabase/functions/my-incoming-friends/index.ts", { db }).handler;
  const addFn = loadEdgeFunction("supabase/functions/friend-add/index.ts", { db }).handler;
  const deleteFn = loadEdgeFunction("supabase/functions/account-delete/index.ts", { db }).handler;

  // Incoming returns ALL 1,250 rows (not truncated at 1,000!) and ignores ?handle=other
  const incRes = await (await incomingFn(new Request("https://x/my-incoming-friends?handle=other", {
    headers: { Authorization: `Bearer ${aliceTok}` },
  }))).json();
  assert.equal(incRes.handle, "alice");
  assert.equal(incRes.count, 1250);

  // Re-adding existing friend succeeds at the 1,000 cap
  const readd = await addFn(new Request("https://x/friend-add", {
    method: "POST",
    headers: { Authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
    body: JSON.stringify({ friend: "out_0000" }),
  }));
  assert.equal(readd.status, 200);
  assert.equal((await readd.json()).added, false);

  // Adding a 1,001st NEW friend fails with 400
  const overCap = await addFn(new Request("https://x/friend-add", {
    method: "POST",
    headers: { Authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
    body: JSON.stringify({ friend: "brand_new_user" }),
  }));
  assert.equal(overCap.status, 400);

  // List reload failure after write still returns 200 with listRefreshFailed: true
  db.state.failListSelect = true;
  const partialOk = await addFn(new Request("https://x/friend-add", {
    method: "POST",
    headers: { Authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
    body: JSON.stringify({ friend: "out_0001" }),
  }));
  assert.equal(partialOk.status, 200);
  assert.equal((await partialOk.json()).listRefreshFailed, true);
  db.state.failListSelect = false;

  // Account deletion wipes user, sessions, AND all incoming+outgoing rows
  const del = await deleteFn(new Request("https://x/account-delete", {
    method: "POST",
    headers: { Authorization: `Bearer ${aliceTok}` },
  }));
  assert.equal(del.status, 200);
  assert.equal(db.state.users.has("alice"), false);
  assert.equal(db.state.sessions.size, 0);
  assert.equal(db.state.friendships.size, 0);
});

test("real validation.ts: proxy-safe IP and streaming 64 KB body limit", async () => {
  const { exports: v } = loadEdgeFunction("supabase/functions/_shared/validation.ts", { db: createFakeDb() });

  const spoofedReq = new Request("https://x/", {
    headers: {
      "cf-connecting-ip": "9.9.9.9",
      "x-forwarded-for": "1.2.3.4, 5.6.7.8",
    },
  });
  assert.equal(v.getClientIp(spoofedReq), "9.9.9.9");

  const xffOnly = new Request("https://x/", {
    headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
  });
  assert.equal(v.getClientIp(xffOnly), "5.6.7.8");

  // Streaming body larger than 64 KB without content-length header is aborted & rejected
  const hugeStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(70 * 1024).fill(65));
      controller.close();
    },
  });
  const hugeReq = new Request("https://x/", { method: "POST", body: hugeStream, duplex: "half" });
  assert.equal(await v.readJsonBody(hugeReq), null);
});

test("real verify-start: strangers from other IPs cannot lock a handle out (handle+IP limit, no 5-active cap)", async () => {
  const db = createFakeDb();
  const profiles = {
    target: { handle: "target", organization: "", registrationTimeSeconds: 2000 },
    other: { handle: "other", organization: "", registrationTimeSeconds: 2000 },
  };
  const startFn = loadEdgeFunction("supabase/functions/verify-start/index.ts", {
    db,
    mockFetch: makeCfFetch(profiles),
  }).handler;

  // 7 different strangers from distinct IPs start challenges for "target" -> ALL succeed!
  for (let i = 1; i <= 7; i++) {
    const res = await startFn(new Request("https://x/verify-start", {
      method: "POST",
      headers: { "cf-connecting-ip": `198.51.100.${i}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "target" }),
    }));
    assert.equal(res.status, 200, `Stranger #${i} must not trigger global per-handle lockout`);
  }

  // Real user on their own IP can still start up to 5 challenges for "target", then 6th returns 429
  for (let i = 1; i <= 5; i++) {
    const res = await startFn(new Request("https://x/verify-start", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.10", "content-type": "application/json" },
      body: JSON.stringify({ handle: "target" }),
    }));
    assert.equal(res.status, 200);
  }
  const sixth = await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.10", "content-type": "application/json" },
    body: JSON.stringify({ handle: "target" }),
  }));
  assert.equal(sixth.status, 429);

  // Blocked IP hitting IP limit (10/10min) does not burn another IP's handle+IP quota
  for (let i = 0; i < 5; i++) {
    await startFn(new Request("https://x/verify-start", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.10", "content-type": "application/json" },
      body: JSON.stringify({ handle: "other" }),
    }));
  }
  const otherIp = await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "203.0.113.99", "content-type": "application/json" },
    body: JSON.stringify({ handle: "target" }),
  }));
  assert.equal(otherIp.status, 200);
});

test("real verify-finish & _shared/auth.ts: pre-reg friendship cleanup, non-null reg time preserved, stale session invalidated", async () => {
  const db = createFakeDb();
  const regSec = Math.floor(Date.UTC(2025, 0, 1) / 1000);
  const profiles = {
    reused: { handle: "reused", organization: "", registrationTimeSeconds: regSec },
  };
  let cfShouldFail = false;
  const cfFetch = async (url) => {
    if (cfShouldFail) throw new Error("CF down");
    return makeCfFetch(profiles)(url);
  };

  const startFn = loadEdgeFunction("supabase/functions/verify-start/index.ts", { db, mockFetch: cfFetch }).handler;
  const finishFn = loadEdgeFunction("supabase/functions/verify-finish/index.ts", { db, mockFetch: cfFetch }).handler;
  const incomingFn = loadEdgeFunction("supabase/functions/my-incoming-friends/index.ts", { db, mockFetch: cfFetch }).handler;

  // No earlier users row for "reused", but two incoming friendships exist:
  db.state.friendships.set("old_fan->reused", {
    owner: "old_fan",
    friend: "reused",
    created_at: new Date((regSec - 86400) * 1000).toISOString(),
  });
  db.state.friendships.set("new_fan->reused", {
    owner: "new_fan",
    friend: "reused",
    created_at: new Date((regSec + 86400) * 1000).toISOString(),
  });

  // First verification deletes pre-registration friendship even with NO earlier user row
  const s1 = await (await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.1.0.1", "content-type": "application/json" },
    body: JSON.stringify({ handle: "reused" }),
  }))).json();
  profiles.reused.organization = s1.code;
  const f1 = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.1.0.1", "content-type": "application/json" },
    body: JSON.stringify({ handle: "reused", code: s1.code, challengeSecret: s1.challengeSecret }),
  }));
  assert.equal(f1.status, 200);
  const tok1 = (await f1.json()).token;
  assert.equal(db.state.friendships.has("old_fan->reused"), false);
  assert.equal(db.state.friendships.has("new_fan->reused"), true);
  assert.equal(db.state.users.get("reused").registration_time_seconds, regSec);

  // Re-verifying when CF omits registrationTimeSeconds MUST NOT overwrite stored reg time with null
  delete profiles.reused.registrationTimeSeconds;
  const s2 = await (await startFn(new Request("https://x/verify-start", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.1.0.2", "content-type": "application/json" },
    body: JSON.stringify({ handle: "reused" }),
  }))).json();
  profiles.reused.organization = s2.code;
  const f2 = await finishFn(new Request("https://x/verify-finish", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.1.0.2", "content-type": "application/json" },
    body: JSON.stringify({ handle: "reused", code: s2.code, challengeSecret: s2.challengeSecret }),
  }));
  assert.equal(f2.status, 200);
  assert.equal(db.state.users.get("reused").registration_time_seconds, regSec);

  // Make reg_checked_at stale (>24h ago)
  const u = db.state.users.get("reused");
  u.reg_checked_at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  db.state.users.set("reused", u);

  // Transient CF outage during stale check MUST NOT invalidate the valid session
  cfShouldFail = true;
  const outageRes = await incomingFn(new Request("https://x/my-incoming-friends", {
    headers: { Authorization: `Bearer ${tok1}` },
  }));
  assert.equal(outageRes.status, 200);
  cfShouldFail = false;

  // Once CF returns a NEW registrationTimeSeconds, old owner's session MUST return 401 and wipe data
  profiles.reused.registrationTimeSeconds = regSec + 100000;
  const reusedRes = await incomingFn(new Request("https://x/my-incoming-friends", {
    headers: { Authorization: `Bearer ${tok1}` },
  }));
  assert.equal(reusedRes.status, 401);
  assert.equal(db.state.sessions.size, 0);
  assert.equal(db.state.friendships.has("new_fan->reused"), false);
  assert.equal(db.state.users.get("reused").registration_time_seconds, regSec + 100000);
});
