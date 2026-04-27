import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'node:url';
import { createLineParser, encodeMessage, type Message } from './rpc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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
