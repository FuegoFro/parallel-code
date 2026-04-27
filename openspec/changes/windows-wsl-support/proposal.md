# Windows + WSL Support

## Why

The app currently runs only on macOS and Linux, with all backend work
(PTY sessions, git, filesystem watchers, persistence) executing
in-process on the Electron main process. Windows users are blocked
entirely.

Running the backend in-process on Windows would require a Windows-native
rewrite of every shell, git, and symlink interaction — most of the app's
behavior. Supporting Windows by wrapping every `node-pty` and
`execFile('git', …)` call in `wsl.exe` indirection would introduce a
permanent path-translation tax and symlink fragility on every handler.

Instead, extract the backend into a separate Node.js subprocess on all
platforms, so it can be spawned *inside WSL* on Windows and keep running
as pure Linux Node. One backend code path serves macOS, Linux, and
Windows.

## What changes

- Backend logic currently in `electron/ipc/*` moves into a new
  `backend/` subtree that runs as a separate Node.js subprocess.
- Electron main becomes a thin bridge: spawns the backend, forwards
  renderer IPC calls as JSON-RPC over stdio, re-emits backend events
  back to the renderer.
- On macOS and Linux the backend runs as `process.execPath` with
  `ELECTRON_RUN_AS_NODE=1`.
- On Windows the backend runs as `wsl.exe -- node <path>` inside the
  user's default WSL distro.
- Renderer and preload contracts are unchanged; the `IPC` channel enum
  and `ALLOWED_CHANNELS` remain the single source of truth.
- User-observable behavior is unchanged on macOS and Linux.

## Impact

- **Scope:** proof of concept. Single-machine development on Windows.
  Not a shippable release.
- **New capability:** `windows-platform-support` — describes Windows
  launch requirements and known limitations.
- **Architectural change:** every existing IPC handler moves process.
  Preserves external behavior by design; all existing unit tests
  continue to exercise the moved logic.
- **New surface:** RPC bridge between Electron main and backend
  subprocess (`electron/backend-bridge.ts`, `backend/main.ts`,
  `backend/rpc.ts`).
- **Deferred for later changes:** WSL distro selection UI, bundled
  Linux Node in a Windows installer, richer RPC error shape, backend
  auto-restart, backend hot-reload in dev, remote-access networking on
  Windows LAN, `system-fonts` move to renderer.

## Non-goals

- Shippable Windows installer or packaging story.
- Native Windows backend (PowerShell / cmd without WSL).
- Repos on the Windows filesystem (`/mnt/c/...`). WSL-hosted repos only.
- Remote-access phone viewer reachable from other devices on Windows.
