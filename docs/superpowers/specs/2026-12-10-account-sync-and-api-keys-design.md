# Design: Remote account login, cookie sync, and API key management

Date: 2026-12-10
Status: approved by user (design review in chat)

## Goal

Three features, all inside the studio server (`gflow_ui_server.js`) and its web UI
(`public/gflow`), so a single codebase serves both the Windows machine and the
Ubuntu laptop:

- **A. Remote account login** — sign in a new Google account on a headless server
  entirely from the web UI, via embedded noVNC.
- **B. Cookie sync** — copy an existing Windows session to the laptop as a fallback
  path, using CDP on both ends (no DPAPI reverse-engineering).
- **C. API keys** — create/revoke multiple full-permission API keys so other
  machines in the tailnet can call the API without holding the master token.

Non-goals (YAGNI, confirmed with user): key scopes/permissions, rate limits,
concurrent login sessions, automated deployment to the laptop, public-internet
exposure (tailnet-only is sufficient).

## Constraints and facts established during research

- Chrome cookies on Windows are DPAPI-sealed to the Windows user account: copying
  the profile directory to Linux does not work (upstream gflow-cli docker README
  states this explicitly). Copying Linux-to-Linux does work.
- Chrome decrypts its own cookies at runtime; the CDP endpoints
  `Network.getAllCookies` / `Network.setCookie` therefore provide a clean
  extraction/injection path that never touches encryption internals.
- Only one Chrome instance may use a profile directory at a time (profile lock),
  so extraction on Windows must run while gflow is idle, and injection on the
  laptop must run while the target profile is not in use.
- The studio server already exposes `POST /api/profiles/login` which spawns
  `gflow auth login` detached; on a headless box that Chrome window is invisible.
  Feature A makes it visible and interactive through the web UI.
- The studio server runs as a systemd service on the Ubuntu laptop and has no
  display. `x11vnc` is a small apt package; `Xvfb` likewise. noVNC client is
  available as the npm package `@novnc/novnc` (v1.7.0).
- The queue processes jobs serially; login/cookie operations must not race with
  running jobs that use the same browser profile.

## Architecture

```
Browser (any tailnet device)
  │ HTTPS/HTTP + Bearer token
  ▼
gflow_ui_server.js
  ├─ auth middleware: master token OR any valid api key
  │     └─ except /api/keys/* management → master token only
  ├─ /api/keys/*                    key CRUD (SQLite api_keys table)
  ├─ /api/profiles/login-remote/*   remote-login session control
  │     └─ spawns: Xvfb :99 → x11vnc → gflow auth login (chrome)
  ├─ /novnc/*                       static noVNC client (from npm package)
  ├─ /ws/vnc                        WebSocket→TCP bridge to x11vnc (ws package)
  └─ /api/profiles/:name/import-cookies   cookie injection via CDP

Windows machine (fallback path)
  └─ scripts/sync-cookies.mjs — manual CLI: launch Chrome w/ remote debugging
     on the gflow profile, Network.getAllCookies (Google domains only),
     POST to laptop's import-cookies endpoint
```

## Feature A — remote account login

### Server-side session manager (`server/remote-login.js`)

One login session at a time. State machine:
`idle → starting → ready (vnc up, chrome open) → verifying → done | failed | expired`.

- `POST /api/profiles/login-remote` `{ profile }` — validates profile name with
  the same regex as the existing login endpoint; fails with 409 if a session is
  already active or a job is currently running (avoids racing the queue).
- Starts (or reuses) `Xvfb` on `:99`, then `x11vnc -display :99 -forever -rfbport 5900 -nopw -localhost`,
  then spawns detached `gflow auth login --profile <name> --browser chrome` with
  `DISPLAY=:99` in the child env.
  - `-nopw` is acceptable because x11vnc binds loopback inside the host and the
    browser never talks raw VNC: clients reach it only through the authenticated
    WebSocket bridge. (noVNC itself has no auth — auth happens at the bridge.)
- Session auto-expires after 10 minutes; expiry kills chrome/x11vnc children.
- `GET /api/profiles/login-remote/status` — session state plus, once chrome exits,
  whether `gflow auth list --json` shows `cookies_present` for the profile.
- `DELETE /api/profiles/login-remote` — manual abort/cleanup.
- After chrome exits, poll `gflow auth list` once; report `verified` if the
  profile shows the session. UI then refreshes the profile selector.

### WebSocket→TCP bridge (`server/vnc-bridge.js`)

- `ws` WebSocketServer on path `/ws/vnc` (attached to the same HTTP server).
- Auth: same token check as `requireAuth` — token accepted via `Authorization`
  header, `gflow_token` cookie, or `?token=` query param (needed because the
  noVNC client cannot set headers on its WebSocket).
- On connection: open TCP socket to `127.0.0.1:5900`, pipe both ways
  (binary frames only), close both sides on either end closing.
- Reject connections when no login session is active.

### noVNC static hosting

- Add `@novnc/novnc` and `ws` to `package.json` dependencies.
- Serve `node_modules/@novnc/novnc` at `/novnc` with `express.static`.
- Small wrapper page `public/gflow/remote-login.html` (or a panel inside the
  existing SPA) that instantiates `RFB` from `/novnc/core/rfb.js` pointed at
  `wss?/ws/vnc?token=...`. Scaling mode `scale`, `resizeSession` off.

### UI changes (`public/gflow`)

New "Tài khoản" section in the left rail (below workspaces):

- Lists profiles (already available via `/api/profiles`) with account email and
  session state.
- "Thêm tài khoản" button → prompts for profile name → starts remote login →
  shows embedded noVNC canvas panel (~full width modal) with instructions in
  Vietnamese: finish Google sign-in in the remote screen.
- Status polling every 5 s; on `verified`, collapse panel and refresh profiles.
- "Huỷ" button aborts.

Note: Feature A is primarily for the Linux server. On Windows there is no Xvfb;
the server detects its absence (and the absence of `x11vnc`) and the login-remote
endpoint returns 501 with an install hint — the user simply uses the locally
opened Chrome window via the existing `POST /api/profiles/login` flow, as today.

## Feature B — cookie sync (Windows → laptop)

### Extractor script `scripts/sync-cookies.mjs` (Windows, run manually)

Usage: `node scripts/sync-cookies.mjs --profile <name> --to http://100.86.112.125:8789 --token <t>`

1. Locates the profile dir: `%LOCALAPPDATA%\ffroliva\gflow-cli\profile_<name>`
   (respecting `GFLOW_CLI_HOME` if set). Errors clearly if missing.
2. Launches the system Chrome with `--remote-debugging-port=<free port>
   --user-data-dir=<profile dir> about:blank`, headless=new NOT used (headed is
   fine; the machine has a display). Waits for `/json/version` on the debugging
   port.
3. Connects CDP websocket; `Network.getAllCookies`; filters to Google-owned
   domains that matter for the session (`.google.com`, `.googleapis.com`,
   `google.com` variants — keep the filter simple: any cookie whose domain
   contains `google`).
4. Closes Chrome. POSTs `{ cookies: [...] }` to
   `<to>/api/profiles/<name>/import-cookies` with Bearer auth.
5. Prints the server's verification result.

### Injection endpoint (server)

`POST /api/profiles/:name/import-cookies`:

- Validates body: array of cookie objects, each with `name`, `value`, `domain`;
  caps at 500 cookies / 256 KB body.
- Refuses with 409 if the profile is currently in use by a running job or an
  active remote-login session.
- Ensures the profile dir exists (`$GFLOW_CLI_HOME/profile_<name>`), creating it
  if needed (fresh sync target).
- Launches chrome with remote debugging on that profile under Xvfb
  (`DISPLAY=:99` — reuse the remote-login display stack, starting it if needed)
  and injects each cookie via `Network.setCookie`.
- Navigates to `https://accounts.google.com/`; if the final page shows a
  signed-in state (heuristic: no redirect to `signin`), write the account email
  to `.gflow_account` when discoverable, close chrome, return
  `{ ok: true, verified: true|false }`.
- CDP client: minimal hand-rolled WebSocket client using `ws` (already a
  dependency) — no puppeteer. Chrome is launched by spawning the `chrome` /
  `google-chrome` binary directly. On Windows the path is auto-detected
  (`C:\Program Files\Google\Chrome\Application\chrome.exe` etc.); on Linux
  `/opt/google/chrome/chrome` then PATH lookup.

### Honest limitation (documented in the UI + README)

Transplanted sessions may be flagged or invalidated by Google at any time.
Feature A is the reliable path; B is a convenience for avoiding repeated
interactive sign-ins. Cookie sync transfers an active Google session — treat the
payload like a password: tailnet-only transport, never log cookie values
(server logs only cookie names/count).

## Feature C — API keys

### Storage

New table in `server/db.js` (created in the existing `db.exec` migration block):

```sql
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
```

- Keys: `gfsk_` + 48 lowercase hex chars (192 bits). Only the SHA-256 hex digest
  is stored; `key_prefix` (first 10 chars) is kept for display disambiguation.
- No migration complexity: additive table only.

### Auth middleware changes

`requireAuth` currently compares against the single master `TOKEN`. New logic:

1. Master token match → `req.isMaster = true`, allow everything.
2. Otherwise look up `sha256(presented)` among non-revoked keys → allow,
   update `last_used_at` (throttled: write at most once per minute per key).
3. Otherwise 401 as today.

Management endpoints `GET/POST /api/keys`, `DELETE /api/keys/:id` additionally
require `req.isMaster` — keys cannot mint or revoke keys. The CLI token file
keeps working unchanged (it holds the master token).

Cookie-based browser auth (`gflow_token` cookie) is unchanged and counts as
master when it matches the master token — the UI itself needs master access to
manage keys; document that using the UI implies master.

### Endpoints

- `GET /api/keys` → list `{ id, name, key_prefix, created_at, last_used_at,
  revoked_at }` (never the hash).
- `POST /api/keys` `{ name }` → 201 `{ id, key }` — the plaintext key is in the
  response exactly once; UI shows it in a copy-able reveal box.
- `DELETE /api/keys/:id` → soft revoke (`revoked_at` set). Idempotent.

Validation: name required, 1–80 chars. Max 100 active keys — plenty.

### UI changes

New "API keys" panel (left rail, below "Tài khoản"):

- Create form: name input → on success shows the key once with a copy button.
- Table: name, prefix, created, last used, revoke button (with confirm).
- When the user authenticated with a non-master key, the whole panel is hidden
  (the endpoints would 403 anyway).

## Error handling

- x11vnc/Xvfb missing on the host → 501 with exact `apt install` hint in the
  error message.
- Login session expires after 10 min → state `expired`, children reaped.
- Chrome fails to start for injection → 500 with stderr tail (same `tail()`
  helper already used).
- All mutating endpoints validate input before touching processes.
- Cookie values are never written to logs or error responses.

## Testing

No test infrastructure exists in this repo (`npm test` is a stub). Verification
is manual + scripted smoke checks:

1. `node --check` on every new/changed file.
2. API keys: create → call `/api/health` with the key (200) → revoke → same
   call (401) → confirm `/api/keys` with a non-master key (403).
3. Remote login on the laptop: start session, connect noVNC from a tailnet
   browser, complete a real Google sign-in, confirm profile appears in
   `/api/profiles` and a test image generation succeeds.
4. Cookie sync: run the extractor on Windows against the laptop, confirm
   `verified: true` and `gflow auth list` on the laptop shows the session.
5. Regression: master token still works everywhere; the UI's existing token
   form flow unchanged.

## Deployment notes

- Laptop: `git pull`, `npm ci` (new deps `ws`, `@novnc/novnc`),
  `sudo apt install x11vnc xvfb` (Xvfb likely already present), restart systemd
  service. No reverse-proxy changes: noVNC and the WS bridge are same-origin.
- Windows: same pull; nothing else required.
- Docker image (added in the previous commit) already contains xvfb + x11vnc;
  feature A works there with no extra packages.
