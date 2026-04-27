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
    // Send _ready before awaiting so the promise resolves (Readable emits data async)
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
    await bridge.waitForReady();

    const promise = bridge.invoke<string>('ping', []);
    // Give the bridge a tick to write the request
    await new Promise((r) => setImmediate(r));
    const wire = fake.captureToBackend().join('');
    expect(wire).toContain('"channel":"ping"');

    // Extract the id the bridge used and send a matching response.
    const req = JSON.parse(wire.trim());
    fake.sendFromBackend(encodeMessage({ kind: 'res', id: req.id, ok: true, value: 'pong' }));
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
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: 'pty:data', payload: { n: 1 } }));
    await new Promise((r) => setImmediate(r));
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

  it('rejects invoke() called after the backend has exited', async () => {
    const fake = makeFakeChild();
    const bridge = createBridge({ spawn: () => fake.child });
    fake.sendFromBackend(encodeMessage({ kind: 'evt', channel: '_ready', payload: null }));
    fake.child.emit('exit', 0, null);
    await expect(bridge.invoke('after-exit', [])).rejects.toThrow(/disconnected/i);
  });
});
