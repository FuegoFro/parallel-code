# Windows Platform Support Specification

## ADDED Requirements

### Requirement: The app launches on Windows with a WSL-hosted backend

The app SHALL launch and expose its full UI on Windows when the user
has WSL installed with a default distribution that includes a `node`
binary on `PATH`. All backend-owned behavior (PTY sessions, git,
worktrees, persistence, plans and steps watchers, agent CLI
invocations) SHALL execute inside that WSL distribution, not on the
Windows host.

#### Scenario: Backend is ready before the main window is shown

- **WHEN** the app starts on Windows
- **AND** `wsl.exe` is available and a default distribution is
  configured
- **AND** the default distribution has `node` on `PATH`
- **THEN** Electron main spawns the backend as
  `wsl.exe -- node <backend entry>`
- **AND** the main window is not created until the backend emits its
  ready signal

#### Scenario: Backend unreachable produces a blocking error

- **WHEN** the app starts on Windows
- **AND** `wsl.exe` is missing, no default distribution is configured,
  or `node` is not on `PATH` inside the distribution
- **THEN** the app surfaces a blocking error dialog naming the
  unavailable dependency
- **AND** the main window is not created
- **AND** the app exits after the user dismisses the dialog

### Requirement: Repository paths on Windows are WSL-hosted

The app SHALL treat all repository paths on Windows as paths inside
the WSL filesystem. Path values exchanged between the renderer and the
backend SHALL be WSL-native POSIX paths (e.g.
`/home/<user>/src/<repo>`). The app SHALL NOT translate Windows paths
(`C:\...`) or UNC paths (`\\wsl$\...`) into POSIX paths automatically.

#### Scenario: Folder picker rejects a Windows-filesystem path

- **WHEN** the user selects a folder whose canonical path begins with
  `/mnt/c/`, `/mnt/d/`, or any other `/mnt/<letter>/` prefix
- **THEN** the folder is rejected with a message explaining that the
  PoC supports only WSL-hosted repositories
- **AND** no task is created against that path

#### Scenario: Worktree creation uses POSIX paths end-to-end

- **WHEN** the backend creates a worktree for a task on Windows
- **THEN** the worktree path recorded in persistence is a POSIX path
- **AND** subsequent operations that reference the worktree path use
  the same POSIX string

### Requirement: Unexpected backend exit halts the app

The app SHALL reject all in-flight renderer calls and exit when the
backend subprocess exits or emits an `error` event unexpectedly. The
app SHALL NOT attempt to restart the backend automatically.

#### Scenario: Backend exits while a renderer call is pending

- **WHEN** the renderer has invoked an IPC channel whose response has
  not yet arrived
- **AND** the backend subprocess emits `exit` with any code, or
  `error`
- **THEN** the pending renderer call rejects with a
  `BackendDisconnectedError`
- **AND** a blocking error dialog appears
- **AND** the app exits after the dialog is dismissed

### Requirement: Remote-access server on Windows is localhost-only

The remote-access WebSocket server SHALL continue to bind to
`0.0.0.0` inside the backend process. On Windows the app SHALL treat
this binding as localhost-only for the PoC and SHALL NOT advertise
LAN-reachable URLs in its share UI when the backend is running inside
WSL.

#### Scenario: Share UI on Windows shows only the localhost URL

- **WHEN** the user opens the remote-access share surface on Windows
- **THEN** the UI shows a URL whose host is `localhost` or `127.0.0.1`
- **AND** the UI does not show URLs derived from the host's Wi-Fi or
  Tailscale interfaces
- **AND** a note explains that LAN access requires additional setup
  not included in the PoC

#### Scenario: Share UI on macOS and Linux is unchanged

- **WHEN** the user opens the remote-access share surface on macOS or
  Linux
- **THEN** the UI shows the same LAN and Tailscale URLs it shows today
