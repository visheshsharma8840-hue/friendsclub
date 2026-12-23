import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

test("schema.sql enforces PK, index, self-add block, advisory locks, sessions, RLS, and RPC lockdown", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.sessions/i);
  assert.match(sql, /PRIMARY KEY\s*\(\s*owner\s*,\s*friend\s*\)/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_friendships_friend\s+ON public\.friendships\s*\(\s*friend\s*\)/i);
  assert.match(sql, /CHECK\s*\(\s*owner\s*<>\s*friend\s*\)/i);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.add_user_friend\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.reset_user_for_reregistration\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.delete_user_account\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.consume_verification_challenge\(/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.increment_challenge_attempt\(/i);
  assert.match(sql, /ALTER TABLE public\.sessions ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.users ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.friendships ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.verification_challenges ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.rate_limits ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /REVOKE ALL ON TABLE public\.sessions FROM anon, authenticated/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.delete_user_account\(TEXT\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.reset_user_for_reregistration\(TEXT, BIGINT\) FROM PUBLIC, anon, authenticated/i);
});

test("supabase-js is pinned to an exact version and config.toml lists every Edge Function", () => {
  const dbTs = read("supabase/functions/_shared/db.ts");
  assert.match(dbTs, /npm:@supabase\/supabase-js@\d+\.\d+\.\d+/);

  const toml = read("supabase/config.toml");
  for (const fn of [
    "verify-start",
    "verify-finish",
    "logout",
    "account-delete",
    "friend-add",
    "friend-remove",
    "friends-sync",
    "my-friends",
    "my-incoming-friends",
  ]) {
    assert.match(toml, new RegExp(`\\[functions\\.${fn}\\]\\s*verify_jwt\\s*=\\s*false`));
  }
});

test("validate.mjs blocks sb_secret_ keys and hardcoded JWTs", () => {
  const validator = read("scripts/validate.mjs");
  assert.match(validator, /sb_secret_/);
  assert.match(validator, /eyJhbGci/);
});

test("content.js enforces trusted star clicks, valid DOM placement, and capped retries", () => {
  const content = read("src/content.js");
  assert.match(content, /event\.isTrusted/);
  assert.match(content, /parentTag === "UL" \|\| parentTag === "OL"/);
  assert.match(content, /MAX_INIT_RETRIES = 3/);
  assert.match(content, /incomingRequestSeq/);
  assert.match(content, /activeStarContext/);
  assert.match(content, /incompletePagination/);
  assert.match(content, /pendingEmptySyncConfirm/);
  assert.equal(content.includes("+ Add Friend"), false);
});

test("cross-browser manifests pin exact Supabase host, minimal permissions, and valid AMO declarations", () => {
  const ff = JSON.parse(read("dist/firefox/manifest.json"));
  const ch = JSON.parse(read("dist/chrome/manifest.json"));

  assert.equal(ff.manifest_version, 3);
  assert.equal(ch.manifest_version, 3);
  assert.deepEqual(ff.permissions, ["storage"]);
  assert.deepEqual(ch.permissions, ["storage"]);
  assert.deepEqual(ff.host_permissions, ["https://wpwvdfoksqtpwbryvfjk.supabase.co/*"]);
  assert.deepEqual(ch.host_permissions, ["https://wpwvdfoksqtpwbryvfjk.supabase.co/*"]);
  assert.equal(ff.browser_specific_settings?.gecko?.strict_min_version, "142.0");
  assert.deepEqual(ff.browser_specific_settings?.gecko?.data_collection_permissions?.required, [
    "authenticationInfo",
    "personallyIdentifyingInfo",
    "websiteContent",
  ]);
  assert.ok(Array.isArray(ff.background?.scripts));
  assert.equal(ff.background?.service_worker, undefined);
  assert.equal(ch.background?.service_worker, "background.js");
  assert.equal(ch.background?.scripts, undefined);
});

test("my-incoming-friends never reads query params or body", () => {
  const code = read("supabase/functions/my-incoming-friends/index.ts");
  assert.match(code, /\.eq\("friend",\s*authUser\.handle\)/);
  assert.equal(/searchParams/.test(code), false);
  assert.equal(/req\.json\(/.test(code), false);
});

test("verify-start never touches users or sessions tables", () => {
  const startCode = read("supabase/functions/verify-start/index.ts");
  assert.equal(/\.from\("users"\)/.test(startCode), false);
  assert.equal(/\.from\("sessions"\)/.test(startCode), false);
});

test("verify-finish avoids .or() string interpolation for dotted handles", () => {
  const finishCode = read("supabase/functions/verify-finish/index.ts");
  assert.equal(/\.or\(/.test(finishCode), false, "Must use parameterized reset_user_for_reregistration RPC");
  assert.match(finishCode, /reset_user_for_reregistration/);
});
