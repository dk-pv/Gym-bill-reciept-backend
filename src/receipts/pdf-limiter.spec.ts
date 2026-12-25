import { HttpException, HttpStatus } from '@nestjs/common';
import {
  ConcurrencyLimiter,
  MAX_CONCURRENT_PDF_RENDERS,
} from './pdf-limiter.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ConcurrencyLimiter (PDF rendering guard)', () => {
  it('allows up to MAX_CONCURRENT_PDF_RENDERS concurrent jobs and rejects the next with 429', async () => {
    const limiter = new ConcurrencyLimiter(MAX_CONCURRENT_PDF_RENDERS);
    const gates = Array.from({ length: MAX_CONCURRENT_PDF_RENDERS }, () =>
      deferred<string>(),
    );
    let rejectedHookCalled = false;

    const active = gates.map((g, idx) =>
      limiter.run(async () => {
        await g.promise;
        return `ok-${idx}`;
      }),
    );
    expect(limiter.activeCount).toBe(MAX_CONCURRENT_PDF_RENDERS);

    await expect(
      limiter.run(
        async () => 'should-not-run',
        () => {
          rejectedHookCalled = true;
        },
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    expect(rejectedHookCalled).toBe(true);
    expect(limiter.activeCount).toBe(MAX_CONCURRENT_PDF_RENDERS);

    for (const g of gates) g.resolve('done');
    const results = await Promise.all(active);
    expect(results).toEqual(['ok-0', 'ok-1', 'ok-2']);
    expect(limiter.activeCount).toBe(0);
  });

  it('releases concurrency slots immediately even when a render throws', async () => {
    const limiter = new ConcurrencyLimiter(1);
    const failing = limiter.run(async () => {
      throw new Error('render crashed');
    });
    await expect(failing).rejects.toThrow('render crashed');
    expect(limiter.activeCount).toBe(0);

    const recovered = await limiter.run(async () => 'recovered');
    expect(recovered).toBe('recovered');
    expect(limiter.activeCount).toBe(0);
  });

  it('throws HttpException 429 with helpful message when saturated', async () => {
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred<void>();
    const first = limiter.run(() => gate.promise);
    try {
      await limiter.run(async () => undefined);
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(
        HttpStatus.TOO_MANY_REQUESTS,
      );
      expect((err as HttpException).message).toContain('busy');
    } finally {
      gate.resolve();
      await first;
    }
    expect(limiter.activeCount).toBe(0);
  });
});
