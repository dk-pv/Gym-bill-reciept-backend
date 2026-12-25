import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { describeError } from './http.js';

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * Render/load-balancer-safe HTTP server timeouts:
 * - keepAliveTimeout (65s) sits above typical 60s proxy idle timeouts to avoid 502 races.
 * - headersTimeout (66s) must exceed keepAliveTimeout.
 * - requestTimeout (30s) bounds stalled requests instead of waiting 5 minutes.
 */
export function configureHttpTimeouts(server: Server): void {
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;
}

export interface GracefulShutdownOptions {
  timeoutMs?: number;
  logger?: Pick<Logger, 'log' | 'warn' | 'error'>;
  exit?: (code: number) => void;
  signals?: NodeJS.Signals[];
}

export interface GracefulShutdownHandle {
  shutdown: (reason: string, exitCode?: number) => Promise<void>;
  dispose: () => void;
}

/**
 * Coordinates idempotent, bounded graceful shutdown on SIGTERM/SIGINT and fatal
 * uncaught exceptions. Stops accepting new connections, drains in-flight requests,
 * invokes Nest `onModuleDestroy` hooks (closing Prisma/pg.Pool), and forces exit
 * if cleanup exceeds `timeoutMs`.
 */
export function attachGracefulShutdown(
  app: Pick<INestApplication, 'close'>,
  options: GracefulShutdownOptions = {},
): GracefulShutdownHandle {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const log = options.logger ?? new Logger('Shutdown');
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];

  let inFlight: Promise<void> | null = null;

  const shutdown = (reason: string, exitCode = 0): Promise<void> => {
    if (inFlight) return inFlight;

    inFlight = (async () => {
      log.log(`Received ${reason}; starting graceful shutdown`);
      let forced = false;
      const timer = setTimeout(() => {
        forced = true;
        log.error(
          `Graceful shutdown exceeded ${timeoutMs}ms; forcing process exit`,
        );
        exit(exitCode || 1);
      }, timeoutMs);
      timer.unref();

      try {
        await app.close();
        clearTimeout(timer);
        if (!forced) {
          log.log('Graceful shutdown complete');
          exit(exitCode);
        }
      } catch (e) {
        clearTimeout(timer);
        log.error(`Graceful shutdown failed: ${describeError(e)}`);
        if (!forced) {
          exit(1);
        }
      }
    })();

    return inFlight;
  };

  const signalHandlers = signals.map((sig) => {
    const handler = () => {
      void shutdown(sig, 0);
    };
    process.on(sig, handler);
    return { sig, handler };
  });

  const onUnhandledRejection = (reason: unknown) => {
    log.error(`Unhandled promise rejection: ${describeError(reason)}`);
  };

  const onUncaughtException = (err: Error) => {
    log.error(`Uncaught exception: ${describeError(err)}`);
    void shutdown('uncaughtException', 1);
  };

  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);

  const dispose = () => {
    for (const { sig, handler } of signalHandlers) {
      process.off(sig, handler);
    }
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('uncaughtException', onUncaughtException);
  };

  return { shutdown, dispose };
}
