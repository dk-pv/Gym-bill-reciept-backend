export const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
export const LOGIN_FREE_FAILURES = 5;
export const LOGIN_COOLDOWNS_MS = [60_000, 300_000, 900_000] as const;
export const MAX_BACKOFF_ENTRIES = 10_000;

interface LoginFailureEntry {
  failures: number;
  windowStartedAt: number;
  lockedUntil: number;
  strikes: number;
}

export interface LoginBackoffCheck {
  blocked: boolean;
  retryAfterSeconds: number;
}

export interface LoginFailureRecord {
  newlyLockedOut: boolean;
  retryAfterSeconds: number;
  failures: number;
}

/**
 * Bounded, single-instance in-memory per-account login backoff tracker.
 * Tracks normalized emails identically whether or not an account exists so
 * callers cannot enumerate valid accounts via lockout behavior.
 */
export class LoginBackoffTracker {
  private readonly entries = new Map<string, LoginFailureEntry>();

  constructor(private readonly maxEntries = MAX_BACKOFF_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  check(rawKey: string, now = Date.now()): LoginBackoffCheck {
    const key = rawKey.trim().toLowerCase();
    if (!key) return { blocked: false, retryAfterSeconds: 0 };

    const entry = this.entries.get(key);
    if (!entry) return { blocked: false, retryAfterSeconds: 0 };

    if (entry.lockedUntil > now) {
      return {
        blocked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
      };
    }

    if (this.isExpired(entry, now)) {
      this.entries.delete(key);
    }
    return { blocked: false, retryAfterSeconds: 0 };
  }

  recordFailure(rawKey: string, now = Date.now()): LoginFailureRecord {
    const key = rawKey.trim().toLowerCase();
    if (!key) {
      return { newlyLockedOut: false, retryAfterSeconds: 0, failures: 0 };
    }

    const existing = this.entries.get(key);
    if (existing && existing.lockedUntil > now) {
      return {
        newlyLockedOut: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((existing.lockedUntil - now) / 1000),
        ),
        failures: existing.failures,
      };
    }

    const entry: LoginFailureEntry =
      existing && !this.isExpired(existing, now)
        ? { ...existing }
        : { failures: 0, windowStartedAt: now, lockedUntil: 0, strikes: 0 };

    entry.failures += 1;

    // Refresh insertion order for bounded LRU eviction.
    this.entries.delete(key);

    if (entry.failures > LOGIN_FREE_FAILURES) {
      const cooldown =
        LOGIN_COOLDOWNS_MS[
          Math.min(entry.strikes, LOGIN_COOLDOWNS_MS.length - 1)
        ];
      entry.lockedUntil = now + cooldown;
      entry.strikes += 1;
      entry.failures = 0;
      entry.windowStartedAt = now;
      this.entries.set(key, entry);
      this.evictIfNeeded(now);
      return {
        newlyLockedOut: true,
        retryAfterSeconds: Math.ceil(cooldown / 1000),
        failures: entry.failures,
      };
    }

    this.entries.set(key, entry);
    this.evictIfNeeded(now);
    return {
      newlyLockedOut: false,
      retryAfterSeconds: 0,
      failures: entry.failures,
    };
  }

  reset(rawKey: string): void {
    const key = rawKey.trim().toLowerCase();
    if (key) this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private isExpired(entry: LoginFailureEntry, now: number): boolean {
    const reference = Math.max(entry.windowStartedAt, entry.lockedUntil);
    return entry.lockedUntil <= now && now - reference >= LOGIN_FAILURE_WINDOW_MS;
  }

  private evictIfNeeded(now: number): void {
    if (this.entries.size <= this.maxEntries) return;

    for (const [k, v] of this.entries) {
      if (this.isExpired(v, now)) this.entries.delete(k);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
