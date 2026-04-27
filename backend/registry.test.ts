import { beforeEach, describe, expect, it } from 'vitest';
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
    expect(outgoing).toEqual([{ kind: 'res', id: '3', ok: false, error: { message: 'nope' } }]);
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
