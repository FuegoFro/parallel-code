# Windows + WSL Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract the Electron backend (PTY, git, watchers, persistence) into a separate Node.js subprocess on all platforms, and spawn that subprocess through `wsl.exe` on Windows so the app runs there with WSL providing the Linux runtime.

**Architecture:** Electron main becomes a thin JSON-RPC bridge over stdio. The backend is a standalone Node process: `process.execPath` + `ELECTRON_RUN_AS_NODE=1` on macOS / Linux; `wsl.exe -- node` on Windows. One backend code path; no path translation; the renderer contract is unchanged.

**Tech Stack:** Electron 40, Node.js, TypeScript (strict), Vitest, node-pty, SolidJS (renderer — untouched).

---

## File structure

**New files:**
- `backend/package.json` — Linux-side deps for the Windows install path.
- `backend/tsconfig.json` — extends `electron/tsconfig.json`, outputs to `dist-electron-backend/`.
- `backend/rpc.ts` — wire-format types (`ReqMessage`, `ResMessage`, `EvtMessage`), monotonic id generator, pure `parseLines` / `encodeMessage`.
- `backend/rpc.test.ts` — unit tests for framing and id generator.
- `backend/registry.ts` — `register(channel, handler)`, `emit(channel, payload)`, `dispatch(req)`.
- `backend/registry.test.ts` — unit tests for dispatch and error shaping.
- `backend/main.ts` — entrypoint: stdin line reader → dispatch; stdout writer; `_ready` handshake; EOF → graceful shutdown.
- `backend/main.test.ts` — spawn-the-real-backend integration test.
- `backend/handlers/` — one file per migrated module (moved from `electron/ipc/`), plus `index.ts` that wires every handler into the registry.
- `electron/backend-bridge.ts` — main-side RPC client: spawn, pending map, event forwarder, disconnect-rejection.
- `electron/backend-bridge.test.ts` — bridge unit tests using an in-memory child stub.

**Modified files:**
- `electron/main.ts` — creates the bridge before the window; wires `ipcMain.handle` for each IPC channel to `bridge.invoke`; wires bridge events to `win.webContents.send`.
- `electron/ipc/register.ts` — becomes `electron/bridge-wiring.ts` (renamed): only contains channel → `bridge.invoke` wiring, no handler logic.
- `electron/tsconfig.json` — unchanged or tightens `exclude` to skip `backend/`.
- `vitest.config.ts` — add `backend/**/*.test.ts` to `include`.
- `package.json` — new `compile:backend` script; `dev` and `build` chain it.
- `src/components/TaskBranchInfoBar.tsx` and related share-UI code — add Windows-only "localhost only" copy (exact file confirmed during Task 18).

**Deleted at the end:**
- `electron/ipc/pty.ts`, `git.ts`, `tasks.ts`, `persistence.ts`, `plans.ts`, `steps.ts`, `agents.ts`, `ask-code.ts`, `ask-code-minimax.ts`, `coverage.ts`, `pr-checks.ts`, `validate.ts`, `keybindings.ts`, `system-fonts.ts` — moved to `backend/handlers/`.
- `electron/remote/server.ts`, `protocol.ts`, `ring-buffer.ts` — moved to `backend/remote/`.
- `electron/ipc/__tests__/keybindings.test.ts` and every `*.test.ts` under `electron/ipc/` — moved alongside their source files.

---

## Task 1: Backend project skeleton and build wiring

**Files:**
- Create: `backend/package.json`
- Create: `backend/tsconfig.json`
- Create: `backend/main.ts` (stub)
- Modify: `package.json` (root)
- Modify: `vitest.config.ts`

- [ ] **Step 1: Create `backend/package.json` with the native deps the backend will need.**

```json
{
  "name": "parallel-code-backend",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "../dist-electron-backend/main.js",
  "dependencies": {
    "node-pty": "^1.1.0",
    "ws": "^8.19.0"
  }
}
```

Notes: used only when installing inside WSL (`cd backend && npm install`). On macOS / Linux we resolve these from the root `node_modules` because ELECTRON_RUN_AS_NODE reuses Electron's prebuilt native modules.

- [ ] **Step 2: Create `backend/tsconfig.json` extending Electron's.**

```json
{
  "extends": "../electron/tsconfig.json",
  "compilerOptions": {
    "outDir": "../dist-electron-backend",
    "rootDir": "..",
    "composite": false
  },
  "include": ["./**/*.ts", "../electron/ipc/channels.ts", "../src/ipc/types.ts"],
  "exclude": ["./**/*.test.ts"]
}
```

Notes: `rootDir: ".."` so we can reuse the `IPC` enum and the renderer-facing payload types without duplication.

- [ ] **Step 3: Create `backend/main.ts` stub — just enough to compile.**

```ts
// Entry point for the backend subprocess. Filled in by Task 4.
console.error('[backend] starting');
```

- [ ] **Step 4: Add the backend compile step to root `package.json` scripts.**

Edit the `scripts` block to chain backend compilation:

```json
"compile:backend": "tsc -p backend/tsconfig.json",
"compile": "tsc -p electron/tsconfig.json && npm run compile:backend",
```

Leave `dev` and `build` as-is for now; they already call `npm run compile`.

- [ ] **Step 5: Include backend tests in vitest.**

Modify `vitest.config.ts` — change `include` to:

```ts
include: ['src/**/*.test.ts', 'electron/**/*.test.ts', 'backend/**/*.test.ts'],
```

- [ ] **Step 6: Run the build to confirm the skeleton compiles.**

```bash
npm run compile
```

Expected: `dist-electron/` and `dist-electron-backend/main.js` both exist. No TypeScript errors.

- [ ] **Step 7: Commit.**

```bash
git add backend/ package.json vitest.config.ts
git commit -m "build: add empty backend project skeleton"
```

---

## Task 2: RPC protocol — framing, types, id generator

**Files:**
- Create: `backend/rpc.ts`
- Create: `backend/rpc.test.ts`

- [ ] **Step 1: Write failing tests for line framing.**

Create `backend/rpc.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  type Message,
  createIdGenerator,
  encodeMessage,
  createLineParser,
} from './rpc.js';

describe('encodeMessage', () => {
  it('encodes a message as one JSON line terminated by \\n', () => {
    const msg: Message = { kind: 'req', id: '1', channel: 'ping', args: [] };
    expect(encodeMessage(msg)).toBe(JSON.stringify(msg) + '\n');
  });
});

describe('createLineParser', () => {
  it('parses a single complete line', () => {
    const parser = createLineParser();
    const msgs = parser.push(Buffer.from('{"kind":"evt","channel":"x","payload":1}\n'));
    expect(msgs).toEqual([{ kind: 'evt', channel: 'x', payload: 1 }]);
  });

  it('buffers a partial line across pushes', () => {
    const parser = createLineParser();
    expect(parser.push(Buffer.from('{"kind":"evt","channel":"a",'))).toEqual([]);
    expect(parser.push(Buffer.from('"payload":2}\n'))).toEqual([
      { kind: 'evt', channel: 'a', payload: 2 },
    ]);
  });

  it('parses multiple messages in one chunk', () => {
    const parser = createLineParser();
    const chunk = Buffer.from(
      '{"kind":"evt","channel":"a","payload":1}\n' +
        '{"kind":"evt","channel":"b","payload":2}\n',
    );
    expect(parser.push(chunk)).toEqual([
      { kind: 'evt', channel: 'a', payload: 1 },
      { kind: 'evt', channel: 'b', payload: 2 },
    ]);
  });

  it('drops malformed lines and continues', () => {
    const parser = createLineParser();
    const msgs = parser.push(Buffer.from('not json\n{"kind":"evt","channel":"x","payload":3}\n'));
    expect(msgs).toEqual([{ kind: 'evt', channel: 'x', payload: 3 }]);
  });
});

describe('createIdGenerator', () => {
  it('produces monotonically increasing string ids', () => {
    const next = createIdGenerator();
    expect(next()).toBe('1');
    expect(next()).toBe('2');
    expect(next()).toBe('3');
  });
});
```

- [ ] **Step 2: Run the test file and confirm failure.**

```bash
npx vitest run backend/rpc.test.ts
```

Expected: FAIL — `Cannot find module './rpc.js'`.

- [ ] **Step 3: Implement `backend/rpc.ts`.**

```ts
export interface ReqMessage {
  kind: 'req';
  id: string;
  channel: string;
  args: unknown[];
}

export interface ResMessage {
  kind: 'res';
  id: string;
  ok: boolean;
  value?: unknown;
  error?: { message: string };
}

export interface EvtMessage {
  kind: 'evt';
  channel: string;
  payload: unknown;
}

export type Message = ReqMessage | ResMessage | EvtMessage;

export function encodeMessage(msg: Message): string {
  return JSON.stringify(msg) + '\n';
}

export function createIdGenerator(): () => string {
  let n = 0;
  return () => String(++n);
}

export interface LineParser {
  push(chunk: Buffer): Message[];
}

export function createLineParser(): LineParser {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk.toString('utf8');
      const out: Message[] = [];
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          out.push(JSON.parse(line) as Message);
        } catch {
          // Malformed line — log and drop. stderr in prod; silent in tests.
          if (process.env.NODE_ENV !== 'test') {
            console.error('[rpc] malformed line dropped:', line);
          }
        }
      }
      return out;
    },
  };
}
```

- [ ] **Step 4: Run tests to confirm they pass.**

```bash
npx vitest run backend/rpc.test.ts
```

Expected: all 5 tests pass.

- [ ] **Step 5: Commit.**

```bash
git add backend/rpc.ts backend/rpc.test.ts
git commit -m "feat(backend): add JSON-RPC framing and message types"
```

---

## Task 3: Handler registry and event emitter

**Files:**
- Create: `backend/registry.ts`
- Create: `backend/registry.test.ts`

- [ ] **Step 1: Write failing tests for the registry.**

Create `backend/registry.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRegistry } from './registry.js';
import type { Message } from './rpc.js';

describe('createRegistry', () => {
  let outgoing: Message[];
  let send: (m: Message) => void;

  beforeEach(() => {
    outgoing = [];
    send = (m) => void outgoing.push(m);
  });

  it('routes a request to its registered handler and sends a res message', async () => {
    const reg = createRegistry(send);
    reg.register('add', (a: number, b: number) => a + b);
    await reg.dispatch({ kind: 'req', id: '1', channel: 'add', args: [2, 3] });
    expect(outgoing).toEqual([{ kind: 'res', id: '1', ok: true, value: 5 }]);
  });

  it('awaits async handlers', async () => {
    const reg = createRegistry(send);
    reg.register('wait', async (n: number) => n * 2);
    await reg.dispatch({ kind: 'req', id: '2', channel: 'wait', args: [7] });
    expect(outgoing).toEqual([{ kind: 'res', id: '2', ok: true, value: 14 }]);
  });

  it('reports thrown errors as ok: false with the message', async () => {
    const reg = createRegistry(send);
    reg.register('boom', () => {
      throw new Error('nope');
    });
    await reg.dispatch({ kind: 'req', id: '3', channel: 'boom', args: [] });
    expect(outgoing).toEqual([
      { kind: 'res', id: '3', ok: false, error: { message: 'nope' } },
    ]);
  });

  it('reports unknown channels as errors', async () => {
    const reg = createRegistry(send);
    await reg.dispatch({ kind: 'req', id: '4', channel: 'missing', args: [] });
    expect(outgoing).toEqual([
      {
        kind: 'res',
        id: '4',
        ok: false,
        error: { message: 'unknown channel: missing' },
      },
    ]);
  });

  it('emit() writes an evt message to the send sink', () => {
    const reg = createRegistry(send);
    reg.emit('pty:data', { agentId: 'a', data: 'xxx' });
    expect(outgoing).toEqual([
      { kind: 'evt', channel: 'pty:data', payload: { agentId: 'a', data: 'xxx' } },
    ]);
  });
});
```

- [ ] **Step 2: Run test file and confirm failure.**

```bash
npx vitest run backend/registry.test.ts
```

Expected: FAIL — `Cannot find module './registry.js'`.

- [ ] **Step 3: Implement `backend/registry.ts`.**

```ts
import type { Message, ReqMessage, ResMessage, EvtMessage } from './rpc.js';

export type Handler = (...args: unknown[]) => unknown | Promise<unknown>;

export interface Registry {
  register(channel: string, handler: Handler): void;
  emit(channel: string, payload: unknown): void;
  dispatch(req: ReqMessage): Promise<void>;
}

export function createRegistry(send: (msg: Message) => void): Registry {
  const handlers = new Map<string, Handler>();

  async function dispatch(req: ReqMessage): Promise<void> {
    const h = handlers.get(req.channel);
    let res: ResMessage;
    if (!h) {
      res = {
        kind: 'res',
        id: req.id,
        ok: false,
        error: { message: `unknown channel: ${req.channel}` },
      };
    } else {
      try {
        const value = await h(...req.args);
        res = { kind: 'res', id: req.id, ok: true, value };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res = { kind: 'res', id: req.id, ok: false, error: { message } };
      }
    }
    send(res);
  }

  function emit(channel: string, payload: unknown): void {
    const evt: EvtMessage = { kind: 'evt', channel, payload };
    send(evt);
  }

  function register(channel: string, handler: Handler): void {
    if (handlers.has(channel)) {
      throw new Error(`channel already registered: ${channel}`);
    }
    handlers.set(channel, handler);
  }

  return { register, emit, dispatch };
}
```

- [ ] **Step 4: Run tests to confirm they pass.**

```bash
npx vitest run backend/registry.test.ts
```

Expected: all 5 tests pass.

- [ ] **Step 5: Commit.**

```bash
git add backend/registry.ts backend/registry.test.ts
git commit -m "feat(backend): add handler registry with emit and dispatch"
```

---

## Task 4: Backend entrypoint — stdin reader, dispatch loop, `_ready`, graceful shutdown

**Files:**
- Modify: `backend/main.ts`
- Create: `backend/main.test.ts`

- [ ] **Step 1: Write an integration test that spawns the real backend and pings it.**

Create `backend/main.test.ts`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { resolve } from 'path';
import { createLineParser, encodeMessage, type Message } from './rpc.js';

const BACKEND_ENTRY = resolve(__dirname, '../dist-electron-backend/backend/main.js');

function spawnBackend(): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [BACKEND_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function readAllMessages(proc: ChildProcessWithoutNullStreams): Promise<Message[]> {
  const parser = createLineParser();
  const out: Message[] = [];
  return new Promise((resolve, reject) => {
    proc.stdout.on('data', (chunk: Buffer) => {
      for (const m of parser.push(chunk)) out.push(m);
    });
    proc.on('exit', () => resolve(out));
    proc.on('error', reject);
  });
}

describe('backend entrypoint', () => {
  let proc: ChildProcessWithoutNullStreams | null = null;

  afterEach(() => {
    if (proc && !proc.killed) proc.kill('SIGKILL');
    proc = null;
  });

  it('emits _ready on startup and responds to _ping with a pong', async () => {
    proc = spawnBackend();
    const msgs = readAllMessages(proc);
    proc.stdin.write(encodeMessage({ kind: 'req', id: '1', channel: '_ping', args: [] }));
    // Closing stdin triggers graceful shutdown after the ping response is flushed.
    proc.stdin.end();
    const received = await msgs;
    expect(received).toContainEqual({ kind: 'evt', channel: '_ready', payload: null });
    expect(received).toContainEqual({ kind: 'res', id: '1', ok: true, value: 'pong' });
  });
});
```

Notes: the test requires `npm run compile:backend` to have produced `dist-electron-backend/backend/main.js` first. Vitest runs after compile in our scripts; for ad-hoc runs use `npm run compile:backend && npx vitest run backend/main.test.ts`.

- [ ] **Step 2: Run the test and confirm failure.**

```bash
npm run compile:backend && npx vitest run backend/main.test.ts
```

Expected: FAIL — backend produces no output or exits immediately.

- [ ] **Step 3: Implement `backend/main.ts`.**

```ts
import { createLineParser, encodeMessage, type Message } from './rpc.js';
import { createRegistry } from './registry.js';

function writeMessage(msg: Message): void {
  process.stdout.write(encodeMessage(msg));
}

const registry = createRegistry(writeMessage);

// Minimal built-in handler used by the bridge handshake test.
registry.register('_ping', () => 'pong');

const parser = createLineParser();
process.stdin.on('data', (chunk: Buffer) => {
  for (const msg of parser.push(chunk)) {
    if (msg.kind === 'req') {
      void registry.dispatch(msg);
    }
    // res / evt from main are unexpected today; ignore.
  }
});

process.stdin.on('end', () => {
  // Graceful shutdown: stop accepting new input, let in-flight dispatches
  // drain (they already wrote their responses), then exit.
  process.exit(0);
});

process.on('SIGTERM', () => process.exit(0));

// Signal readiness once all handlers are registered.
registry.emit('_ready', null);

// Export for handler modules to use during Task 7+ migrations.
export { registry };
```

- [ ] **Step 4: Run tests to confirm they pass.**

```bash
npm run compile:backend && npx vitest run backend/main.test.ts
```

Expected: the one test passes.

- [ ] **Step 5: Commit.**

```bash
git add backend/main.ts backend/main.test.ts
git commit -m "feat(backend): add entrypoint with _ready handshake and _ping"
```

---

## Task 5: Electron-side bridge — spawn, invoke, event forwarder, disconnect rejection

**Files:**
- Create: `electron/backend-bridge.ts`
- Create: `electron/backend-bridge.test.ts`

- [ ] **Step 1: Write failing tests for the bridge using a fake child process.**

Create `electron/backend-bridge.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';
import { createBridge } from './backend-bridge.js';
import { encodeMessage } from '../backend/rpc.js';

function makeFakeChild(): {
  child: EventEmitter & { stdin: Writable; stdout: Readable; stderr: Readable; kill: () => void };
  sendFromBackend: (line: string) => void;
  captureToBackend: () => string[];
} {
  const captured: string[] = [];
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      captured.push(chunk.toString('utf8'));
      cb();
    },
  });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill: () => {},
  });
  return {
    child,
    sendFromBackend: (line: string) => stdout.push(line),
    captureToBackend: () => captured,
  };
}

describe('createBridge', () => {
  it('resolves invoke() when a matching res arrives', async () => {
    const fake = makeFakeChild();
    const bridge = createBridge({ spawn: () => fake.child });
    await bridge.waitForReady();
    // Simulate backend ready
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));

    const promise = bridge.invoke<string>('ping', []);
    // Give the bridge a tick to write the request
    await new Promise((r) => setImmediate(r));
    const wire = fake.captureToBackend().join('');
    expect(wire).toContain('"channel":"ping"');

    // Extract the id the bridge used and send a matching response.
    const req = JSON.parse(wire.trim());
    fake.sendFromBackend(
      encodeMessage({ kind: 'res', id: req.id, ok: true, value: 'pong' }),
    );
    await expect(promise).resolves.toBe('pong');
  });

  it('rejects invoke() when a matching res has ok: false', async () => {
    const fake = makeFakeChild();
    const bridge = createBridge({ spawn: () => fake.child });
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
    const promise = bridge.invoke('boom', []);
    await new Promise((r) => setImmediate(r));
    const req = JSON.parse(fake.captureToBackend().join('').trim());
    fake.sendFromBackend(
      encodeMessage({
        kind: 'res',
        id: req.id,
        ok: false,
        error: { message: 'nope' },
      }),
    );
    await expect(promise).rejects.toThrow('nope');
  });

  it('forwards events to channel listeners', async () => {
    const fake = makeFakeChild();
    const bridge = createBridge({ spawn: () => fake.child });
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
    const received: unknown[] = [];
    bridge.on('pty:data', (p) => received.push(p));
    fake.sendFromBackend(
      encodeMessage({ kind: 'evt', channel: 'pty:data', payload: { n: 1 } }),
    );
    expect(received).toEqual([{ n: 1 }]);
  });

  it('rejects pending invokes when the backend exits', async () => {
    const fake = makeFakeChild();
    const bridge = createBridge({ spawn: () => fake.child });
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
    const promise = bridge.invoke('slow', []);
    fake.child.emit('exit', 0, null);
    await expect(promise).rejects.toThrow(/disconnected/i);
  });
});
```

- [ ] **Step 2: Run test file and confirm failure.**

```bash
npx vitest run electron/backend-bridge.test.ts
```

Expected: FAIL — `Cannot find module './backend-bridge.js'`.

- [ ] **Step 3: Implement `electron/backend-bridge.ts`.**

```ts
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { spawn as childSpawn } from 'child_process';
import {
  createIdGenerator,
  createLineParser,
  encodeMessage,
  type Message,
} from '../backend/rpc.js';

export class BackendDisconnectedError extends Error {
  constructor() {
    super('backend disconnected');
    this.name = 'BackendDisconnectedError';
  }
}

export interface Bridge {
  invoke<T = unknown>(channel: string, args: unknown[]): Promise<T>;
  on(channel: string, handler: (payload: unknown) => void): () => void;
  waitForReady(timeoutMs?: number): Promise<void>;
  dispose(): Promise<void>;
}

type SpawnFn = () => Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'on' | 'once'> & EventEmitter;

export interface BridgeOpts {
  spawn?: SpawnFn;
}

export function createBridge(opts: BridgeOpts = {}): Bridge {
  const child = (opts.spawn ?? defaultSpawn)();
  const parser = createLineParser();
  const nextId = createIdGenerator();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const events = new EventEmitter();
  let readyPromise: Promise<void>;
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  readyPromise = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  let disposed = false;

  function rejectAllPending(err: Error): void {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  }

  function handleMessage(msg: Message): void {
    if (msg.kind === 'res') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error?.message ?? 'unknown error'));
    } else if (msg.kind === 'evt') {
      if (msg.channel === '_ready') {
        resolveReady();
      } else {
        events.emit(msg.channel, msg.payload);
      }
    }
  }

  if (child.stdout) {
    child.stdout.on('data', (chunk: Buffer) => {
      for (const m of parser.push(chunk)) handleMessage(m);
    });
  }
  if (child.stderr) {
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write('[backend] ' + chunk.toString('utf8'));
    });
  }
  child.on('error', (err: Error) => {
    rejectReady(err);
    rejectAllPending(err);
  });
  child.on('exit', () => {
    const err = new BackendDisconnectedError();
    rejectReady(err);
    rejectAllPending(err);
  });

  function invoke<T>(channel: string, args: unknown[]): Promise<T> {
    if (disposed) return Promise.reject(new BackendDisconnectedError());
    const id = nextId();
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.stdin?.write(encodeMessage({ kind: 'req', id, channel, args }));
    });
  }

  function on(channel: string, handler: (payload: unknown) => void): () => void {
    events.on(channel, handler);
    return () => events.off(channel, handler);
  }

  async function waitForReady(timeoutMs = 5000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(
        () => rej(new Error(`backend did not become ready within ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    try {
      await Promise.race([readyPromise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function dispose(): Promise<void> {
    disposed = true;
    child.stdin?.end();
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already dead */
        }
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(fallback);
        resolve();
      });
    });
  }

  return { invoke, on, waitForReady, dispose };
}

function defaultSpawn() {
  // Placeholder — the real platform-specific spawn is wired in Task 16.
  // Importing this without overriding will fail loudly.
  throw new Error(
    'defaultSpawn not implemented — pass opts.spawn or wait until Task 16 wires the platform-specific spawn',
  );
}
```

- [ ] **Step 4: Run tests to confirm they pass.**

```bash
npx vitest run electron/backend-bridge.test.ts
```

Expected: all 4 tests pass.

- [ ] **Step 5: Commit.**

```bash
git add electron/backend-bridge.ts electron/backend-bridge.test.ts
git commit -m "feat(electron): add JSON-RPC bridge to backend subprocess"
```

---

## Task 6: Wire bridge into Electron main with end-to-end `_ping`

**Files:**
- Modify: `electron/main.ts`
- Modify: `electron/backend-bridge.ts` (defaultSpawn implementation)
- Create: `electron/backend-bridge.integration.test.ts`

- [ ] **Step 1: Replace the placeholder `defaultSpawn` in `electron/backend-bridge.ts` with a real spawn using `ELECTRON_RUN_AS_NODE`.**

Edit `defaultSpawn` at the bottom of the file:

```ts
import { resolve } from 'path';

function defaultSpawn() {
  const backendEntry = resolve(__dirname, '../dist-electron-backend/backend/main.js');
  const child = childSpawn(process.execPath, [backendEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
  return child;
}
```

(Windows-specific spawn is added in Task 16; for now, default spawn is the mac / Linux path.)

- [ ] **Step 2: Write an integration test that spawns the real backend end-to-end.**

Create `electron/backend-bridge.integration.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { createBridge } from './backend-bridge.js';

describe('bridge end-to-end', () => {
  it('spawns backend and round-trips a _ping', async () => {
    const bridge = createBridge();
    try {
      await bridge.waitForReady();
      const result = await bridge.invoke<string>('_ping', []);
      expect(result).toBe('pong');
    } finally {
      await bridge.dispose();
    }
  });
});
```

- [ ] **Step 3: Run the integration test.**

```bash
npm run compile && npx vitest run electron/backend-bridge.integration.test.ts
```

Expected: PASS — the real backend subprocess responds to `_ping`.

- [ ] **Step 4: Replace the handler-registration call in `electron/main.ts` with a bridge handoff (ping only for now).**

Edit `electron/main.ts`. Replace the `registerAllHandlers(mainWindow);` line (currently at `electron/main.ts:127`) with a temporary bridge-based wiring:

```ts
import { createBridge, type Bridge } from './backend-bridge.js';
import { ipcMain } from 'electron';

let bridge: Bridge | null = null;

async function startBridge(): Promise<Bridge> {
  const b = createBridge();
  await b.waitForReady();
  // Temporary: ping channel exposed to renderer for end-to-end verification.
  ipcMain.handle('_ping', () => b.invoke('_ping', []));
  return b;
}
```

Inside `app.whenReady().then(...)`:

```ts
app.whenReady().then(async () => {
  // (existing permission handler code stays here)
  bridge = await startBridge();
  createWindow();
});
```

Comment out (do not delete yet) the `registerAllHandlers(mainWindow)` call and its import — they come back with migrated handlers in later tasks.

Change `before-quit`:

```ts
app.on('before-quit', async () => {
  if (bridge) await bridge.dispose();
  // Existing stopAll* calls stay until their handlers move.
});
```

- [ ] **Step 5: Boot the app in dev and confirm the window opens and backend is alive.**

```bash
npm run dev
```

Expected: the window opens. The console (or devtools) shows no backend errors. `console.log(await window.electronAPI.invoke?.('_ping'))` in devtools returns `'pong'` (or a similar manual check if the preload doesn't expose arbitrary channels — if it doesn't, verify via main-process log only).

- [ ] **Step 6: Commit.**

```bash
git add electron/main.ts electron/backend-bridge.ts electron/backend-bridge.integration.test.ts
git commit -m "feat(electron): spawn backend subprocess and round-trip _ping"
```

---

## Task 7: Pilot migration — move `system-fonts` handler to backend

**Files:**
- Create: `backend/handlers/system-fonts.ts`
- Create: `backend/handlers/index.ts`
- Modify: `backend/main.ts`
- Modify: `electron/ipc/register.ts`
- Delete: `electron/ipc/system-fonts.ts`

This task validates the full migration pattern on a tiny, self-contained handler before we touch the big ones.

- [ ] **Step 1: Write an integration test asserting the backend serves `IPC.GetSystemFonts`.**

Create `backend/handlers/system-fonts.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { createBridge } from '../../electron/backend-bridge.js';
import { IPC } from '../../electron/ipc/channels.js';

describe('system-fonts handler (via bridge)', () => {
  it('returns an array of strings', async () => {
    const bridge = createBridge();
    try {
      await bridge.waitForReady();
      const fonts = await bridge.invoke<string[]>(IPC.GetSystemFonts, []);
      expect(Array.isArray(fonts)).toBe(true);
      for (const f of fonts) expect(typeof f).toBe('string');
    } finally {
      await bridge.dispose();
    }
  });
});
```

- [ ] **Step 2: Run the test and confirm failure.**

```bash
npm run compile && npx vitest run backend/handlers/system-fonts.test.ts
```

Expected: FAIL — `unknown channel: get_system_fonts`.

- [ ] **Step 3: Create `backend/handlers/system-fonts.ts` by moving the source.**

Copy `electron/ipc/system-fonts.ts` verbatim into `backend/handlers/system-fonts.ts`. (The code has no Electron dependencies, so the move is a pure rename.)

- [ ] **Step 4: Create `backend/handlers/index.ts` and register the handler.**

```ts
import type { Registry } from '../registry.js';
import { IPC } from '../../electron/ipc/channels.js';
import { getSystemMonospaceFonts } from './system-fonts.js';

export function registerHandlers(registry: Registry): void {
  registry.register(IPC.GetSystemFonts, () => getSystemMonospaceFonts());
}
```

- [ ] **Step 5: Wire `registerHandlers` into `backend/main.ts`.**

Edit `backend/main.ts`. After the `_ping` registration, before `registry.emit('_ready', ...)`:

```ts
import { registerHandlers } from './handlers/index.js';

registerHandlers(registry);
```

- [ ] **Step 6: Remove the old handler registration from `electron/ipc/register.ts`.**

Find the line registering `IPC.GetSystemFonts` in `register.ts` and delete it. Also delete the corresponding `import { getSystemMonospaceFonts } from './system-fonts.js';` line.

- [ ] **Step 7: Wire `IPC.GetSystemFonts` into the main-side bridge forwarder in `electron/main.ts`.**

Inside `startBridge`, add:

```ts
import { IPC } from './ipc/channels.js';

ipcMain.handle(IPC.GetSystemFonts, () => b.invoke(IPC.GetSystemFonts, []));
```

- [ ] **Step 8: Delete `electron/ipc/system-fonts.ts`.**

```bash
rm electron/ipc/system-fonts.ts
```

- [ ] **Step 9: Run the test; confirm it now passes end-to-end.**

```bash
npm run compile && npx vitest run backend/handlers/system-fonts.test.ts
```

Expected: PASS.

- [ ] **Step 10: Smoke-check in the app.**

```bash
npm run dev
```

Open the app, open Settings → Terminal font picker, confirm a non-empty list of monospace fonts appears.

- [ ] **Step 11: Commit.**

```bash
git add backend/handlers/ backend/main.ts electron/ipc/register.ts electron/main.ts
git rm electron/ipc/system-fonts.ts
git commit -m "refactor(backend): migrate system-fonts handler to backend subprocess"
```

---

## Task 8: Migrate simple handlers — `tasks`, `persistence`, `keybindings`

**Files:**
- Move: `electron/ipc/tasks.ts` → `backend/handlers/tasks.ts`
- Move: `electron/ipc/persistence.ts` → `backend/handlers/persistence.ts`
- Move: `electron/ipc/keybindings.ts` → `backend/handlers/keybindings.ts`
- Move: `electron/ipc/__tests__/keybindings.test.ts` → `backend/handlers/keybindings.test.ts`
- Modify: `backend/handlers/index.ts`
- Modify: `electron/ipc/register.ts`
- Modify: `electron/main.ts`

These three modules are pure functions (no event emission, no Electron imports) so they migrate the same way as `system-fonts`.

- [ ] **Step 1: Move the source files.**

```bash
git mv electron/ipc/tasks.ts backend/handlers/tasks.ts
git mv electron/ipc/persistence.ts backend/handlers/persistence.ts
git mv electron/ipc/keybindings.ts backend/handlers/keybindings.ts
git mv electron/ipc/__tests__/keybindings.test.ts backend/handlers/keybindings.test.ts
```

Update the relative imports inside each moved file as needed (paths go up one directory less deeply now).

- [ ] **Step 2: Update `backend/handlers/index.ts` to register every moved handler.**

For each IPC channel currently served by the three modules in `electron/ipc/register.ts`, add a `registry.register(IPC.X, (...args) => handler(...args))` line. Channels to register (confirm by grepping `register.ts` for imports from the three moved modules):

- From `tasks.ts`: `IPC.CreateTask`, `IPC.DeleteTask`, `IPC.ListTasks` (and any others found).
- From `persistence.ts`: all `Persist*` / `Load*` channels.
- From `keybindings.ts`: `IPC.GetKeybindings`, `IPC.SetKeybindings`, etc.

Example snippet:

```ts
import { createTask, deleteTask, listTasks } from './tasks.js';
// ...
registry.register(IPC.CreateTask, (args: unknown) => createTask(args as never));
registry.register(IPC.DeleteTask, (args: unknown) => deleteTask(args as never));
registry.register(IPC.ListTasks, () => listTasks());
```

- [ ] **Step 3: Remove each migrated channel's `ipcMain.handle` block and import from `electron/ipc/register.ts`.**

- [ ] **Step 4: Add each migrated channel's bridge forwarder to `electron/main.ts`.**

Pattern for each channel:

```ts
ipcMain.handle(IPC.CreateTask, (_e, args) => b.invoke(IPC.CreateTask, [args]));
```

Refactor: pull the repeated `ipcMain.handle(ch, (_e, ...a) => b.invoke(ch, a))` into a helper:

```ts
function forward(channel: string): void {
  ipcMain.handle(channel, (_e, ...args) => b.invoke(channel, args));
}
```

and call `forward(IPC.CreateTask)` etc. Put the helper inside `startBridge` (it has `b` in scope).

- [ ] **Step 5: Run unit tests.**

```bash
npm run compile && npx vitest run backend/handlers/keybindings.test.ts
```

Expected: existing keybindings tests pass in their new location.

- [ ] **Step 6: Boot app and smoke-test.**

```bash
npm run dev
```

Confirm: creating a task works; keybindings load; app state persists on restart.

- [ ] **Step 7: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate tasks, persistence, keybindings to backend"
```

---

## Task 9: Migrate `validate`, `coverage`, `pr-checks`

**Files:**
- Move: `electron/ipc/validate.ts` → `backend/handlers/validate.ts`
- Move: `electron/ipc/coverage.ts` → `backend/handlers/coverage.ts`
- Move: `electron/ipc/coverage.test.ts` → `backend/handlers/coverage.test.ts`
- Move: `electron/ipc/pr-checks.ts` → `backend/handlers/pr-checks.ts`
- Move: `electron/ipc/pr-checks.test.ts` → `backend/handlers/pr-checks.test.ts`
- Modify: `backend/handlers/index.ts`
- Modify: `electron/ipc/register.ts`
- Modify: `electron/main.ts`

`pr-checks.ts` emits events (`PrChecksUpdate`) — see Step 3 for the migration pattern.

- [ ] **Step 1: Move source and test files with `git mv`.**

```bash
git mv electron/ipc/validate.ts backend/handlers/validate.ts
git mv electron/ipc/coverage.ts backend/handlers/coverage.ts
git mv electron/ipc/coverage.test.ts backend/handlers/coverage.test.ts
git mv electron/ipc/pr-checks.ts backend/handlers/pr-checks.ts
git mv electron/ipc/pr-checks.test.ts backend/handlers/pr-checks.test.ts
```

Fix relative imports inside each moved file.

- [ ] **Step 2: Refactor `pr-checks.ts` so it emits through the backend registry instead of `win.webContents.send`.**

Find every `win.webContents.send(channel, payload)` call. Replace with a module-level injected `emit` function. At the top of the file:

```ts
type Emit = (channel: string, payload: unknown) => void;
let emit: Emit = () => {};
export function setEmit(fn: Emit): void {
  emit = fn;
}
```

Replace `win.webContents.send(X, payload)` calls with `emit(X, payload)`.

Where the original code accepted `win: BrowserWindow`, remove the parameter and update call sites to not pass it.

- [ ] **Step 3: Wire emit in `backend/handlers/index.ts`.**

```ts
import { setEmit as setPrChecksEmit } from './pr-checks.js';
// inside registerHandlers:
setPrChecksEmit((channel, payload) => registry.emit(channel, payload));
```

- [ ] **Step 4: Register request handlers in `backend/handlers/index.ts`.**

Add `registry.register(...)` calls for every channel that `register.ts` currently handles for these three modules.

- [ ] **Step 5: Remove migrated channels from `electron/ipc/register.ts`; add bridge forwarders in `electron/main.ts`.**

- [ ] **Step 6: Wire event forwarding for `PrChecksUpdate`.**

Inside `startBridge` in `electron/main.ts`, after the bridge is ready:

```ts
b.on(IPC.PrChecksUpdate, (payload) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(IPC.PrChecksUpdate, payload);
});
```

- [ ] **Step 7: Run tests and smoke-check.**

```bash
npm run compile && npx vitest run backend/handlers/pr-checks.test.ts backend/handlers/coverage.test.ts
npm run dev
```

Confirm: the PR CI status indicator continues to work on a task with a PR.

- [ ] **Step 8: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate validate, coverage, pr-checks to backend"
```

---

## Task 10: Migrate `agents`, `ask-code`, `ask-code-minimax`

**Files:**
- Move: `electron/ipc/agents.ts` → `backend/handlers/agents.ts`
- Move: `electron/ipc/ask-code.ts` → `backend/handlers/ask-code.ts`
- Move: `electron/ipc/ask-code-minimax.ts` → `backend/handlers/ask-code-minimax.ts`
- Move: `electron/ipc/ask-code-minimax.test.ts` → `backend/handlers/ask-code-minimax.test.ts`
- Modify: `backend/handlers/index.ts`, `electron/ipc/register.ts`, `electron/main.ts`

- [ ] **Step 1: Move files with `git mv` and fix relative imports.**

- [ ] **Step 2: Apply the same `setEmit` pattern as Task 9 for any `win.webContents.send` calls in these modules.**

- [ ] **Step 3: Register request handlers + event forwarders; remove from `register.ts`; add bridge forwarders in `main.ts`.**

- [ ] **Step 4: Run tests and smoke-test.**

```bash
npm run compile && npx vitest run backend/handlers/ask-code-minimax.test.ts
npm run dev
```

Smoke: spawn an agent from the UI; the agent window renders output.

- [ ] **Step 5: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate agents and ask-code handlers to backend"
```

---

## Task 11: Migrate `plans` and `steps` watchers

**Files:**
- Move: `electron/ipc/plans.ts` → `backend/handlers/plans.ts`
- Move: `electron/ipc/steps.ts` → `backend/handlers/steps.ts`
- Modify: `backend/handlers/index.ts`, `electron/ipc/register.ts`, `electron/main.ts`

Both modules own long-running `fs.watch` handles and push events (`PlanUpdate`, `StepsUpdate`, etc.) whenever files change.

- [ ] **Step 1: Move files, fix imports.**

```bash
git mv electron/ipc/plans.ts backend/handlers/plans.ts
git mv electron/ipc/steps.ts backend/handlers/steps.ts
```

- [ ] **Step 2: Apply the `setEmit` pattern in both modules.**

- [ ] **Step 3: Register handlers and watcher-start / watcher-stop channels in `backend/handlers/index.ts`.**

- [ ] **Step 4: Wire watcher events through the bridge in `electron/main.ts`.**

For each event channel the two modules push (`IPC.PlansUpdate`, `IPC.StepsUpdate`, etc.), add `b.on(channel, payload => mainWindow?.webContents.send(channel, payload))`.

- [ ] **Step 5: Delete the `stopAllPlanWatchers` and `stopAllStepsWatchers` calls from `electron/main.ts`'s `before-quit` handler; they now happen inside the backend on stdin EOF (to be finished in Task 15).**

- [ ] **Step 6: Smoke-test.**

```bash
npm run compile && npm run dev
```

Smoke: trigger a plan write in an active task (e.g., agent writes `.claude/plans/<file>`); the plan UI updates live.

- [ ] **Step 7: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate plans and steps watchers to backend"
```

---

## Task 12: Migrate the git module

**Files:**
- Move: `electron/ipc/git.ts` → `backend/handlers/git.ts`
- Move: `electron/ipc/git.test.ts` → `backend/handlers/git.test.ts`
- Modify: `backend/handlers/index.ts`, `electron/ipc/register.ts`, `electron/main.ts`

`git.ts` is the largest module (1,599 lines) and has a single `spawn()` callsite for `git push --progress`. Its other 82 functions are pure request / response.

- [ ] **Step 1: Move files and fix imports.**

```bash
git mv electron/ipc/git.ts backend/handlers/git.ts
git mv electron/ipc/git.test.ts backend/handlers/git.test.ts
```

- [ ] **Step 2: Audit `git.ts` for any `win.webContents.send` / `BrowserWindow` usage.**

```bash
grep -n "webContents\|BrowserWindow\|win\." backend/handlers/git.ts
```

If found (e.g., `git push` streams progress to the renderer), apply the `setEmit` pattern. Otherwise no changes needed.

- [ ] **Step 3: Register every git handler in `backend/handlers/index.ts`.**

There are ~30 git channels (`GetChangedFiles`, `GetAllFileDiffs`, `MergeBranch`, `PushBranch`, …). List them by grepping `register.ts` for calls on functions imported from `./git.js`, then add a `registry.register(...)` line per channel.

- [ ] **Step 4: Remove git registrations from `register.ts`; add `forward(IPC.Whatever)` calls in `main.ts` for each channel.**

- [ ] **Step 5: Run the existing git tests.**

```bash
npm run compile && npx vitest run backend/handlers/git.test.ts
```

Expected: all existing git tests pass.

- [ ] **Step 6: Smoke-test.**

```bash
npm run dev
```

Smoke: create a task (triggers worktree creation), write a file, view the diff, merge back to main.

- [ ] **Step 7: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate git module to backend"
```

---

## Task 13: Migrate the pty module

**Files:**
- Move: `electron/ipc/pty.ts` → `backend/handlers/pty.ts`
- Move: `electron/ipc/pty.test.ts` → `backend/handlers/pty.test.ts`
- Modify: `backend/handlers/index.ts`, `electron/ipc/register.ts`, `electron/main.ts`

Highest-frequency event path. The module pushes PTY output via `win.webContents.send(`channel:${channelId}`, msg)` and exit events via the same pattern.

- [ ] **Step 1: Move source and tests; fix imports.**

```bash
git mv electron/ipc/pty.ts backend/handlers/pty.ts
git mv electron/ipc/pty.test.ts backend/handlers/pty.test.ts
```

- [ ] **Step 2: Refactor `pty.ts` to remove `BrowserWindow` from its API.**

The current `spawnAgent(win: BrowserWindow, args)` signature uses `win.webContents.send` internally for the PTY data channel (`channel:${channelId}`) and for exit messages. Replace with the `setEmit` pattern, but specialized for PTY:

At top of file:

```ts
type Emit = (channel: string, payload: unknown) => void;
let emit: Emit = () => {};
export function setEmit(fn: Emit): void {
  emit = fn;
}
```

Replace every `win.webContents.send(channel, msg)` with `emit(channel, msg)`. Remove `win: BrowserWindow` from `spawnAgent`'s signature; update the internal `send` helper to use `emit`:

```ts
const send = (msg: unknown) => {
  emit(`channel:${channelId}`, msg);
};
```

- [ ] **Step 3: Register PTY handlers and event wiring.**

In `backend/handlers/index.ts`:

```ts
import { setEmit as setPtyEmit, spawnAgent, writeToAgent, /* ... */ } from './pty.js';
// ...
setPtyEmit((ch, p) => registry.emit(ch, p));
registry.register(IPC.SpawnAgent, (args: unknown) => spawnAgent(args as never));
registry.register(IPC.WriteToAgent, (args: unknown) => writeToAgent((args as never).agentId, (args as never).data));
// ... every other PTY channel
```

- [ ] **Step 4: Main-side: forward **any** `channel:<id>` events plus the enumerated PTY channels.**

The `channel:${channelId}` pattern uses a dynamic channel name per agent. The bridge's per-channel `on()` API won't subscribe to unknown channels, so add a catch-all: either (a) expose a `bridge.onAny(handler)` that fires on every event, or (b) intercept `channel:` prefixed events at the `createBridge` level.

Pick (a). Extend `Bridge` in `electron/backend-bridge.ts`:

```ts
function onAny(handler: (channel: string, payload: unknown) => void): () => void {
  const wrapped = (channel: string, payload: unknown) => handler(channel, payload);
  events.on('*', wrapped);
  return () => events.off('*', wrapped);
}
```

and update `handleMessage`:

```ts
} else if (msg.kind === 'evt') {
  if (msg.channel === '_ready') {
    resolveReady();
  } else {
    events.emit(msg.channel, msg.payload);
    events.emit('*', msg.channel, msg.payload);
  }
}
```

In `electron/main.ts`, inside `startBridge`:

```ts
b.onAny((channel, payload) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
});
```

This replaces the explicit per-channel forwards from earlier tasks. Remove the per-channel `b.on(...)` forwarders added in Tasks 9 and 11 — they are subsumed by `onAny`.

- [ ] **Step 5: Add a bridge unit test for `onAny`.**

Extend `electron/backend-bridge.test.ts`:

```ts
it('onAny receives all event channels', async () => {
  const fake = makeFakeChild();
  const bridge = createBridge({ spawn: () => fake.child });
  fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
  const seen: Array<[string, unknown]> = [];
  bridge.onAny((ch, p) => seen.push([ch, p]));
  fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: 'channel:abc', payload: { data: 'x' } }));
  fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: 'channel:def', payload: { data: 'y' } }));
  expect(seen).toEqual([
    ['channel:abc', { data: 'x' }],
    ['channel:def', { data: 'y' }],
  ]);
});
```

- [ ] **Step 6: Run tests.**

```bash
npm run compile && npx vitest run backend/handlers/pty.test.ts electron/backend-bridge.test.ts
```

- [ ] **Step 7: Smoke-test.**

```bash
npm run dev
```

Smoke: spawn a Claude Code agent. Output appears in its xterm window. Type input; it lands in the agent. Kill the agent; the UI updates.

- [ ] **Step 8: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate pty module and add onAny bridge forwarder"
```

---

## Task 14: Migrate the remote-access WebSocket server

**Files:**
- Move: `electron/remote/server.ts` → `backend/remote/server.ts`
- Move: `electron/remote/protocol.ts` → `backend/remote/protocol.ts`
- Move: `electron/remote/ring-buffer.ts` → `backend/remote/ring-buffer.ts`
- Modify: `backend/handlers/index.ts`, `electron/ipc/register.ts`, `electron/main.ts`

- [ ] **Step 1: Move files with `git mv` and fix relative imports.**

```bash
git mv electron/remote backend/remote
```

Fix any imports in the backend's `pty.ts` that referenced `../remote/ring-buffer.js` — new path is `../remote/ring-buffer.js` (unchanged relative to `backend/handlers/pty.ts` if we put remote at `backend/remote/`).

- [ ] **Step 2: Apply the `setEmit` pattern to `server.ts` if it calls `win.webContents.send` anywhere.**

- [ ] **Step 3: Register the `StartRemoteServer` / `StopRemoteServer` channels in `backend/handlers/index.ts`.**

- [ ] **Step 4: Remove remote-server handlers from `register.ts`; add bridge forwarders in `main.ts`.**

- [ ] **Step 5: Smoke-test.**

```bash
npm run dev
```

Open Settings → Remote Access → Start server. Scan the QR on your phone (on macOS / Linux; on Windows the LAN URL won't resolve — localhost only).

- [ ] **Step 6: Commit.**

```bash
git add -A
git commit -m "refactor(backend): migrate remote-access server to backend"
```

---

## Task 15: Clean up `electron/main.ts` and delete `register.ts`

**Files:**
- Modify: `electron/main.ts`
- Delete: `electron/ipc/register.ts`
- Delete: empty directory `electron/ipc/` (if no files remain — `channels.ts` stays).

By this point every handler has moved. `register.ts` is mostly forwarders.

- [ ] **Step 1: Confirm `electron/ipc/register.ts` contains no `ipcMain.handle` blocks with handler bodies.**

```bash
grep -n "ipcMain.handle" electron/ipc/register.ts
```

Expected: zero matches, or only bridge forwarders that should have already moved.

- [ ] **Step 2: Move any remaining bridge-forwarder wiring from `register.ts` into `electron/main.ts`.**

If nothing remains, delete the file:

```bash
git rm electron/ipc/register.ts
```

Update `electron/main.ts` to remove `import { registerAllHandlers } from './ipc/register.js'` if still present.

- [ ] **Step 3: Verify `electron/ipc/` only contains `channels.ts` (single source of truth for channel names, imported by both sides).**

```bash
ls electron/ipc/
```

Expected: `channels.ts` only.

- [ ] **Step 4: Consolidate the bridge wiring in `electron/main.ts`.**

The `startBridge` function should now look like:

```ts
import { createBridge, type Bridge } from './backend-bridge.js';
import { ipcMain } from 'electron';
import { IPC } from './ipc/channels.js';

async function startBridge(win: () => BrowserWindow | null): Promise<Bridge> {
  const b = createBridge();
  await b.waitForReady();

  // Forward every IPC enum channel to the backend.
  for (const channel of Object.values(IPC)) {
    ipcMain.handle(channel, (_e, ...args) => b.invoke(channel, args));
  }

  // Forward every event from the backend to the renderer.
  b.onAny((channel, payload) => {
    const w = win();
    if (!w || w.isDestroyed()) return;
    w.webContents.send(channel, payload);
  });

  return b;
}
```

Pass `() => mainWindow` so the closure sees the window after `createWindow()` runs.

- [ ] **Step 5: Typecheck and smoke-test.**

```bash
npm run typecheck && npm run dev
```

Smoke: run through a task lifecycle (create, spawn agent, diff, merge, delete).

- [ ] **Step 6: Commit.**

```bash
git add -A
git commit -m "refactor(electron): fold register.ts into main.ts as generic bridge forwarder"
```

---

## Task 16: Platform-specific spawn + Windows readiness check

**Files:**
- Modify: `electron/backend-bridge.ts`
- Modify: `electron/main.ts`
- Create: `electron/backend-spawn.ts`
- Create: `electron/backend-spawn.test.ts`

- [ ] **Step 1: Write tests for the spawn-command selector.**

Create `electron/backend-spawn.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { backendSpawnCommand } from './backend-spawn.js';

describe('backendSpawnCommand', () => {
  it('uses ELECTRON_RUN_AS_NODE on darwin', () => {
    const cmd = backendSpawnCommand({
      platform: 'darwin',
      execPath: '/Applications/Parallel Code.app/Contents/MacOS/Parallel Code',
      backendEntry: '/bundle/dist-electron-backend/backend/main.js',
    });
    expect(cmd.command).toBe('/Applications/Parallel Code.app/Contents/MacOS/Parallel Code');
    expect(cmd.args).toEqual(['/bundle/dist-electron-backend/backend/main.js']);
    expect(cmd.env?.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('uses ELECTRON_RUN_AS_NODE on linux', () => {
    const cmd = backendSpawnCommand({
      platform: 'linux',
      execPath: '/opt/parallel-code/parallel-code',
      backendEntry: '/opt/parallel-code/dist-electron-backend/backend/main.js',
    });
    expect(cmd.command).toBe('/opt/parallel-code/parallel-code');
    expect(cmd.env?.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('uses wsl.exe on win32', () => {
    const cmd = backendSpawnCommand({
      platform: 'win32',
      execPath: 'C:/whatever/electron.exe',
      backendEntry: '/home/u/src/parallel-code/dist-electron-backend/backend/main.js',
    });
    expect(cmd.command).toBe('wsl.exe');
    expect(cmd.args).toEqual([
      '--',
      'node',
      '/home/u/src/parallel-code/dist-electron-backend/backend/main.js',
    ]);
    expect(cmd.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to confirm failure.**

```bash
npx vitest run electron/backend-spawn.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement `electron/backend-spawn.ts`.**

```ts
export interface SpawnInputs {
  platform: NodeJS.Platform;
  execPath: string;
  backendEntry: string;
}

export interface SpawnCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function backendSpawnCommand(inputs: SpawnInputs): SpawnCommand {
  if (inputs.platform === 'win32') {
    return {
      command: 'wsl.exe',
      args: ['--', 'node', inputs.backendEntry],
    };
  }
  return {
    command: inputs.execPath,
    args: [inputs.backendEntry],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}
```

- [ ] **Step 4: Run test; confirm passes.**

```bash
npx vitest run electron/backend-spawn.test.ts
```

- [ ] **Step 5: Update `defaultSpawn` in `electron/backend-bridge.ts` to use `backendSpawnCommand`.**

```ts
import { backendSpawnCommand } from './backend-spawn.js';

function defaultSpawn() {
  const backendEntry = resolve(__dirname, '../dist-electron-backend/backend/main.js');
  const cmd = backendSpawnCommand({
    platform: process.platform,
    execPath: process.execPath,
    backendEntry,
  });
  return childSpawn(cmd.command, cmd.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...(cmd.env ?? {}) },
  });
}
```

- [ ] **Step 6: Add an error dialog when `waitForReady` times out or the backend fails to spawn.**

In `electron/main.ts`, wrap `startBridge` in a try / catch:

```ts
import { dialog } from 'electron';

try {
  bridge = await startBridge(() => mainWindow);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  const hint =
    process.platform === 'win32'
      ? '\n\nOn Windows this app spawns its backend inside WSL. Make sure WSL is installed, a default distribution is configured, and `node` is available on PATH inside that distribution.'
      : '';
  dialog.showErrorBox('Backend failed to start', msg + hint);
  app.quit();
  return;
}
```

- [ ] **Step 7: Smoke-test on your current platform.**

```bash
npm run dev
```

Expected: app boots normally. (Full Windows smoke happens on the Windows box.)

- [ ] **Step 8: Commit.**

```bash
git add -A
git commit -m "feat(electron): platform-specific backend spawn and readiness error dialog"
```

---

## Task 17: Windows folder picker guard — reject `/mnt/<letter>/` paths

**Files:**
- Create: `backend/handlers/path-guard.ts`
- Create: `backend/handlers/path-guard.test.ts`
- Modify: `backend/handlers/git.ts` (or wherever worktree-create validates the project path)
- Modify: `backend/handlers/index.ts`

- [ ] **Step 1: Write tests for the guard.**

Create `backend/handlers/path-guard.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { rejectWindowsMount } from './path-guard.js';

describe('rejectWindowsMount', () => {
  it('accepts a typical WSL home path', () => {
    expect(() => rejectWindowsMount('/home/danny/src/foo')).not.toThrow();
  });

  it('rejects /mnt/c/...', () => {
    expect(() => rejectWindowsMount('/mnt/c/Users/Danny/src/foo')).toThrow(/WSL/);
  });

  it('rejects /mnt/d/...', () => {
    expect(() => rejectWindowsMount('/mnt/d/code')).toThrow(/WSL/);
  });

  it('ignores non-mount paths that happen to contain "mnt"', () => {
    expect(() => rejectWindowsMount('/home/user/mnt-archive')).not.toThrow();
  });
});
```

- [ ] **Step 2: Implement `backend/handlers/path-guard.ts`.**

```ts
const WINDOWS_MOUNT_PREFIX = /^\/mnt\/[a-zA-Z](?:\/|$)/;

export function rejectWindowsMount(projectPath: string): void {
  if (WINDOWS_MOUNT_PREFIX.test(projectPath)) {
    throw new Error(
      `Repositories on the Windows filesystem are not supported in the Windows PoC. ` +
        `Please use a WSL-hosted path (e.g. /home/<user>/src/...). Rejected: ${projectPath}`,
    );
  }
}
```

- [ ] **Step 3: Call the guard from the project-open / worktree-create entry points in `backend/handlers/git.ts` (or wherever the app first receives a project path from the renderer — confirm at `grep -n 'projectRoot' backend/handlers/git.ts`).**

At the top of each handler that takes a `projectRoot`:

```ts
import { rejectWindowsMount } from './path-guard.js';
// ...
rejectWindowsMount(projectRoot);
```

- [ ] **Step 4: Run the tests and smoke-check.**

```bash
npm run compile && npx vitest run backend/handlers/path-guard.test.ts
```

Smoke (on Windows only — defer if you're on mac / Linux right now): open a folder at `/mnt/c/Users/...` and confirm the error message appears in the UI.

- [ ] **Step 5: Commit.**

```bash
git add backend/handlers/path-guard.ts backend/handlers/path-guard.test.ts backend/handlers/git.ts
git commit -m "feat(backend): reject Windows-filesystem paths in WSL PoC"
```

---

## Task 18: Share-UI copy — localhost-only note on Windows

**Files:**
- Modify: `backend/remote/server.ts` (add a `platformHint` to the share payload)
- Modify: the share-UI component (confirm path during implementation — likely under `src/components/` or `src/remote/`)

- [ ] **Step 1: Inspect the share-URL payload.**

```bash
grep -n "wifi\|tailscale\|token=" backend/remote/server.ts | head
```

Find the structure of the object returned to the renderer when the server starts.

- [ ] **Step 2: Add a `platformHint` field.**

In the share-info object returned from `startRemoteServer`, add:

```ts
platformHint:
  process.platform === 'linux' && process.env.WSL_DISTRO_NAME
    ? 'windows-wsl'
    : null,
```

This lets the renderer distinguish "backend is running inside WSL" (Windows host) from "backend is running on native Linux."

- [ ] **Step 3: Render the hint in the share UI.**

Find the renderer component that displays the QR / URL (`grep -rn "wifi\|tailscale" src/`). Add a `<Show when={info.platformHint === 'windows-wsl'}>` block that hides the Wi-Fi / Tailscale URLs and instead renders a single localhost URL plus explanatory text: "LAN access is not available on Windows in this PoC — phone viewer can only be reached over localhost."

- [ ] **Step 4: Smoke-test.**

```bash
npm run dev
```

(On mac / Linux the behavior is unchanged. Windows verification deferred to Task 20.)

- [ ] **Step 5: Commit.**

```bash
git add -A
git commit -m "feat(remote): platform hint for Windows localhost-only share UI"
```

---

## Task 19: Docs update

**Files:**
- Modify: `README.md`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Update `README.md`.**

Change the "Platform" badge and the "macOS | Linux" mention to "macOS | Linux | Windows (PoC via WSL)."

Add a new subsection under "Getting Started" titled "Windows (preview, WSL)":

```markdown
### Windows (preview, WSL)

The Windows build is an experimental PoC. The Electron UI runs on Windows;
the backend runs inside WSL. To build and run from source:

1. Install WSL2 and a Linux distribution (Ubuntu recommended), with
   `node` on PATH inside that distribution.
2. Clone this repo to a WSL-hosted path (e.g.
   `\\wsl$\Ubuntu\home\<you>\src\parallel-code`).
3. From Windows (repo root): `npm install`.
4. From inside WSL in that checkout: `cd backend && npm install`.
5. From Windows: `npm run dev`.

Limitations:
- Repositories must live on the WSL filesystem (not `C:\...`).
- Remote-access phone viewer works only over `localhost`.
- No installer; build from source.
```

- [ ] **Step 2: Update `CLAUDE.md`.**

Change:

```markdown
Electron desktop app — SolidJS frontend, Node.js backend. Published for **macOS and Linux only** (no Windows).
```

to:

```markdown
Electron desktop app — SolidJS frontend, Node.js backend. Runs on macOS,
Linux, and Windows (via WSL). The backend is a separate Node.js
subprocess on all platforms, spawned through `wsl.exe` on Windows.
```

Under "Project Structure," add:

```markdown
- `backend/` — Node.js backend subprocess (PTY, git, watchers, persistence).
  Spawned by `electron/main.ts` via `electron/backend-bridge.ts`. Pure
  Linux Node; no Electron imports. On Windows this runs inside WSL.
```

- [ ] **Step 3: Commit.**

```bash
git add README.md CLAUDE.md
git commit -m "docs: document Windows (WSL) PoC build steps and architecture"
```

---

## Task 20: Final validation — openspec, typecheck, full smoke

**Files:** none

- [ ] **Step 1: OpenSpec strict validation.**

```bash
openspec validate --all --strict
```

Expected: 0 failures.

- [ ] **Step 2: Full typecheck.**

```bash
npm run typecheck
```

Expected: 0 errors.

- [ ] **Step 3: Full test run.**

```bash
npm run compile && npx vitest run
```

Expected: all existing and new tests pass.

- [ ] **Step 4: Lint and format.**

```bash
npm run lint && npm run format:check
```

- [ ] **Step 5: macOS / Linux smoke test.**

```bash
npm run dev
```

Walk through: open project → create task → spawn agent → watch PTY output stream → make a change in the worktree → view diff → commit → merge → delete task. Confirm no regressions.

- [ ] **Step 6: Windows smoke test (on the Windows machine).**

Fresh clone inside WSL; two `npm install` runs (root on Windows, `backend/` in WSL); `npm run dev` from Windows. Walk the same lifecycle as Step 5. Confirm:

- The window opens; a WSL-hosted repo can be selected.
- A `/mnt/c/...` path is rejected with the PoC limitation message.
- Agents spawn; PTY output streams.
- Git operations (diff, merge, push if a remote is configured) succeed.
- Share-UI shows only the localhost URL with the PoC-limitation note.
- Quitting the app shuts the backend subprocess cleanly (`wsl.exe` process exits; no lingering `node` processes in `wsl --list --running` after app quit).

- [ ] **Step 7: Final commit if anything was adjusted during validation.**

```bash
git status
# if dirty:
git add -A && git commit -m "chore: final polish after validation"
```

- [ ] **Step 8: Open a PR.**

```bash
git push -u origin HEAD
gh pr create --title "Windows + WSL support (hybrid backend subprocess)"
```

---

## Self-Review

**Spec coverage:** All four requirements in `specs/windows-platform-support/spec.md` map to tasks:

- *Backend ready before window shown* → Tasks 5, 6, 16.
- *Unreachable backend produces blocking error* → Task 16 Step 6.
- *Repository paths are WSL-hosted* → Task 17.
- *Unexpected backend exit halts the app* → Task 5 (pending rejection), Task 16 (user-visible dialog on spawn failure — same dialog covers subsequent exit with a helper).

**Design coverage:** Every major design section has a task or task group:

- Process topology → Tasks 4, 5, 6.
- Spawning → Tasks 6, 16.
- RPC protocol (framing, events, errors, pending map) → Tasks 2, 3, 5.
- Handler split (moves) → Tasks 7–14.
- Data flow / PTY streaming → Task 13.
- Lifecycle (ready, shutdown, unexpected exit) → Tasks 5, 6, 16.
- Dev loop → Tasks 1, 19.
- Remote-access Windows wart → Task 18.
- Cleanup / main.ts thinning → Task 15.

**Deferred items in the spec are not implemented** — `system-fonts` stays in the backend (Task 7 moves it as-is, doesn't rewrite for the renderer); no bundled installer; no distro-selection UI; no richer error shape; no auto-restart. All correctly absent from the task list.

**Placeholder scan:** no "TBD"/"TODO"/"implement later"/"handle edge cases" in the plan. A few steps reference the actual file being grepped for details during implementation (Task 12 Step 3, Task 17 Step 3, Task 18 Steps 1–3) — in each case the command to discover the detail is shown, not left open.

**Type and name consistency:** `createBridge`, `Bridge.invoke`, `Bridge.on`, `Bridge.onAny`, `Bridge.waitForReady`, `Bridge.dispose`, `BackendDisconnectedError`, `createRegistry`, `Registry.register`, `Registry.emit`, `Registry.dispatch`, `registerHandlers`, `setEmit`, `backendSpawnCommand`, `rejectWindowsMount` — all introduced before use, same names across every later task.
