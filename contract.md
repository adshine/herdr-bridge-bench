# Experimental Head-to-Head Contract: Herdr Pocket Core Bridge (Node.js vs Rust vs Blood)

**Workspace:** this repository
**Reference production code:** the Herdr Pocket bridge (read only, not included here)

## Purpose
This is a fair, apples-to-apples engineering experiment comparing our current **Node.js Herdr Pocket Bridge** against **Rust** and **Blood (`anomalyco/blood` v0.0.23)** on the real hot-path workload of Herdr Pocket, so every published benchmark number and tweet is 100% honest and reproducible on this exact Apple Silicon Mac.

## Shared Core Bridge Contract (Must Be Implemented Identically by Both `rust-bridge` and `blood-bridge`)
Each implementation is a standalone executable listening on `--port <PORT>` (default `18790`) and `--db <SQLITE_PATH>` (default `./bridge.sqlite`) and `--token <AUTH_TOKEN>` (default `bench-secret-token`), exposing:

### 1. HTTP REST API (JSON, `Authorization: Bearer <AUTH_TOKEN>` required on `/v1/*`, `401` if missing/wrong)
- `GET /health` (unauthenticated): returns `200` JSON `{"ok":true,"engine":"rust"|"blood"|"node","uptime_ms":<int>}`
- `GET /v1/panes`: reads all panes from SQLite (ordered by `updated_at DESC`) and returns `200` JSON `{"ok":true,"panes":[...]}`
- `POST /v1/panes`: creates a pane in SQLite (`{"id":"...","workspace_id":"w1","title":"...","cwd":"..."}`) and broadcasts a `pane_created` event to all connected WebSocket clients; returns `201` JSON `{"ok":true,"pane":{...}}`
- `POST /v1/panes/:id/rename`: updates pane `title` and `updated_at` in SQLite (404 if missing), broadcasts `pane_renamed` to WS subscribers; returns `200` JSON `{"ok":true,"paneId":"...","title":"..."}`
- `POST /v1/panes/:id/messages`: appends a chat/terminal message row (`{"role":"user"|"agent","body":"..."}`) in SQLite (WAL mode!), broadcasts `pane_message` JSON frame to all connected WS subscribers; returns `201` JSON `{"ok":true,"messageId":<int>}`
- `GET /v1/panes/:id/messages?limit=50`: returns latest `N` messages from SQLite for `:id` (`200` JSON `{"ok":true,"messages":[...]}`)
- `POST /v1/exec`: spawns a short local subprocess (e.g. `echo` / `seq 1 200`, strict allowlisted safe command args for benchmark) and streams its stdout lines as live `exec_chunk` events to WS subscribers + returns `200` JSON `{"ok":true,"lines":<int>,"bytes":<int>}`

### 2. SQLite Persistence (Real SQLite File, WAL Mode)
- Tables:
  - `panes(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'idle', updated_at INTEGER NOT NULL)`
  - `messages(id INTEGER PRIMARY KEY AUTOINCREMENT, pane_id TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL)`
- Must survive process restart cleanly (reopening the same `--db` file returns persisted panes and messages!).

### 3. Live WebSocket Streaming (`/ws?token=<AUTH_TOKEN>`)
- Rejects missing/invalid token (`401`).
- Supports **50+ concurrent WebSocket clients** simultaneously.
- Broadcasts every `pane_created`, `pane_renamed`, `pane_message`, and `exec_chunk` JSON event in real time to all connected clients.
- Echoes client ping frames (`{"type":"ping","ts":<num>}` -> `{"type":"pong","ts":<num>}`) cleanly for round-trip latency measurement.

### 4. Incremental Edit Compile Benchmark Marker
- Include a clearly marked pure helper function `pub fn bench_marker() -> i64` (or Blood equivalent) in a core module so our benchmark harness can make a 1-line edit and accurately time incremental check/compile (`cargo check` vs `blood check` vs `node --check`)!

### 5. Honest Reporting Rules
- If ANY library or stdlib feature is missing or buggy in Blood `v0.0.23` (for example WebSocket upgrade, SQLite binding, or subprocess streaming), implement it cleanly in idiomatic Blood (or via Blood's documented FFI/stdlib) and **document EVERY compiler bug, missing stdlib feature, or workaround honestly** in `BUILD-LOG.md`! Never fake or stub an endpoint!
