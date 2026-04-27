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
