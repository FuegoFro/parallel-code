import { describe, expect, it } from 'vitest';
import { type Message, createIdGenerator, encodeMessage, createLineParser } from './rpc.js';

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
      '{"kind":"evt","channel":"a","payload":1}\n' + '{"kind":"evt","channel":"b","payload":2}\n',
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

  it('reassembles a multi-byte UTF-8 codepoint split across chunks', () => {
    const parser = createLineParser();
    // "café" — the é (U+00E9) is two UTF-8 bytes (0xC3 0xA9). Split between them.
    const full = Buffer.from('{"kind":"evt","channel":"x","payload":"café"}\n', 'utf8');
    const splitAt = full.indexOf(0xc3) + 1;
    expect(parser.push(full.subarray(0, splitAt))).toEqual([]);
    expect(parser.push(full.subarray(splitAt))).toEqual([
      { kind: 'evt', channel: 'x', payload: 'café' },
    ]);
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
