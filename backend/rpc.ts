import { StringDecoder } from 'node:string_decoder';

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
  // StringDecoder buffers incomplete multi-byte UTF-8 sequences across chunk
  // boundaries; plain Buffer.toString('utf8') would replace them with U+FFFD.
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return {
    push(chunk) {
      buffer += decoder.write(chunk);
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
