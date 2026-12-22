# Online Save Plan (DreamTeam Hoops)

## Goal
Keep player progress in the online database so progress is not tied to one browser/tab and can be recovered after local data loss (cleared site data, new device, accidental re-register).

This plan covers:
- **Frontend** changes in this repo (`index.html`)
- **Backend/Worker** changes required in `dreamteam-hoops-api` (Cloudflare Worker) — not in this repo

## Current State (from `index.html`)
- Full game state is stored locally in `localStorage` under `myteam_hoops_v1`.
- `saveState()` writes local state and triggers `onlineAfterSave()` (debounced `syncShowcase()`).
- `syncShowcase()` only uploads collection/lineup OVR for friend viewing (`PUT /me/showcase`). It does **not** back up full progress.
- Online identity is `state.online = { token, friendCode, nickname }` stored inside the same local save.
- Existing API calls: `POST /register`, `PUT /me/nickname`, `GET /me`, `PUT /me/showcase`, `POST /deliveries/claim`, friend/trade endpoints.
- On `401` in `refreshOnline()`, the app clears `state.online` locally and prompts nickname setup, which can lead to creating a **new account**.

## Problem
- Closing a tab should not log you out, but if local browser data is missing/cleared (or session is invalid), the user has no way to log back into the existing account.
- There is no server-side full save, so progress cannot be restored across devices/browsers.

## Proposed Solution

### 1) Backend (Worker API) — required
Add authenticated save endpoints (bearer token, same auth as existing `/me`):

- `GET /me/save`
  - Returns: `{ save: <object|null>, updatedAt: <number|null>, version: <number> }`
  - `save` is the full game state JSON (or null if never saved).

- `PUT /me/save`
  - Body: `{ save: <object>, updatedAt: <number>, clientId: <string>, version: <number> }`
  - Stores latest save for the user.
  - Returns: `{ ok: true, updatedAt: <number> }`

Storage recommendation:
- Use **Cloudflare D1** (simple query/update by user id) or **KV** (keyed by user id). D1 preferred if you want metadata/history later.
- Store as JSON text/blob + `updated_at` + optional `schema_version`.

Account recovery (important, prevents “new account” problem):
- On `POST /register`, generate and return a one-time **recovery code** (e.g. `HOOP-RECOVER-XXXXXX`) in addition to token/friendCode.
- Add `POST /login` body `{ friendCode, recoveryCode }` (or nickname+recoveryCode) -> returns `{ token, friendCode, nickname }`.
- Add UI option “I already have an account” to log in with recovery code.
- Show recovery code once after signup and in Friends settings with “Copy recovery code”.

(If recovery-code login is not added, users still cannot recover an existing account after local token loss.)

### 2) Frontend (`index.html`) — this repo

#### A. Save sync engine
- Add constants:
  - `SAVE_SYNC_DELAY_MS` (e.g. 2000)
  - `SAVE_SCHEMA_VERSION` (integer)
- Add local metadata fields in state (non-breaking):
  - `state.saveUpdatedAt` (ms timestamp)
  - `state.saveClientId` (random per browser/profile)
- Update `saveState()` to:
  - set `state.saveUpdatedAt = Date.now()` (only when actual game progress changes; avoid loops from sync-only metadata)
  - persist local as today
  - schedule cloud save (`scheduleCloudSave()`) when online

- Add:
  - `scheduleCloudSave()` debounce (like showcase)
  - `pushCloudSave()` -> `PUT /me/save` with full state payload
  - `pullCloudSave()` -> `GET /me/save`
  - Guard against overlapping pushes/pulls (`syncingSave` flag)

#### B. Sync payload / sanitization
- Upload full `state` **except** volatile/runtime-only fields if any.
- Keep `state.online` token local-only in transport decisions as needed; server save should include game progress, not secrets from other systems.
- Ensure `appliedDeliveries` is included (prevents duplicate delivery re-apply issues across devices).

#### C. Startup/login sync flow
On init / when coming online:
1. Load local state.
2. If online token exists, `GET /me/save`.
3. Decide:
   - **No cloud save**: push local save.
   - **Cloud newer than local** (`updatedAt`): prompt “Cloud save found (newer). Load it?” default to load.
   - **Local newer than cloud**: push local silently.
   - **Same/unknown**: keep local, push if cloud missing.
4. After loading cloud save, merge back `state.online` token/friendCode/nickname from current session (do not lose auth).

Also add manual controls in Friends/Settings area:
- `Sync Now` button
- `Restore from Cloud` button (with confirmation)
- Last cloud sync time/status

#### D. 401 / account handling
- Do **not** silently wipe online session on first 401 during a transient issue. Retry once; show clear error.
- Only clear session when server confirms token invalid.
- Add **“Log in to existing account”** UI (uses recovery code endpoint once backend exists).
- Add **“Copy Recovery Code” / “Show Recovery Code”** UI.

#### E. Delivery/trade safety
- Keep existing delivery claim flow.
- After applying deliveries, save locally and push cloud save.
- Cloud sync must not reintroduce cards removed by accepted outgoing trades (timestamp/version rules handle this).

## Conflict Strategy (simple/safe)
- Use `updatedAt` (ms) as source of truth for last write.
- Last-write-wins with user prompt only when cloud is newer on startup/manual restore.
- Never auto-merge two divergent full saves (too risky for cards/MT/trades).
- Keep local backup export as manual fallback.

## Migration / Rollout
1. Deploy Worker with `GET/PUT /me/save` (and optional login/recovery endpoints) behind auth.
2. Deploy frontend:
   - if logged in and no cloud save exists, upload current local save.
   - if cloud save exists, offer to load.
3. Existing users keep local progress; first successful sync seeds cloud.
4. Add recovery-code flow for new registrations immediately; communicate to existing users to back up / re-link once.

## Console Steps for Dad (high level)
1. **Backend repo (Worker):**
   - Add save table/storage (`user_saves`: user_id, save_json, updated_at, version).
   - Implement `GET /me/save` and `PUT /me/save` with bearer auth.
   - (Recommended) implement recovery code on register + `POST /login`.
   - Deploy worker (`wrangler deploy`).

2. **Frontend repo (this repo):**
   - Implement sync engine + UI in `index.html`.
   - Test locally:
     - new user -> creates cloud save
     - second browser login/restore -> loads same progress
     - offline play -> syncs when back online
   - Commit + push `main`.

3. **Verification:**
   - Sign in on Browser A, make progress, confirm `/me/save` updates.
   - Open Browser B, log in/restore session, confirm same cards/MT/lineup/quests.
   - Clear Browser A site data, restore/login, confirm progress returns.

## Risks / Notes
- Full `state` can grow large (many cards). Keep payload reasonable; compress later if needed.
- Must avoid save loops (`saveState` -> cloud push -> state mutation -> saveState`).
- 401 handling must not log users into a fresh empty account unexpectedly.
- Real account recovery requires backend support (recovery code/login) or manual token restore from backup.
- Current incident (`Forbesy42` logged out after tab close/re-register): recover only if original local save/backup token still exists; otherwise backend cannot map new registration to old account.
