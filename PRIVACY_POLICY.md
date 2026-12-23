# Privacy Policy — Friend'sClub

**Effective Date:** December 24, 2026

Friend'sClub is a cross-browser extension for Codeforces that lets you explicitly sync your real Codeforces `/friends` list and privately see who has added you on your own profile page.

## 1. Data We Collect

When you use **Local Mode** (without connecting a backend), **no data leaves your browser**. Your synced friend list is stored locally in browser extension storage.

When you use **Cloud Mode** (after verifying your Codeforces handle), we process only the minimum data needed for the extension to function:

- **Your verified Codeforces handle** (normalized to lowercase — an online account identifier) and your public **`registrationTimeSeconds`** from the Codeforces API (used solely to detect if a released handle is later re-registered by a different account).
- **SHA-256 hashes of your session tokens** in `public.sessions` (each browser gets its own session expiring after **30 days**; plaintext tokens are never stored in our database).
- **Friend handles read from Codeforces pages (`websiteContent`)** when you explicitly click **Sync Friends Now** on `https://codeforces.com/friends` (and, only after you have explicitly completed a Cloud Mode sync for that verified handle, subsequent trusted clicks on Codeforces' native yellow friend star icon).
  - **Important limitation:** Codeforces' public API does **not** expose a user's private `/friends` list, so the server cannot independently verify that a synced handle is starred on Codeforces. Outgoing friendships are user-asserted, while incoming lists remain strictly owner-only.
- **Short-lived verification challenges** (hashed code, hashed caller-bound secret, expiry timestamp, and attempt counter; deleted immediately on completion or pruned automatically).
- **Temporary rate-limit counters** (edge-proxy IP address or handle bucket + request count, used solely to prevent abuse and pruned automatically).

We do **not**:
- Scrape your Codeforces friends list silently in the background.
- Collect passwords or Codeforces cookies.
- Collect emails, real names, addresses, or other offline personal information.
- Collect general browsing history or pages outside `codeforces.com/profile/*` and `codeforces.com/friends*`.
- Include analytics, telemetry, advertising IDs, or tracking scripts.

## 2. Mandatory Incoming Friend Privacy

- Your incoming friend list (*"People who added you"*) can only be retrieved by authenticating with an unexpired, verified session token (`verified_at IS NOT NULL`).
- Other users **cannot** view your incoming friend list by visiting your profile or changing request parameters.
- All database tables enforce Row Level Security (RLS) with no direct public access.
- On your own profile, the extension shows **`X of N identified through this extension`**, where `N` is Codeforces' public `"Friend of: N users"` count and `X` is the subset of verified extension users whose synced list includes you.

## 3. Security & Known Limitations

- All communication uses HTTPS.
- Verification challenges bind each public code to a random caller-held `challengeSecret` (never posted on Codeforces), so anyone who sees your temporary code cannot redeem it first or overwrite your challenge.
- Starting a new verification challenge (`POST /verify-start`) never revokes or rotates existing active session tokens.
- Multiple browsers can stay verified simultaneously (up to 5 active sessions per account, each expiring after 30 days).
- Handle renames are not automatically migrated because Codeforces' public API does not expose an immutable numeric user ID; please re-verify and re-sync under your new handle and optionally delete your old record.
- If a released handle is re-registered by a different Codeforces account (detected via `registrationTimeSeconds` on verification or during periodic 24-hour checks), all prior sessions and friendships for that handle are wiped atomically.
- If you click **Logout** while offline, your local session and caches are wiped immediately, and the popup warns you that server-side revocation could not be confirmed until your session expires (30 days) or you reconnect.

## 4. Data Sharing and Selling

We do **not** sell, rent, or share user data with advertisers, data brokers, or third parties. Backend storage and serverless functions are hosted on Supabase solely to operate the extension.

## 5. Cleanup, Logout, and Self-Service Deletion

- **Automatic cleanup:** Expired challenges, expired sessions, and rate-limit records older than 1 hour are pruned automatically via `cleanup_expired_state()` (triggered probabilistically during verification requests and optionally scheduled via `pg_cron`).
- **Logout:** Revokes only the current browser's session token on the server and clears local caches, while keeping your synced friend list on the server so your other browsers continue working.
- **Delete my account & server data:** Available directly inside the extension popup (two-step confirmation). Calling `POST /account-delete` permanently deletes your `users` row, all active `sessions`, all `friendships` (both where you added others and where others added you), and any pending challenges.
- **Individual removals:** Removing a handle inside the popup removes it from your stored list immediately, though re-syncing `/friends` later will re-add anyone still starred on Codeforces.

## 6. Changes to This Policy

If this privacy policy changes materially, we will update this document and the effective date above before publishing the updated extension version.
