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
