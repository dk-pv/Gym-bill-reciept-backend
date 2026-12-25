import {
  LOGIN_COOLDOWNS_MS,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_FREE_FAILURES,
  LoginBackoffTracker,
} from './login-backoff.js';

describe('LoginBackoffTracker', () => {
  it('allows 5 failures, locks on the 6th, and escalates up to the 15-minute cap', () => {
    const tracker = new LoginBackoffTracker();
    let now = 1_000_000;

    for (let i = 1; i <= LOGIN_FREE_FAILURES; i++) {
      const res = tracker.recordFailure('Admin@Example.com', now);
      expect(res.newlyLockedOut).toBe(false);
      expect(tracker.check('admin@example.com', now).blocked).toBe(false);
    }

    // 6th failure triggers 60s cooldown (case/whitespace normalized).
    const firstLock = tracker.recordFailure('  admin@example.com  ', now);
    expect(firstLock.newlyLockedOut).toBe(true);
    expect(firstLock.retryAfterSeconds).toBe(LOGIN_COOLDOWNS_MS[0] / 1000);
    expect(tracker.check('ADMIN@EXAMPLE.COM', now + 30_000)).toEqual({
      blocked: true,
      retryAfterSeconds: 30,
    });

    // After cooldown expires, another 6 failures trigger 5-min cooldown.
    now += LOGIN_COOLDOWNS_MS[0] + 1;
    expect(tracker.check('admin@example.com', now).blocked).toBe(false);
    for (let i = 1; i <= LOGIN_FREE_FAILURES; i++) {
      expect(tracker.recordFailure('admin@example.com', now).newlyLockedOut).toBe(false);
    }
    const secondLock = tracker.recordFailure('admin@example.com', now);
    expect(secondLock.newlyLockedOut).toBe(true);
    expect(secondLock.retryAfterSeconds).toBe(LOGIN_COOLDOWNS_MS[1] / 1000);

    // Next escalation hits 15-min max cap and stays capped.
    now += LOGIN_COOLDOWNS_MS[1] + 1;
    for (let i = 1; i <= LOGIN_FREE_FAILURES; i++) {
      tracker.recordFailure('admin@example.com', now);
    }
    const thirdLock = tracker.recordFailure('admin@example.com', now);
    expect(thirdLock.retryAfterSeconds).toBe(LOGIN_COOLDOWNS_MS[2] / 1000);

    now += LOGIN_COOLDOWNS_MS[2] + 1;
    for (let i = 1; i <= LOGIN_FREE_FAILURES; i++) {
      tracker.recordFailure('admin@example.com', now);
    }
    const fourthLock = tracker.recordFailure('admin@example.com', now);
    expect(fourthLock.retryAfterSeconds).toBe(900);
  });

  it('clears state on reset and expires after a quiet window', () => {
    const tracker = new LoginBackoffTracker();
    const t0 = 5_000_000;

    for (let i = 0; i <= LOGIN_FREE_FAILURES; i++) {
      tracker.recordFailure('staff@example.com', t0);
    }
    expect(tracker.check('staff@example.com', t0).blocked).toBe(true);

    tracker.reset('STAFF@EXAMPLE.COM');
    expect(tracker.check('staff@example.com', t0).blocked).toBe(false);

    for (let i = 0; i < LOGIN_FREE_FAILURES; i++) {
      tracker.recordFailure('quiet@example.com', t0);
    }
    const afterQuiet = t0 + LOGIN_FAILURE_WINDOW_MS + 1;
    expect(tracker.check('quiet@example.com', afterQuiet).blocked).toBe(false);
    expect(tracker.size).toBe(0);
  });

  it('evicts oldest entries to remain bounded under arbitrary email floods', () => {
    const tracker = new LoginBackoffTracker(3);
    const t0 = 10_000_000;
    tracker.recordFailure('a@example.com', t0);
    tracker.recordFailure('b@example.com', t0);
    tracker.recordFailure('c@example.com', t0);
    tracker.recordFailure('d@example.com', t0);
    expect(tracker.size).toBe(3);
  });
});
