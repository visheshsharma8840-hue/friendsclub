# Store Listing & Reviewer Guide (Firefox AMO & Chrome Web Store)

This document contains ready-to-paste copy and justifications for publishing **Friend'sClub** on **Mozilla Add-ons (AMO)** first and the **Chrome Web Store (CWS)** afterward.

## Extension Summary

- **Name:** Friend'sClub
- **Short Summary (≤ 132 chars):**
  Explicitly sync your Codeforces friends list and privately see who added you on your own profile. Owner-only server-side privacy.
- **Category:** Productivity / Developer Tools / Social
- **Manifest Version:** V3 (cross-browser Firefox & Chrome build)

## Full Store Description

Friend'sClub brings a private, owner-only friend graph to Codeforces while keeping Codeforces' native yellow star workflow intact.

### Features
- **Explicit `/friends` Sync (No Silent Scraping):** Click **Sync my CF Friends** in the popup to open `codeforces.com/friends`, review the clear one-line consent notice, and click **Sync Friends Now** to upload your friends list atomically (including paginated pages).
- **"See who" Trigger on Your Own Profile:** Next to Codeforces' native `Friend of: N users`, click **See who** to toggle your private **People who added you** panel showing **`X of N identified through this extension`**.
- **Owner-Only Privacy:** Other visitors never see your incoming list or the **See who** trigger. Even manual API spoofing fails because the server strictly derives the target handle from your verified Bearer token hash.
- **Challenge-Response Verification:** Prove you own your Codeforces handle by temporarily placing a random, single-use, 10-minute code in your profile's Organization or First Name field. Verified via the official Codeforces Public API.
- **Optional Star-Click Sync:** Only after you explicitly consent and sync at least once while verified, clicking Codeforces' native yellow star mirrors adds/removes automatically.
- **Privacy & Security First:** Minimal permissions (`storage` only), SHA-256 hashed session tokens, `verified_at` enforcement, non-revoking `verify-start`, instant server-side revocation on logout, Row Level Security on PostgreSQL, atomic `sync_user_friends` RPC, and safe DOM rendering (`textContent` / `createEl` only).

## Permission Justifications

### `storage`
Used to store:
- The user's synced outgoing friend list when running in Local Mode.
- The user's opaque session token, verified Codeforces handle, and last-synced metadata/consent timestamp.
- Short-lived caches of outgoing and incoming friend lists to minimize API requests.
All session data, sync metadata, and incoming caches are wiped immediately on logout.

*(Note: The extension intentionally does **not** request `tabs`, `cookies`, `scripting`, or `<all_urls>`.)*

### Host Permission: `https://*.supabase.co/*`
Used exclusively by the background script to communicate with the extension's Supabase Edge Functions (`verify-start`, `verify-finish`, `logout`, `friends-sync`, `friend-add`, `friend-remove`, `my-friends`, `my-incoming-friends`).

### Content Script Matches
- `https://codeforces.com/profile/*` and `https://www.codeforces.com/profile/*`: injects the compact **See who** button next to `Friend of: N users` on the user's own profile (UI hint only; server enforces ownership), toggles the private **People who added you** panel, and (only after explicit sync consent) mirrors clicks on Codeforces' native friend star icon.
- `https://codeforces.com/friends*` and `https://www.codeforces.com/friends*`: injects the consent notice banner and **Sync Friends Now** button. **Never** reads or uploads the list automatically on page load.

### Firefox `data_collection_permissions`
Declared in `manifests/manifest.firefox.json`:
```json
"data_collection_permissions": {
  "required": [
    "authenticationInfo",
    "personallyIdentifyingInfo",
    "websiteContent"
  ]
}
```
- `authenticationInfo`: opaque Bearer session token (`Authorization: Bearer cfg_...`) used to authenticate requests (stored only as a SHA-256 hash on the server).
- `personallyIdentifyingInfo`: the user's Codeforces handle (online identifier) and temporary IP rate-limit bucket used solely for abuse prevention.
- `websiteContent`: friend handles read from the Codeforces `/friends` table DOM (and profile handle on native star clicks after consent) when the user explicitly clicks **Sync Friends Now**.
- Before syncing, both the popup and the `/friends` banner display: *"Your Codeforces friends list will be uploaded so those users can see you added them if they verify their account."*
- No passwords, cookies, emails, real names, browsing history, or analytics are collected.

## Source Code & Build Reproducibility (AMO Requirement)

This extension uses **plain, readable, unminified JavaScript, HTML, and CSS** — no bundler, transpiler, or minifier is used.

```bash
npm run build:firefox   # Outputs dist/firefox/
npm run build:chrome    # Outputs dist/chrome/
npm run validate        # Verifies manifests and static safety rules
npm test                # Runs unit & security contract tests
```

## Reviewer Notes

- **No silent scraping:** Visiting `https://codeforces.com/friends` only displays a banner with a consent notice and button; zero network uploads happen until the user explicitly clicks **Sync Friends Now**.
- **No obfuscation or remote code:** Every script runs locally from the extension package. `content_security_policy.extension_pages` restricts scripts to `'self'`.
- **Safe DOM handling:** All dynamic strings are rendered with `textContent` / `createEl()` — never `innerHTML`, `outerHTML`, or `eval`.
- **Privacy enforcement:** `GET /my-incoming-friends` ignores all URL parameters and request bodies, deriving the target handle strictly from the verified Bearer token hash (`verified_at IS NOT NULL`) in PostgreSQL.
- **Non-disruptive verification:** `POST /verify-start` never revokes or rotates an existing active session token; only `POST /verify-finish` issues a new token after the live Codeforces API check passes.

## Pre-Submission Packaging Checklist

1. Set your real production `SUPABASE_URL` and public `SUPABASE_ANON_KEY` in `src/lib/config.js` (never include any secret server key).
2. Update `browser_specific_settings.gecko.id` in `manifests/manifest.firefox.json` if using your own domain.
3. Run:
   ```bash
   npm run build
   npm run validate
   npm test
   ```
4. Zip the **contents** of `dist/firefox/` (so `manifest.json` is at the zip root) and upload to https://addons.mozilla.org/developers/.
5. Later, zip the **contents** of `dist/chrome/` and upload to the Chrome Web Store Developer Dashboard.
6. Host `PRIVACY_POLICY.md` at a public URL and paste that link into both store listings.
