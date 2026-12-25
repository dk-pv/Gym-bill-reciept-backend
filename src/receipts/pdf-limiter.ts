import { HttpException, HttpStatus } from '@nestjs/common';

export const PDF_RATE_LIMIT = 20;
export const PDF_RATE_TTL_MS = 60_000;
export const MAX_CONCURRENT_PDF_RENDERS = 3;
export const PDF_RETRY_AFTER_SECONDS = '5';

export class ConcurrencyLimiter {
  private active = 0;

  constructor(private readonly maxConcurrent: number) {}

  get activeCount(): number {
    return this.active;
  }

  async run<T>(task: () => Promise<T>, onReject?: () => void): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      onReject?.();
      throw new HttpException(
        'PDF generator is busy. Please try again in a moment.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
    }
  }
}
