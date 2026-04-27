import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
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

type ChildLike = Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'on' | 'once'> &
  EventEmitter & { kill(signal?: string): void };

type SpawnFn = () => ChildLike;

export interface BridgeOpts {
  spawn?: SpawnFn;
}

export function createBridge(opts: BridgeOpts = {}): Bridge {
  const child = (opts.spawn ?? defaultSpawn)();
  const parser = createLineParser();
  const nextId = createIdGenerator();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const events = new EventEmitter();
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  let readySettled = false;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = () => {
      readySettled = true;
      res();
    };
    rejectReady = (e: Error) => {
      if (!readySettled) {
        readySettled = true;
        rej(e);
      }
    };
  });
  // Prevent unhandled-rejection noise if nobody calls waitForReady()
  // (e.g. tests that only exercise invoke + exit).
  readyPromise.catch(() => {});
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
    // Mark disposed so any subsequent invoke() fails fast instead of queueing
    // into a pending map that will never drain.
    disposed = true;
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
    // Timeout rejects this call only — readyPromise stays pending so a late
    // _ready can still recover the bridge.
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
    // Idempotent: also covers the case where 'exit' has already set disposed.
    if (disposed) return;
    disposed = true;
    child.stdin?.end();
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already dead */
        }
        // If SIGKILL doesn't produce an 'exit' event, the exit handler won't
        // run — drain pending invokes here so callers don't hang.
        rejectAllPending(new BackendDisconnectedError());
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

function defaultSpawn(): ChildLike {
  // Placeholder — the real platform-specific spawn is wired in Task 16.
  // Importing this without overriding will fail loudly.
  throw new Error(
    'defaultSpawn not implemented — pass opts.spawn or wait until Task 16 wires the platform-specific spawn',
  );
}
