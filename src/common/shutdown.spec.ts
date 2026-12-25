import type { Server } from 'node:http';
import { vi } from 'vitest';
import {
  attachGracefulShutdown,
  configureHttpTimeouts,
} from './shutdown.js';

function makeLogger() {
  return {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe('HTTP server timeouts and graceful shutdown', () => {
  it('configures Render-safe keepAlive, headers, and request timeouts', () => {
    const server = {} as Server;
    configureHttpTimeouts(server);
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    expect(server.requestTimeout).toBe(30_000);
  });

  it('deduplicates concurrent shutdown signals and exits cleanly with code 0', async () => {
    let resolveClose!: () => void;
    const close = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveClose = r;
        }),
    );
    const exit = vi.fn();
    const logger = makeLogger();
    const handle = attachGracefulShutdown({ close }, { timeoutMs: 2_000, logger, exit, signals: [] });

    try {
      const p1 = handle.shutdown('SIGTERM', 0);
      const p2 = handle.shutdown('SIGINT', 0);
      resolveClose();
      await Promise.all([p1, p2]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      handle.dispose();
    }
  });

  it('forces exit when graceful shutdown exceeds timeoutMs', async () => {
    vi.useFakeTimers();
    const close = vi.fn(() => new Promise<void>(() => {})); // never resolves
    const exit = vi.fn();
    const logger = makeLogger();
    const handle = attachGracefulShutdown({ close }, { timeoutMs: 1_000, logger, exit, signals: [] });

    try {
      void handle.shutdown('SIGTERM', 0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('exceeded 1000ms'),
      );
    } finally {
      handle.dispose();
      vi.useRealTimers();
    }
  });

  it('handles close() failure safely without leaking raw error messages and logs unhandledRejection safely', async () => {
    const secret = 'postgres://user:supersecret@db.internal/app';
    const close = vi.fn().mockRejectedValue(new Error(secret));
    const exit = vi.fn();
    const logger = makeLogger();
    const handle = attachGracefulShutdown({ close }, { timeoutMs: 2_000, logger, exit, signals: [] });

    try {
      await handle.shutdown('SIGTERM', 0);
      expect(exit).toHaveBeenCalledWith(1);
      const combined = logger.error.mock.calls.map((c) => String(c[0])).join('\n');
      expect(combined).toContain('Graceful shutdown failed');
      expect(combined).not.toContain(secret);

      logger.error.mockClear();
      process.emit('unhandledRejection', new Error(secret), Promise.resolve());
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(String(logger.error.mock.calls[0][0])).not.toContain(secret);
    } finally {
      handle.dispose();
    }
  });
});
