# Privacy Policy — Friend'sClub

**Effective Date:** December 24, 2026

Friend'sClub is a browser extension for Codeforces that lets you sync your Codeforces `/friends` list and privately see who has added you on your own profile page.

## 1. Data We Collect

Before you verify your handle, synced friends are saved in this browser only and are not uploaded.

After you verify your Codeforces handle, we process only the minimum data needed:

- **Your verified Codeforces handle** (normalized to lowercase) and your public **`registrationTimeSeconds`** from the Codeforces API (used to detect if a released handle is later re-registered by a different account).
- **SHA-256 hashes of your session tokens** in `public.sessions` (each browser gets its own session expiring after **30 days**; plaintext tokens are never stored).
- **Friend handles read from Codeforces pages (`websiteContent`)** when you explicitly click **Sync Friends Now** on `https://codeforces.com/friends` (and, only after you have completed a synced upload for that verified handle, subsequent trusted clicks on Codeforces' native yellow friend star icon). Sync notice shown in the extension:
  > Sync your friends. It's a club rule. Verified members you add can see that you added them.  
  > *Your Codeforces friends list is uploaded.*
  - **Important limitation:** Codeforces' public API does **not** expose a user's private `/friends` list, so the backend cannot independently verify that a synced handle is starred on Codeforces.
- **Public rank lookups:** Listed handles in your **See who** panel and friend list are sent directly from your browser to `https://codeforces.com/api/user.info` to fetch public Codeforces ranks for handle coloring. Results are cached locally in extension storage for 24 hours.
- **Short-lived verification challenges** (hashed code, hashed caller-bound secret, expiry timestamp, and attempt counter; deleted on completion or pruned automatically).
- **Temporary rate-limit counters** (edge-proxy IP address or handle bucket + request count, used to prevent abuse and pruned automatically).
- **Local UI preferences:** Your selected theme mode (`Auto`, `Light`, or `Dark`) and the last detected Codeforces page theme are stored locally in browser extension storage.

We do **not**:
- Scrape your Codeforces friends list silently in the background.
- Collect passwords or Codeforces cookies.
- Collect emails, real names, addresses, or other offline personal information.
- Collect general browsing history or pages outside `codeforces.com/profile/*` and `codeforces.com/friends*`.
- Include analytics, telemetry, advertising IDs, or tracking scripts.

## 2. Incoming Friend Privacy

- Your incoming friend list (*"People who added you"*) can only be retrieved with an unexpired, verified session token (`verified_at IS NOT NULL`).
- Other users **cannot** view your incoming friend list by visiting your profile or changing request parameters.
- All database tables enforce Row Level Security (RLS) with no direct public access.
- On your own profile, the extension shows **`X of N identified`**, where `N` is Codeforces' public `"Friend of: N users"` count and `X` is the subset of verified extension users whose synced list includes you.

## 3. Security & Known Limitations

- All communication uses HTTPS.
- Verification challenges bind each public code to a random caller-held `challengeSecret` (never posted on Codeforces), so anyone who sees your temporary code cannot redeem it first or overwrite your challenge.
- Starting a new verification challenge never revokes or rotates existing active session tokens.
- Multiple browsers can stay verified simultaneously (up to 5 active sessions per account, each expiring after 30 days).
- Handle renames are not automatically migrated because Codeforces' public API does not expose an immutable numeric user ID; please re-verify and re-sync under your new handle and optionally delete your old record.
- If a released handle is re-registered by a different Codeforces account (detected via `registrationTimeSeconds`), all prior sessions and friendships for that handle are wiped atomically.
- If you click **Logout** while offline, your local session and caches are wiped immediately, and the popup warns you that online revocation could not be confirmed until your session expires (30 days) or you reconnect.

## 4. Data Sharing and Selling

We do **not** sell, rent, or share user data with advertisers, data brokers, or third parties. Backend storage and serverless functions are hosted on Supabase solely to operate the extension. Public rank lookups go directly to Codeforces (`https://codeforces.com/api/user.info`).

## 5. Cleanup, Logout, and Self-Service Deletion

- **Automatic cleanup:** Expired challenges, expired sessions, and rate-limit records older than 1 hour are pruned automatically via `cleanup_expired_state()`.
- **Logout:** Revokes only the current browser's session token and clears local caches, while keeping your synced friend list stored so your other browsers continue working.
- **Delete my account:** Available directly inside the extension popup (two-step confirmation). This permanently deletes your `users` row, all active `sessions`, all `friendships` (both outgoing and incoming), and any pending challenges.
- **Individual removals:** Removing a handle inside the popup removes it from your stored list immediately, though re-syncing `/friends` later will re-add anyone still starred on Codeforces.

## 6. Changes to This Policy

If this privacy policy changes materially, we will update this document and the effective date above before publishing the updated extension version.
