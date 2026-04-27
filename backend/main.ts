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
