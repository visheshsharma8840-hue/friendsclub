# Friend'sClub

A cross-browser **Manifest V3** web extension (**Firefox first**, **Chrome compatible**) that lets you explicitly sync your real Codeforces `/friends` list and **privately see who has added you** right next to `Friend of: N users` on your own profile.

> **Mandatory Privacy Guarantee:** If Vishesh, Rahul, and Aman all have Tourist in their synced Codeforces friends list, only **Tourist** (verified via Codeforces account ownership) can click **See who** and view **`3 of N identified through this extension`**. Other visitors cannot see this panel and cannot fetch it from the server.

---

## Architecture Overview

```text
Firefox (MV3 Event Page) ─┐
                          ├── Shared src/ (HTML, CSS, JS) ──► Supabase Edge Functions
Chrome (MV3 Service Worker)┘        (browser-api.js shim)          │
                                                                   ├── Codeforces Public API (verification)
                                                                   └── PostgreSQL (RLS + atomic sync RPC)
```

### Project Structure

```text
cf-friend-graph/
├── package.json                  # Build, validate, icon, and test commands
├── manifests/
│   ├── manifest.base.json        # Shared MV3 config (/profile/* + /friends*)
│   ├── manifest.firefox.json     # Firefox overrides (background.scripts, gecko ID, data permissions)
│   └── manifest.chrome.json      # Chrome overrides (background.service_worker)
├── scripts/
│   ├── generate-icons.mjs        # Zero-dependency PNG icon generator
│   ├── build.mjs                 # Builds dist/firefox/ and dist/chrome/
│   └── validate.mjs              # Checks manifests, files, and static security rules
├── src/
│   ├── background.js             # API calls, atomic sync, caching, session & message handling
│   ├── content.js                # /profile "See who" toggle + /friends explicit sync banner
│   ├── styles/content.css        # Scoped .cfg-* GitHub Dark styles
│   ├── popup/                    # Extension popup UI (Sync my CF Friends + verification)
│   ├── lib/
│   │   ├── browser-api.js        # Firefox (browser.*) / Chrome (chrome.*) Promise shim
│   │   ├── config.js             # Public Supabase URL & anon key (safe for client)
│   │   ├── utils.js              # Handle validation, DOM parsers, safe createEl() helper
│   │   ├── storage.js            # Local friends, session, sync metadata, and cache helpers
│   │   └── api.js                # Supabase Edge Functions client
│   └── icons/                    # Generated PNG icons + icon.svg logo
├── supabase/
│   ├── schema.sql                # Tables, PK, index, RLS, rate limiter, sync_user_friends RPC
│   ├── config.toml               # Edge Function config (custom token auth)
│   └── functions/
│       ├── _shared/              # CORS, DB, crypto, auth (requires verified_at), CF API
│       ├── verify-start/         # POST /verify-start (never revokes active tokens)
│       ├── verify-finish/        # POST /verify-finish (rotates token only on success)
│       ├── logout/               # POST /logout (token revocation)
│       ├── friends-sync/         # POST /friends-sync (atomic bulk sync, max 1,000 handles)
│       ├── friend-add/           # POST /friend-add (optional star-click sync)
│       ├── friend-remove/        # POST /friend-remove (optional star-click sync / popup remove)
│       ├── my-friends/           # GET  /my-friends
│       └── my-incoming-friends/  # GET  /my-incoming-friends (owner-only!)
├── tests/
│   ├── unit.test.mjs             # Utils, DOM parsers, /friends sync, See who, FF & Chrome mocks
│   └── security.test.mjs         # Privacy contract, verified_at, verify-start, atomic sync tests
├── PRIVACY_POLICY.md             # Privacy policy for AMO & Chrome Web Store
└── STORE_LISTING.md              # Store copy, permission justifications & reviewer notes
```

---

## Quick Start (Build & Test Locally)

### 1. Build both browsers

```bash
npm run build:firefox
npm run build:chrome
```

Or build both at once:

```bash
npm run build
```

### 2. Validate & run automated tests

```bash
npm run validate
npm test
```

### 3. Load in Firefox (First Target)

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**
3. Select `dist/firefox/manifest.json`.
4. Open `https://codeforces.com/friends` — you'll see the consent notice and **Sync Friends Now** button.
5. Visit your own profile `https://codeforces.com/profile/<your-handle>` — click **See who** next to `Friend of: N users`.

### 4. Load in Google Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select the `dist/chrome/` folder.
5. Test on `https://codeforces.com/friends` and your own profile!

> **Note:** Until you connect Supabase below, the extension runs in **Local Mode**: syncing works locally in browser storage and **See who** shows a prompt to verify your account once the backend is connected.

---

## Connect Supabase Backend

### Step 1: Create a free Supabase project
1. Go to https://supabase.com and create a new project.
2. Open **SQL Editor → New query**.
3. Copy the entire contents of `supabase/schema.sql`, paste it in, and click **Run**.

### Step 2: Deploy the Edge Functions
```bash
npm install -g supabase
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy verify-start
supabase functions deploy verify-finish
supabase functions deploy logout
supabase functions deploy account-delete
supabase functions deploy friends-sync
supabase functions deploy friend-add
supabase functions deploy friend-remove
supabase functions deploy my-friends
supabase functions deploy my-incoming-friends
```

*(Supabase automatically injects `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` into Edge Functions — you do NOT paste the secret key into any local file.)*

### Step 3: Add your PUBLIC Supabase config to the extension
Open `src/lib/config.js` and fill in the two **public** values from **Supabase Dashboard → Project Settings → API**:

```js
const SUPABASE_URL = "https://YOUR_PROJECT_REF.supabase.co";
const SUPABASE_ANON_KEY = "YOUR_PUBLIC_ANON_KEY";
```

> **Security rule:** NEVER put your secret `service_role` key inside `src/lib/config.js` or any extension file.
>
> **Note:** `manifests/manifest.base.json` pins `host_permissions` to `https://wpwvdfoksqtpwbryvfjk.supabase.co/*`. If you self-host on a different Supabase project, update that URL in `manifests/manifest.base.json` as well as `src/lib/config.js`.

### Step 4: Rebuild and reload
```bash
npm run build && npm run validate && npm test
```
Reload the extension in Firefox (`about:debugging` → **Reload**) and Chrome (`chrome://extensions` → refresh icon).

---

## How Sync & Incoming Discovery Work

1. **Verify ownership** in the popup (`POST /verify-start` → paste code into Codeforces **Organization** or **First Name (English)** → `POST /verify-finish`).
   - `verify-start` never revokes or rotates an existing active token.
   - `authenticateRequest` rejects any account where `verified_at` is `NULL`.
2. **Sync your real Codeforces friends** explicitly:
   - Open `https://codeforces.com/friends` (directly or via **Sync my CF Friends** in the popup).
   - Review the consent notice: *"Your Codeforces friends list will be uploaded so those users can see you added them if they verify their account."*
   - Click **Sync Friends Now**. Pagination is fetched sequentially with a 350 ms delay and progress updates; handles are validated, deduplicated, stripped of your own handle, capped at 1,000, and atomically replaced via `sync_user_friends`.
   - After consenting and syncing once while verified, clicks on Codeforces' native yellow star icon on profile pages are mirrored automatically via `friend-add` / `friend-remove`.
3. **See who added you** privately:
   - Visit your own profile `https://codeforces.com/profile/<your-handle>`.
   - Click **See who** next to `Friend of: N users`.
   - See **`X of N identified through this extension`** and the clickable list of verified extension users who synced you.
   - On someone else's profile, neither the **See who** button nor the panel is shown, and `GET /my-incoming-friends` ignores all query params and body fields.

---

## Publishing on Firefox Add-ons & Chrome Web Store

See [STORE_LISTING.md](./STORE_LISTING.md) and [PRIVACY_POLICY.md](./PRIVACY_POLICY.md) for store descriptions, permission justifications, source-code build notes, and the submission checklist.
