# Privacy Policy — Friend'sClub

**Effective Date:** December 20, 2026

Friend'sClub is a cross-browser extension for Codeforces that lets you explicitly sync your real Codeforces `/friends` list and privately see who has added you on your own profile page.

## 1. Data We Collect

When you use **Local Mode** (without connecting a backend), **no data leaves your browser**. Your synced friend list is stored locally in browser extension storage.

When you use **Cloud Mode** (after verifying your Codeforces handle), we process only the minimum data needed for the extension to function:

- **Your verified Codeforces handle** (normalized to lowercase — treated as an online account identifier).
- **A SHA-256 hash of your session token** (stored on the server so we can authenticate your requests; the plaintext token is never stored in our database).
- **Friend handles read from Codeforces pages (`websiteContent`)** when you explicitly click **Sync Friends Now** on `https://codeforces.com/friends` (and, only after you have explicitly synced/consented at least once, subsequent clicks on Codeforces' native yellow friend star icon). We display this notice before syncing:
  > *"Your Codeforces friends list will be uploaded so those users can see you added them if they verify their account."*
- **Short-lived verification challenges** (hashed code and expiry timestamp, deleted immediately after verification or expiration).
- **Temporary rate-limit counters** (IP address or handle bucket + request count, used solely to prevent abuse and cleaned up automatically).

We do **not**:
- Scrape your Codeforces friends list silently in the background.
- Collect passwords or Codeforces cookies.
- Collect emails, real names, addresses, or other private offline personal information.
- Collect general browsing history or pages outside `codeforces.com/profile/*` and `codeforces.com/friends*`.
- Include analytics, telemetry, advertising IDs, or tracking scripts.

## 2. Mandatory Incoming Friend Privacy

A core design rule of Friend'sClub is **owner-only visibility**:

- Your incoming friend list (*"People who added you"*) can only be retrieved by authenticating with your verified session token (`verified_at IS NOT NULL`).
- Other users **cannot** view your incoming friend list by visiting your profile or changing request parameters.
- All database tables enforce Row Level Security (RLS) with no direct public access.
- On your own profile, the extension shows **`X of N identified through this extension`**, where `N` is Codeforces' public `"Friend of: N users"` count and `X` is the subset of verified extension users who synced you.

## 3. How Data Is Stored and Protected

- All communication uses HTTPS.
- Session tokens are generated with a cryptographically secure random number generator (256-bit entropy) and stored **only as SHA-256 hashes** on the backend.
- Starting a new verification challenge (`POST /verify-start`) never revokes or rotates an existing active session token; only completing verification (`POST /verify-finish`) after the Codeforces API check succeeds issues a new token.
- Logging out immediately revokes your token on the server and deletes your session, sync metadata, and cached friend lists from your browser.
- Public Codeforces profile verification uses the official Codeforces Public API (`https://codeforces.com/api/user.info`) to verify a temporary code you place in your Organization or First Name field. You can remove the code immediately after verifying.

## 4. Data Sharing and Selling

We do **not** sell, rent, or share user data with advertisers, data brokers, or third parties. Backend storage and serverless functions are hosted on Supabase solely to operate the extension.

## 5. Data Retention and Deletion

- Syncing an updated `/friends` list atomically replaces your previous outgoing list on the server (anyone you unstarred on Codeforces is removed from our database too).
- You can remove individual entries from the popup or log out at any time to immediately revoke your session token and wipe local caches.
- To request deletion of your verified account record and associated friendships, contact the extension maintainer via the repository or store listing support link.

## 6. Changes to This Policy

If this privacy policy changes materially, we will update this document and the effective date above before publishing the updated extension version.
