# Design — Windows + WSL Support

## Rationale — why hybrid over alternatives

Two simpler architectures were considered and rejected:

- **Shell-out model.** Keep backend in the Electron main process on
  Windows; wrap every `node-pty` spawn and `execFile('git', …)` to run
  inside WSL via `wsl.exe`. Rejected because path translation
  (`C:\...` ↔ `\\wsl$\...` ↔ `/home/...`) becomes a permanent tax on
  every handler; the app's symlinks for gitignored dirs (`node_modules`,
  etc.) behave inconsistently across the Windows/WSL boundary; every
  new feature must be re-verified on Windows.
- **Remote-backend daemon.** Run a standalone backend daemon in WSL,
  Electron connects as a networked client. Rejected because it
  introduces daemon lifecycle management, update story, and network
  protocol design — all without corresponding benefit for the PoC. The
  existing `electron/remote/*` code is a narrow PTY-observation
  protocol, not a generalizable RPC layer.

The hybrid architecture keeps the "one code path, backend is always
Linux" property of the daemon model with the subprocess lifecycle of an
in-process design.

## Process topology

```
┌─────────────────────┐     ┌────────────────────┐      ┌──────────────────────────┐
│  Electron Renderer  │◄───►│   Electron Main    │◄────►│   Backend (Node, Linux)  │
│  (SolidJS UI,xterm) │     │  (thin IPC bridge) │      │   pty, git, fs, watchers │
└─────────────────────┘     └────────────────────┘      └──────────────────────────┘
    Chromium IPC                stdio JSON-RPC
                                (newline-delimited)
```

- **Renderer** — unchanged. Keeps calling `window.electronAPI.invoke(...)`
  via the existing preload bridge.
- **Electron main** — thin bridge. Spawns and supervises the backend
  subprocess; forwards renderer IPC calls; re-emits backend events.
  Owns UI-adjacent concerns only (window creation, permission handler,
  external-link routing, `shell.openExternal`, drag-region CSS, icon,
  platform-specific frame/titlebar).
- **Backend** — owns everything currently in `electron/ipc/*`: PTY
  sessions, git, worktree management, persistence, plans/steps
  watchers, agent CLI wrappers, the remote-access WebSocket server.
  Pure Linux Node; no Electron imports.

## Spawning the backend

**macOS and Linux:**
`child_process.spawn(process.execPath, [backendEntryPath], { env: { ELECTRON_RUN_AS_NODE: '1', …}, stdio: ['pipe','pipe','pipe'] })`.
Reuses Electron's bundled Node runtime; no second Node binary shipped.

**Windows:**
`child_process.spawn('wsl.exe', ['--', 'node', backendEntryPath], { stdio: ['pipe','pipe','pipe'] })`.
Uses whatever `wsl.exe` selects as the default distro. The PoC requires
`node` to be available inside that distro; the app checks at startup
and surfaces a friendly error if missing.

`utilityProcess` is deliberately not used because it cannot spawn
through `wsl.exe`. A uniform `child_process` path avoids a platform
fork at the spawn site.

## RPC protocol

Newline-delimited JSON over stdio. One message per line.
`stdin`/`stdout` carry protocol traffic; `stderr` is reserved for
backend logs, piped to main's console.

### Request / response

```
main → backend: {"id":"42","kind":"req","channel":"git:diff","args":[...]}
backend → main: {"id":"42","kind":"res","ok":true,"value":...}
                {"id":"42","kind":"res","ok":false,"error":{"message":"..."}}
```

### Events (backend-initiated)

```
backend → main: {"kind":"evt","channel":"pty:data","payload":{...}}
```

Main re-emits events to the renderer on the same channel name via
`webContents.send`.

### Channel names

The existing `IPC` enum in `electron/ipc/channels.ts` remains the
single source of truth for **user-facing** channels. Every enum value
is either a request channel (if the old handler was `ipcMain.handle`)
or an event channel (if it was pushed via `webContents.send`). Preload
`ALLOWED_CHANNELS` does not change.

Protocol-internal channels (e.g. `_ready`) live outside the `IPC`
enum; they are consumed by the main-side bridge and never reach the
renderer.

### Framing and backpressure

- Single line per message. Large payloads (base64 PTY batches, git
  diffs) stay on one line; no fragmentation for the PoC.
- Node stdio pipes provide flow control automatically. Existing PTY
  batching (`BATCH_MAX=64KB`, `BATCH_INTERVAL=8ms`, small-read flush)
  remains on the backend side and prevents firehose conditions.
- A malformed incoming line is logged and dropped; we do not attempt
  to resynchronize.

### Error shape

```
{ok: false, error: {message: string}}
```

Matches today's behavior across the Electron renderer boundary, which
already strips error class and stack. Richer shapes (see Deferred) can
be added later without protocol-breaking changes.

### Pending-request bookkeeping

- Monotonic request-id counter per backend session.
- Main keeps a `Map<id, {resolve, reject}>` of in-flight requests.
- On backend `exit` or `error` events, every pending request is
  rejected with a `BackendDisconnectedError`. This is parity
  preservation — in-process handlers cannot "crash mid-call," so
  ignoring this case would introduce a new hang mode.
- No per-request timeouts (matches today's `ipcMain.handle` behavior).
- No auto-respawn; backend death produces a blocking error dialog and
  exits the app.

## What moves, what stays

### Moves to backend (`electron/ipc/*` → `backend/`)

- `pty.ts` — node-pty sessions, docker mode, subscribers ring buffer.
- `git.ts` — all 1,599 lines; every worktree/branch/diff/commit/push/merge
  handler.
- `tasks.ts`, `persistence.ts` — state serialization.
- `plans.ts`, `steps.ts` — filesystem watchers.
- `agents.ts`, `ask-code.ts`, `ask-code-minimax.ts` — agent CLI
  wrappers.
- `coverage.ts`, `pr-checks.ts`, `validate.ts` — git/CI adjacent.
- `keybindings.ts` — reads/writes a user config file.
- `system-fonts.ts` — stays on backend for the PoC despite the Windows
  wart (see Deferred).
- `electron/remote/server.ts` — the WebSocket server for the phone
  viewer. Must live with the PTY sessions it streams.

### Stays in Electron main

- `BrowserWindow` creation; icon, frame, titleBarStyle per platform.
- `session.defaultSession.setPermissionRequestHandler` (mic / clipboard).
- `setWindowOpenHandler` and `will-navigate` handlers (external-link
  routing).
- `shell.openExternal`.
- Drag-region CSS injection in `did-finish-load`.
- App lifecycle hooks (`whenReady`, `before-quit`, `window-all-closed`).
- **Backend subprocess supervision** — the new responsibility: spawn,
  pipe, parse, forward.
- `fixEnv()` — the `bash -ilc` login-env resolver. Runs on macOS and
  Linux before backend spawn; backend inherits the enriched
  environment. Skipped on Windows (as today); the WSL distro's own
  `~/.bashrc` handles PATH for the backend.

### New files

- `electron/backend-bridge.ts` — main-side: spawn subprocess, JSON-RPC
  client, route renderer ↔ backend.
- `backend/main.ts` — backend entrypoint: JSON-RPC server, handler
  registry, wires up moved modules.
- `backend/rpc.ts` — shared RPC framing types (req/res/evt, id
  generation, line parsing).

### Preload and channels — unchanged

`preload.cjs` and `electron/ipc/channels.ts` stay as-is. Renderer has
no visibility into the architectural change.

## Data flow — PTY streaming

The highest-frequency traffic. Unchanged logic, one extra JSON hop.

```
pty.onData → batch → flush → backend emits evt "channel:<id>"
                                   ↓
                              Main bridge receives line, parses, forwards
                                   ↓
                              webContents.send('channel:<id>', msg)
                                   ↓
                              xterm in renderer
```

The PTY session's `subscribers` set (used for the remote-access
WebSocket) stays in the backend alongside the WebSocket server itself.
No cross-process coordination needed for remote clients.

### Remote-access WebSocket — known Windows wart

`electron/remote/server.ts:395` binds to `0.0.0.0:<port>`. On macOS
and Linux this exposes the port on the host's LAN interfaces; on
Windows with WSL2, binding inside WSL only exposes the port on WSL's
private NAT'd interface. Phone-from-LAN access does not work out of
the box on Windows. Localhost access (WSL2 bridges `localhost`) still
works.

For the PoC: accept the limitation. Documented; revisit when making
Windows a real platform.

## Lifecycle

### Startup

1. Electron `app.whenReady()` fires.
2. On macOS and Linux only: `fixEnv()` resolves login-shell environment
   into `process.env`.
3. Main spawns the backend subprocess (platform-specific command
   above).
4. Backend initializes handlers and emits
   `{"kind":"evt","channel":"_ready"}`.
5. Main receives `_ready`, creates the `BrowserWindow`, loads the UI.
6. If `_ready` does not arrive within ~5 s, an error dialog appears.
   On Windows the message suggests installing `node` inside WSL.

### Shutdown

1. User quits; `app.on('before-quit')` fires.
2. Main closes the backend's stdin, signaling graceful shutdown.
3. Backend reads EOF on stdin → flushes PTY buffers, stops watchers,
   kills any child docker containers (today's `killAllAgents` logic),
   exits.
4. Main waits up to ~2 s for the backend's `exit` event, then
   `SIGKILL`s.

### Unexpected backend exit

1. Main's subprocess `exit` (nonzero) or `error` event fires.
2. All pending requests rejected with `BackendDisconnectedError`.
3. Blocking error dialog.
4. App quits.

No auto-respawn for the PoC.

## Dev loop

### Windows

- Repo lives at `\\wsl$\<distro>\home\<user>\src\parallel-code` — one
  source tree, reachable from both Windows (UNC path) and WSL (native
  path).
- Frontend and backend have **separate `package.json` files** with
  independent dependency trees:
  - Root `package.json` → Electron main, preload, renderer
    (Vite / SolidJS / xterm).
  - `backend/package.json` → Node subprocess dependencies
    (`node-pty`, `ws`, git / fs utilities).
  - Separation is required because the two sides need platform-specific
    native-module prebuilds that cannot coexist in a single
    `node_modules` tree.
- **Two `npm install` runs required**, each populating a separate
  `node_modules`:
  - From Windows, at repo root: Windows prebuilds for Electron
    main / renderer.
  - From inside WSL, in `backend/`: Linux prebuilds for `node-pty`
    and friends.
- `npm run dev` (invoked from Windows): starts Vite + Electron as
  today. Electron main spawns
  `wsl.exe -- node /home/<user>/src/parallel-code/dist-electron-backend/main.js`.

### macOS / Linux

- No user-visible change. Internally, `npm run dev` now also compiles
  the backend and Electron main spawns it as a local `node`
  subprocess.
- `concurrently -k` in the existing dev script chains the new backend
  compile step.

### Backend build step

- New `backend/tsconfig.json` (or a split-output variant of
  `electron/tsconfig.json`) compiles to `dist-electron-backend/`.
- `tsx` / runtime TypeScript execution considered and rejected: adds a
  runtime dep inside WSL for no material gain.

### Hot reload

- For the PoC: backend changes trigger a full app restart
  (kill-and-respawn). Simpler; no state-migration surface.
- Subprocess-only restart with handler re-initialization is a future
  improvement.

## Packaging

Out of scope for the PoC. Development on Windows is done from a
WSL-hosted checkout; no installer is produced. Notes for the future:

- `electron-builder` config will need `backend/` compiled output and
  `backend/package.json` / `node_modules` bundled.
- On Windows, backend files shipped via the installer would land on a
  Windows path and need translation to `\\wsl$\...` (or a copy into
  WSL on first launch) before `wsl.exe node` can read them.
- Linux-prebuild native modules would be bundled alongside Windows
  ones.

## Testing

- Existing unit tests (`vitest`: `user-shell.test.ts`, `git.test.ts`,
  `pty.test.ts`, `pr-checks.test.ts`, etc.) continue to test pure
  logic against the moved modules in `backend/`. Paths change; imports
  change; logic does not.
- New: a lightweight integration test that starts the backend as a
  real subprocess, sends a handful of requests, asserts responses and
  events. Catches RPC framing regressions.
- No automated Windows / WSL CI for the PoC; manual verification by
  the PoC author.

## Deferred — not in PoC scope

Explicitly out of scope. Each of these is a separate change once the
PoC is validated.

- **WSL distro selection UI.** Default distro only; future:
  per-settings or per-project override.
- **Bundled Linux Node + Linux prebuilds in a Windows installer.** PoC
  requires user to have `node` inside WSL.
- **Windows installer / packaging story** in general.
- **Richer error shape** (`code`, `stack`) forwarded to renderer.
- **Per-call `AbortSignal` / timeout support** on RPC calls.
- **Backend supervision** with auto-restart + in-flight request
  replay.
- **Structured logging pipeline** across the process boundary.
- **Move `system-fonts` to renderer.** Natural home architecturally;
  separate change with its own testing story (canvas detection vs
  `fc-list` fidelity on macOS / Linux).
- **Remote-access WebSocket on Windows LAN.** Requires `netsh
  portproxy` shim or WSL2 mirrored networking.
- **Backend hot-reload in dev.** PoC uses full app restart on backend
  changes.
- **"Real Windows" native backend** (no WSL). Future direction; hybrid
  architecture preserves the option by swapping the spawn command.
- **Repos on Windows filesystem** (`/mnt/c/...`). PoC is
  WSL-filesystem-only; performance and symlink semantics on DrvFs are
  known problems to address separately if ever.

## Open questions

- `process.execPath` with `ELECTRON_RUN_AS_NODE=1` vs a
  separately-installed `node` on macOS and Linux during dev: verify
  behavior with Electron 40 before committing to reusing the bundled
  runtime.
- Exact shape of the `_ready` handshake — whether to include handler
  registry metadata or keep it opaque.
- Whether to keep `backend/` at the repo root or under
  `electron/backend/`. Affects `tsconfig` layouts and import paths;
  decide during implementation.
