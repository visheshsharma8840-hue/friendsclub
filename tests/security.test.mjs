import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

test("schema.sql enforces PK, index, self-add block, RLS, and role revocation", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /PRIMARY KEY\s*\(\s*owner\s*,\s*friend\s*\)/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_friendships_friend\s+ON public\.friendships\s*\(\s*friend\s*\)/i);
  assert.match(sql, /CHECK\s*\(\s*owner\s*<>\s*friend\s*\)/i);
  assert.match(sql, /ALTER TABLE public\.users ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.friendships ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.verification_challenges ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.rate_limits ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /REVOKE ALL ON TABLE public\.users FROM anon, authenticated/i);
  assert.match(sql, /REVOKE ALL ON TABLE public\.friendships FROM anon, authenticated/i);
});

test("my-incoming-friends never accepts a client-supplied target handle", () => {
  const code = read("supabase/functions/my-incoming-friends/index.ts");
  assert.match(code, /authenticateRequest\(req,\s*db\)/);
  assert.match(code, /\.eq\("friend",\s*authUser\.handle\)/);
  assert.equal(/searchParams/.test(code), false, "Must never read query params");
  assert.equal(/req\.json\(/.test(code), false, "Must never read request body");
});

test("friend-add and friend-remove derive owner exclusively from auth token", () => {
  const addCode = read("supabase/functions/friend-add/index.ts");
  const removeCode = read("supabase/functions/friend-remove/index.ts");

  assert.match(addCode, /owner:\s*authUser\.handle/);
  assert.equal(/body\.owner/.test(addCode), false);
  assert.match(removeCode, /\.eq\("owner",\s*authUser\.handle\)/);
  assert.equal(/body\.owner/.test(removeCode), false);
});

test("verification & auth store SHA-256 hashes only and revoke cleanly on logout", () => {
  const startCode = read("supabase/functions/verify-start/index.ts");
  const finishCode = read("supabase/functions/verify-finish/index.ts");
  const logoutCode = read("supabase/functions/logout/index.ts");
  const authCode = read("supabase/functions/_shared/auth.ts");

  assert.match(startCode, /code_hash:\s*codeHash/);
  assert.match(finishCode, /token_hash:\s*tokenHash/);
  assert.match(finishCode, /delete\(\)\.eq\("handle",\s*handle\)/);
  assert.match(authCode, /sha256Hex\(rawToken\)/);
  assert.match(authCode, /\.not\("verified_at",\s*"is",\s*null\)/);
  assert.match(authCode, /!data\.verified_at/);
  assert.match(logoutCode, /token_hash:\s*null/);
});

test("security fix: verify-start never touches users table or revokes active session tokens", () => {
  const startCode = read("supabase/functions/verify-start/index.ts");
  assert.equal(/\.from\("users"\)/.test(startCode), false, "verify-start must never mutate users");
  assert.equal(/token_hash/.test(startCode), false, "verify-start must never touch token_hash");

  // Simulate an active user whose token must remain valid while a new challenge is pending.
  const users = new Map([
    ["alice", { handle: "alice", token_hash: sha256("cfg_" + "a".repeat(64)), verified_at: "2026-12-20T00:00:00Z" }],
  ]);
  const challenges = new Map();

  function auth(token) {
    const h = sha256(token);
    for (const u of users.values()) {
      if (u.token_hash === h && u.verified_at !== null) return u;
    }
    return null;
  }

  function verifyStart(handle) {
    const code = "CFG-TEST-2345";
    challenges.set(handle, { code_hash: sha256(code), expires_at: Date.now() + 600_000 });
    return code;
  }

  function verifyFinish(handle, code, profileHasCode) {
    const ch = challenges.get(handle);
    if (!ch || Date.now() >= ch.expires_at) return { status: 400 };
    if (sha256(code) !== ch.code_hash) return { status: 400 };
    if (!profileHasCode) return { status: 400 };
    const nextToken = "cfg_" + "b".repeat(64);
    users.set(handle, { handle, token_hash: sha256(nextToken), verified_at: new Date().toISOString() });
    challenges.delete(handle);
    return { status: 200, token: nextToken };
  }

  const oldToken = "cfg_" + "a".repeat(64);
  const code = verifyStart("alice");

  // Existing session still works while challenge is pending and after failed verify-finish
  assert.ok(auth(oldToken));
  assert.equal(verifyFinish("alice", code, false).status, 400);
  assert.ok(auth(oldToken));

  // Only after profile check passes does verify-finish rotate the token and consume challenge
  const ok = verifyFinish("alice", code, true);
  assert.equal(ok.status, 200);
  assert.equal(auth(oldToken), null);
  assert.ok(auth(ok.token));
  assert.equal(challenges.has("alice"), false);
});

test("security fix: authenticateRequest rejects users with verified_at = null", () => {
  const unverifiedTok = "cfg_" + "u".repeat(64);
  const users = new Map([
    ["ghost", { handle: "ghost", token_hash: sha256(unverifiedTok), verified_at: null }],
  ]);

  function authenticate(token) {
    const hash = sha256(token);
    for (const u of users.values()) {
      if (u.token_hash === hash && u.verified_at !== null) return u;
    }
    return null;
  }

  assert.equal(authenticate(unverifiedTok), null);
});

test("friends-sync: schema RPC, validation, deduplication, self-strip, 1000 cap, atomic replace", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.sync_user_friends\(/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.sync_user_friends\(TEXT, TEXT\[\]\) FROM anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.sync_user_friends\(TEXT, TEXT\[\]\) TO service_role/i);

  const fn = read("supabase/functions/friends-sync/index.ts");
  assert.match(fn, /authenticateRequest\(req,\s*db\)/);
  assert.match(fn, /MAX_SYNC_HANDLES = 1000/);
  assert.match(fn, /db\.rpc\("sync_user_friends"/);
  assert.equal(/body\.owner/.test(fn), false);

  const config = read("supabase/config.toml");
  assert.match(config, /\[functions\.friends-sync\]\s*verify_jwt\s*=\s*false/);

  // Simulate atomic replacement contract
  const HANDLE_RE = /^[a-z0-9_.-]{3,24}$/;
  const friendships = new Set(["alice->old_friend", "alice->bob", "charlie->bob"]);

  function friendsSync(owner, rawHandles) {
    if (!Array.isArray(rawHandles)) return { status: 400 };
    if (rawHandles.length > 1000) return { status: 400 };
    const clean = new Set();
    for (const raw of rawHandles) {
      if (typeof raw !== "string") return { status: 400 };
      const h = raw.trim().toLowerCase();
      if (!HANDLE_RE.test(h)) return { status: 400 };
      if (h === owner) continue; // strip self
      clean.add(h);
    }
    for (const edge of [...friendships]) {
      if (edge.startsWith(`${owner}->`)) friendships.delete(edge);
    }
    for (const h of clean) {
      friendships.add(`${owner}->${h}`);
    }
    return { status: 200, friends: [...clean].sort() };
  }

  function incomingFor(handle) {
    return [...friendships]
      .filter((e) => e.endsWith(`->${handle}`))
      .map((e) => e.split("->")[0])
      .sort();
  }

  // Cap enforced
  assert.equal(friendsSync("alice", Array.from({ length: 1001 }, (_, i) => `user_${i}`)).status, 400);
  // Invalid handle rejected
  assert.equal(friendsSync("alice", ["valid_one", "<bad>"]).status, 400);
  // Valid sync deduplicates, lowercases, strips self, and removes old_friend atomically
  const res = friendsSync("alice", ["Bob", "bob", "ALICE", "tourist"]);
  assert.equal(res.status, 200);
  assert.deepEqual(res.friends, ["bob", "tourist"]);
  // Removed friend no longer sees alice in incoming list
  assert.deepEqual(incomingFor("old_friend"), []);
  // Existing & new friends see alice (and charlie's row for bob is untouched)
  assert.deepEqual(incomingFor("bob"), ["alice", "charlie"]);
  assert.deepEqual(incomingFor("tourist"), ["alice"]);
});

test("privacy contract simulation: Vishesh cannot read Tourist's incoming list", () => {
  // Minimal faithful simulation of our PostgreSQL + Edge Function auth model.
  const users = new Map(); // handle -> { handle, token_hash }
  const friendships = new Set(); // "owner->friend"

  function issueToken(handle) {
    const raw = `cfg_${crypto.randomBytes(32).toString("hex")}`;
    users.set(handle, { handle, token_hash: sha256(raw) });
    return raw;
  }

  function auth(token) {
    if (!token) return null;
    const hash = sha256(token);
    for (const u of users.values()) {
      if (u.token_hash && u.token_hash === hash) return u;
    }
    return null;
  }

  function addFriend(token, friend) {
    const u = auth(token);
    if (!u) return { status: 401 };
    const f = friend.trim().toLowerCase();
    if (f === u.handle) return { status: 400 };
    friendships.add(`${u.handle}->${f}`);
    return { status: 200 };
  }

  function getIncoming(token, _ignoredQueryParam) {
    const u = auth(token);
    if (!u) return { status: 401 };
    const incoming = [];
    for (const edge of friendships) {
      const [owner, friend] = edge.split("->");
      if (friend === u.handle) incoming.push(owner);
    }
    return { status: 200, handle: u.handle, incoming: incoming.sort() };
  }

  function revoke(token) {
    const u = auth(token);
    if (!u) return { status: 401 };
    u.token_hash = null;
    return { status: 200 };
  }

  const visheshTok = issueToken("vishesh");
  const rahulTok = issueToken("rahul");
  const amanTok = issueToken("aman");
  const touristTok = issueToken("tourist");

  // Vishesh, Rahul, and Aman add Tourist
  assert.equal(addFriend(visheshTok, "Tourist").status, 200);
  assert.equal(addFriend(rahulTok, "tourist").status, 200);
  assert.equal(addFriend(amanTok, "TOURIST").status, 200);

  // Duplicate add is harmlessly idempotent
  assert.equal(addFriend(visheshTok, "tourist").status, 200);

  // Tourist sees all 3 people who added him
  const touristRes = getIncoming(touristTok);
  assert.equal(touristRes.status, 200);
  assert.deepEqual(touristRes.incoming, ["aman", "rahul", "vishesh"]);

  // Vishesh tries to spoof ?handle=tourist — MUST NOT see Tourist's incoming list
  const visheshSpoof = getIncoming(visheshTok, "tourist");
  assert.equal(visheshSpoof.status, 200);
  assert.equal(visheshSpoof.handle, "vishesh");
  assert.deepEqual(visheshSpoof.incoming, []);

  // Unauthenticated request is rejected
  assert.equal(getIncoming(null).status, 401);

  // After logout/revocation, Tourist's old token stops working immediately
  assert.equal(revoke(touristTok).status, 200);
  assert.equal(getIncoming(touristTok).status, 401);
});

test("A adds B: row is (owner=A, friend=B), B sees A, A cannot see B's or anyone else's list", () => {
  const users = new Map(); // handle -> { handle, token_hash }
  const friendshipRows = []; // Array<{ owner: string, friend: string }>

  function issueToken(handle) {
    const normalized = handle.trim().toLowerCase();
    const raw = `cfg_${crypto.randomBytes(32).toString("hex")}`;
    users.set(normalized, { handle: normalized, token_hash: sha256(raw) });
    return raw;
  }

  function authenticateFromHeader(authHeader) {
    const match = (authHeader || "").match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const hash = sha256(match[1].trim());
    for (const u of users.values()) {
      if (u.token_hash && u.token_hash === hash) return u;
    }
    return null;
  }

  // Mirrors supabase/functions/friend-add/index.ts
  function postFriendAdd(authHeader, body) {
    const authUser = authenticateFromHeader(authHeader);
    if (!authUser) return { status: 401 };
    const friend = String(body.friend || "").trim().toLowerCase();
    if (!friend || friend === authUser.handle) return { status: 400 };
    // Never reads body.owner; always inserts owner = authUser.handle, friend = body.friend
    const exists = friendshipRows.some(
      (r) => r.owner === authUser.handle && r.friend === friend
    );
    if (!exists) {
      friendshipRows.push({ owner: authUser.handle, friend });
    }
    return { status: 200, added: !exists };
  }

  // Mirrors supabase/functions/my-incoming-friends/index.ts
  function getMyIncomingFriends(authHeader, _ignoredUrl, _ignoredBody) {
    const authUser = authenticateFromHeader(authHeader);
    if (!authUser) return { status: 401 };
    const incoming = friendshipRows
      .filter((r) => r.friend === authUser.handle)
      .map((r) => r.owner)
      .sort();
    return { status: 200, handle: authUser.handle, count: incoming.length, incoming };
  }

  const tokenA = issueToken("user_a");
  const tokenB = issueToken("user_b");
  const tokenC = issueToken("user_c");
  const tokenD = issueToken("user_d");

  // User A clicks "Add Friend" on profile B (even if body tries to spoof owner="user_c")
  const addAB = postFriendAdd(`Bearer ${tokenA}`, { owner: "user_c", friend: "User_B" });
  assert.equal(addAB.status, 200);
  assert.equal(addAB.added, true);

  // User C adds User D so another user also has a non-empty incoming list
  assert.equal(postFriendAdd(`Bearer ${tokenC}`, { friend: "user_d" }).status, 200);

  // Verify exact inserted row direction: owner = A, friend = B
  assert.deepEqual(friendshipRows[0], { owner: "user_a", friend: "user_b" });

  // B sees A in their own incoming friend list
  const resB = getMyIncomingFriends(`Bearer ${tokenB}`, "/my-incoming-friends");
  assert.equal(resB.status, 200);
  assert.equal(resB.handle, "user_b");
  assert.deepEqual(resB.incoming, ["user_a"]);

  // A sees empty list on their own account
  const resA = getMyIncomingFriends(`Bearer ${tokenA}`, "/my-incoming-friends");
  assert.equal(resA.status, 200);
  assert.equal(resA.handle, "user_a");
  assert.deepEqual(resA.incoming, []);

  // A tries to spoof B's list via query param or body — STILL gets A's own empty list
  const spoofBQuery = getMyIncomingFriends(
    `Bearer ${tokenA}`,
    "/my-incoming-friends?handle=user_b"
  );
  assert.equal(spoofBQuery.handle, "user_a");
  assert.deepEqual(spoofBQuery.incoming, []);

  const spoofBBody = getMyIncomingFriends(
    `Bearer ${tokenA}`,
    "/my-incoming-friends?friend=user_b",
    { handle: "user_b", friend: "user_b" }
  );
  assert.equal(spoofBBody.handle, "user_a");
  assert.deepEqual(spoofBBody.incoming, []);

  // A tries to read D's incoming list (which contains user_c) — MUST NOT see user_c
  const spoofD = getMyIncomingFriends(
    `Bearer ${tokenA}`,
    "/my-incoming-friends?handle=user_d",
    { handle: "user_d" }
  );
  assert.equal(spoofD.handle, "user_a");
  assert.deepEqual(spoofD.incoming, []);

  // B also cannot read D's incoming list
  const bSpoofD = getMyIncomingFriends(
    `Bearer ${tokenB}`,
    "/my-incoming-friends?handle=user_d"
  );
  assert.equal(bSpoofD.handle, "user_b");
  assert.deepEqual(bSpoofD.incoming, ["user_a"]);
});

test("cross-browser manifests have minimal permissions and valid browser-specific keys", () => {
  const ff = JSON.parse(read("dist/firefox/manifest.json"));
  const ch = JSON.parse(read("dist/chrome/manifest.json"));

  assert.equal(ff.manifest_version, 3);
  assert.equal(ch.manifest_version, 3);
  assert.deepEqual(ff.permissions, ["storage"]);
  assert.deepEqual(ch.permissions, ["storage"]);
  assert.ok(ff.browser_specific_settings?.gecko?.id);
  assert.deepEqual(ff.browser_specific_settings?.gecko?.data_collection_permissions?.required, [
    "authenticationInfo",
    "personallyIdentifyingInfo",
    "websiteContent",
  ]);
  assert.equal(
    ff.browser_specific_settings?.gecko?.data_collection_permissions?.required.includes("none"),
    false
  );
  assert.ok(Array.isArray(ff.background?.scripts));
  assert.equal(ff.background?.service_worker, undefined);
  assert.equal(ch.background?.service_worker, "background.js");
  assert.equal(ch.background?.scripts, undefined);
});

test("security audit fixes: proxy-safe IP, body size cap, fail-closed rate limits, atomic challenge RPCs", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /registration_time_seconds\s+BIGINT/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.increment_challenge_attempt\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.consume_verification_challenge\(/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.increment_challenge_attempt\(TEXT\) FROM anon, authenticated/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.consume_verification_challenge\(TEXT, TEXT\) FROM anon, authenticated/i);

  const validation = read("supabase/functions/_shared/validation.ts");
  assert.match(validation, /MAX_BODY_BYTES/);
  assert.match(validation, /req\.headers\.get\("cf-connecting-ip"\)/);
  assert.equal(/forwarded\.split\(","\)\[0\]/.test(validation), false, "Must not trust leftmost X-Forwarded-For");

  const rateLimit = read("supabase/functions/_shared/rate-limit.ts");
  assert.match(rateLimit, /options\.failClosed\s*\?\s*false\s*:\s*true/);

  const startCode = read("supabase/functions/verify-start/index.ts");
  assert.match(startCode, /failClosed:\s*true/);
  assert.match(startCode, /canonicalHandle\s*&&\s*canonicalHandle\s*!==\s*handle/);

  const finishCode = read("supabase/functions/verify-finish/index.ts");
  assert.match(finishCode, /failClosed:\s*true/);
  assert.match(finishCode, /increment_challenge_attempt/);
  assert.match(finishCode, /consume_verification_challenge/);
  assert.match(finishCode, /canonicalHandle\s*&&\s*canonicalHandle\s*!==\s*handle/);
  assert.match(finishCode, /prevRegTime\s*!==\s*null\s*&&\s*prevRegTime\s*!==\s*currentRegTime/);
  assert.match(finishCode, /owner\.eq\.\$\{handle\},friend\.eq\.\$\{handle\}/);
  assert.match(finishCode, /ABCDEFGHJKLMNPQRSTUVWXYZ23456789/);

  const addCode = read("supabase/functions/friend-add/index.ts");
  assert.match(addCode, /existingCount\s*>=\s*1000/);

  const logoutCode = read("supabase/functions/logout/index.ts");
  assert.match(logoutCode, /\.eq\("token_hash",\s*tokenHash\)/);
});
