import { Prisma } from '../generated/prisma/client.js';
import type {
  DurationUnit,
  MembershipPeriodStatus,
} from '../generated/prisma/enums.js';
import { DB_SCHEMA, type PrismaService } from '../database/prisma.service.js';
import { addDurationYmd, istDate } from '../receipts/numbering.js';

type Db = PrismaService | Prisma.TransactionClient;

const MEMBERS_TABLE = Prisma.raw(`"${DB_SCHEMA}"."members"`);
const HISTORY_TABLE = Prisma.raw(`"${DB_SCHEMA}"."membership_history"`);
const PERIOD_STATUS_TYPE = Prisma.raw(
  `"${DB_SCHEMA}"."MembershipPeriodStatus"`,
);
const MEMBER_STATUS_TYPE = Prisma.raw(`"${DB_SCHEMA}"."MemberStatus"`);

export const YMD_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function ymdOf(date: Date | null | undefined): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

/** Validates a strict calendar date string ("YYYY-MM-DD"). */
export function isValidYmdDate(value: string): boolean {
  if (!YMD_DATE_PATTERN.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Parses a strict "YYYY-MM-DD" calendar date into UTC midnight. */
export function parseYmdUtc(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** Formats "YYYY-MM-DD" as "DD/MM/YYYY" for user-facing error messages. */
export function formatYmdDisplay(ymd: string): string {
  return ymd.slice(0, 10).split('-').reverse().join('/');
}

/**
 * Returns true when two half-open intervals [start, expiry) overlap.
 * A legacy single-day manual period where start === expiry occupies [start, start + 1 day).
 */
export function periodsOverlap(
  aStart: string,
  aExpiry: string,
  bStart: string,
  bExpiry: string,
): boolean {
  const aEnd = aExpiry === aStart ? addDurationYmd(aStart, 1, 'DAYS') : aExpiry;
  const bEnd = bExpiry === bStart ? addDurationYmd(bStart, 1, 'DAYS') : bExpiry;
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Classifies a dated membership period using half-open intervals [start, expiry)
 * in Asia/Kolkata calendar days so back-to-back plans never overlap and switch
 * cleanly on the exact expiry date.
 *
 * A legacy manual period where start === expiry stays ACTIVE for that single day.
 */
export function classifyPeriodStatus(
  startYmd: string | null,
  expiryYmd: string | null,
  todayYmd: string,
): MembershipPeriodStatus {
  if (
    expiryYmd &&
    (expiryYmd < todayYmd ||
      (startYmd !== null && expiryYmd > startYmd && expiryYmd <= todayYmd))
  ) {
    return 'EXPIRED';
  }
  if (startYmd && startYmd > todayYmd) {
    return 'UPCOMING';
  }
  return 'ACTIVE';
}

export interface SchedulePlanInput {
  durationValue: number;
  durationUnit: DurationUnit;
}

export interface ScheduledPeriod<T extends SchedulePlanInput> {
  plan: T;
  startYmd: string;
  expiryYmd: string;
  status: MembershipPeriodStatus;
}

/**
 * Computes consecutive, non-overlapping periods starting from `anchorYmd`.
 * Each period starts on the previous period's expiry date.
 */
export function buildSequentialSchedule<T extends SchedulePlanInput>(
  anchorYmd: string,
  plans: T[],
  todayYmd: string,
): ScheduledPeriod<T>[] {
  let cursor = anchorYmd;
  return plans.map((plan) => {
    const startYmd = cursor;
    const expiryYmd = addDurationYmd(
      startYmd,
      plan.durationValue,
      plan.durationUnit,
    );
    const status = classifyPeriodStatus(startYmd, expiryYmd, todayYmd);
    cursor = expiryYmd;
    return { plan, startYmd, expiryYmd, status };
  });
}

/**
 * Determines where newly purchased sequential membership plans should start.
 * If the member already has an active or upcoming period ending after `todayYmd`,
 * new plans begin on that latest expiry date; otherwise they begin on `todayYmd`.
 */
export function resolveScheduleAnchor(
  todayYmd: string,
  existingExpiryYmds: Array<string | null | undefined>,
): string {
  let latest = todayYmd;
  for (const exp of existingExpiryYmds) {
    if (exp && exp > latest) latest = exp;
  }
  return latest;
}

/**
 * Transitions expired/upcoming membership history rows and updates `members`
 * current membership snapshot using Asia/Kolkata calendar dates.
 *
 * Strictly idempotent: safe to call on every read/write even when nobody logs
 * in on the exact expiry date. Preserves ARCHIVED and INACTIVE member statuses
 * and never deletes or overwrites historical records.
 */
export async function syncMemberMembershipState(
  db: Db,
  memberId: string,
  todayYmd = istDate(new Date()),
): Promise<void> {
  const member = await db.member.findUnique({
    where: { id: memberId },
    select: {
      id: true,
      status: true,
      membershipPlanId: true,
      membershipPlanName: true,
      membershipStartDate: true,
      membershipExpiryDate: true,
    },
  });
  if (!member) return;

  const periods = await db.membershipHistory.findMany({
    where: {
      memberId,
      status: { not: 'CANCELLED' },
      startDate: { not: null },
      expiryDate: { not: null },
    },
    orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      membershipPlanId: true,
      planName: true,
      startDate: true,
      expiryDate: true,
      status: true,
    },
  });

  const expiredIds: string[] = [];
  const upcomingIds: string[] = [];
  const activeIds: string[] = [];
  let activePeriod: (typeof periods)[number] | null = null;
  let hasUpcoming = false;
  let latestExpiredPeriod: (typeof periods)[number] | null = null;

  for (const p of periods) {
    const startYmd = ymdOf(p.startDate);
    const expiryYmd = ymdOf(p.expiryDate);
    const desired = classifyPeriodStatus(startYmd, expiryYmd, todayYmd);
    if (desired === 'EXPIRED' && p.status !== 'EXPIRED') {
      expiredIds.push(p.id);
    } else if (desired === 'UPCOMING' && p.status !== 'UPCOMING') {
      upcomingIds.push(p.id);
    } else if (desired === 'ACTIVE' && p.status !== 'ACTIVE') {
      activeIds.push(p.id);
    }
    if (desired === 'ACTIVE' && !activePeriod) {
      activePeriod = p;
    } else if (desired === 'UPCOMING') {
      hasUpcoming = true;
    } else if (desired === 'EXPIRED' && expiryYmd && startYmd) {
      const prevExp = latestExpiredPeriod
        ? ymdOf(latestExpiredPeriod.expiryDate)
        : null;
      const prevStart = latestExpiredPeriod
        ? ymdOf(latestExpiredPeriod.startDate)
        : null;
      if (
        !latestExpiredPeriod ||
        (prevExp !== null && expiryYmd > prevExp) ||
        (expiryYmd === prevExp && prevStart !== null && startYmd >= prevStart)
      ) {
        latestExpiredPeriod = p;
      }
    }
  }

  if (expiredIds.length) {
    await db.membershipHistory.updateMany({
      where: { id: { in: expiredIds } },
      data: { status: 'EXPIRED' },
    });
  }
  if (upcomingIds.length) {
    await db.membershipHistory.updateMany({
      where: { id: { in: upcomingIds } },
      data: { status: 'UPCOMING' },
    });
  }
  if (activeIds.length) {
    await db.membershipHistory.updateMany({
      where: { id: { in: activeIds } },
      data: { status: 'ACTIVE' },
    });
  }

  if (member.status === 'ARCHIVED' || member.status === 'INACTIVE') return;

  if (activePeriod) {
    const nextPlanId = activePeriod.membershipPlanId;
    const nextPlanName = activePeriod.planName;
    const nextStart = activePeriod.startDate;
    const nextExpiry = activePeriod.expiryDate;
    const changed =
      member.membershipPlanId !== nextPlanId ||
      member.membershipPlanName !== nextPlanName ||
      ymdOf(member.membershipStartDate) !== ymdOf(nextStart) ||
      ymdOf(member.membershipExpiryDate) !== ymdOf(nextExpiry) ||
      member.status !== 'ACTIVE';
    if (changed) {
      await db.member.update({
        where: { id: memberId },
        data: {
          membershipPlanId: nextPlanId,
          membershipPlanName: nextPlanName,
          membershipStartDate: nextStart,
          membershipExpiryDate: nextExpiry,
          status: 'ACTIVE',
        },
      });
    }
    return;
  }

  // No active scheduled period: reflect latest EXPIRED period (e.g. a backdated
  // receipt whose term already ended) or mark member EXPIRED if stored expiry passed.
  const memberStartYmd = ymdOf(member.membershipStartDate);
  const memberExpiryYmd = ymdOf(member.membershipExpiryDate);
  const memberExpiryPassed = Boolean(
    memberExpiryYmd &&
      classifyPeriodStatus(memberStartYmd, memberExpiryYmd, todayYmd) ===
        'EXPIRED',
  );
  if (!hasUpcoming && latestExpiredPeriod && (!memberExpiryYmd || memberExpiryPassed)) {
    const latestExpYmd = ymdOf(latestExpiredPeriod.expiryDate)!;
    if (!memberExpiryYmd || latestExpYmd >= memberExpiryYmd) {
      const nextPlanId = latestExpiredPeriod.membershipPlanId;
      const nextPlanName = latestExpiredPeriod.planName;
      const nextStart = latestExpiredPeriod.startDate;
      const nextExpiry = latestExpiredPeriod.expiryDate;
      const changed =
        member.membershipPlanId !== nextPlanId ||
        member.membershipPlanName !== nextPlanName ||
        memberStartYmd !== ymdOf(nextStart) ||
        memberExpiryYmd !== latestExpYmd ||
        member.status !== 'EXPIRED';
      if (changed) {
        await db.member.update({
          where: { id: memberId },
          data: {
            membershipPlanId: nextPlanId,
            membershipPlanName: nextPlanName,
            membershipStartDate: nextStart,
            membershipExpiryDate: nextExpiry,
            status: 'EXPIRED',
          },
        });
      }
      return;
    }
  }
  if (memberExpiryPassed && member.status !== 'EXPIRED') {
    await db.member.update({
      where: { id: memberId },
      data: { status: 'EXPIRED' },
    });
  }
}

export const MEMBERSHIP_SYNC_TTL_MS = 60_000;

interface SyncCacheEntry {
  todayYmd: string;
  syncedAtMs: number;
  inFlight: Promise<void> | null;
}

export interface SyncMembershipsOptions {
  force?: boolean;
  ttlMs?: number;
}

let syncCache = new WeakMap<object, SyncCacheEntry>();

/** Clears cached bulk-sync state (targeted to one Prisma client or globally). */
export function resetMembershipSyncCache(db?: object): void {
  if (db) {
    syncCache.delete(db);
  } else {
    syncCache = new WeakMap();
  }
}

/**
 * Bulk idempotent sync across all members using Asia/Kolkata calendar date.
 * Coalesces concurrent calls and skips redundant bulk UPDATEs within a short
 * TTL for the same IST day, while re-running immediately whenever the IST
 * calendar date rolls over (or when `options.force` is true).
 */
export async function syncAllMemberMemberships(
  db: Db,
  todayYmd = istDate(new Date()),
  options?: SyncMembershipsOptions,
): Promise<void> {
  const ttlMs = options?.ttlMs ?? MEMBERSHIP_SYNC_TTL_MS;
  const force = options?.force ?? false;
  const now = Date.now();
  const entry = syncCache.get(db);

  if (!force && entry && entry.todayYmd === todayYmd) {
    if (entry.inFlight) return entry.inFlight;
    if (ttlMs > 0 && now - entry.syncedAtMs < ttlMs) return;
  }

  const run = runBulkMembershipSync(db, todayYmd).then(
    () => {
      const current = syncCache.get(db);
      if (!current || current.todayYmd <= todayYmd) {
        syncCache.set(db, {
          todayYmd,
          syncedAtMs: Date.now(),
          inFlight: null,
        });
      }
    },
    (err) => {
      const current = syncCache.get(db);
      if (current?.inFlight === run) {
        syncCache.set(db, {
          todayYmd: current.todayYmd,
          syncedAtMs: current.syncedAtMs,
          inFlight: null,
        });
      }
      throw err;
    },
  );

  syncCache.set(db, {
    todayYmd,
    syncedAtMs: entry?.todayYmd === todayYmd ? entry.syncedAtMs : 0,
    inFlight: run,
  });

  return run;
}

async function runBulkMembershipSync(db: Db, todayYmd: string): Promise<void> {
  // 1. Mark passed scheduled periods as EXPIRED.
  await db.$executeRaw`
    UPDATE ${HISTORY_TABLE}
    SET "status" = 'EXPIRED'::${PERIOD_STATUS_TYPE}
    WHERE "status" IN ('ACTIVE'::${PERIOD_STATUS_TYPE}, 'UPCOMING'::${PERIOD_STATUS_TYPE})
      AND "start_date" IS NOT NULL
      AND "expiry_date" IS NOT NULL
      AND (
        "expiry_date" < ${todayYmd}::date
        OR ("expiry_date" > "start_date" AND "expiry_date" <= ${todayYmd}::date)
      )`;

  // 2. Promote upcoming scheduled periods whose window has started into ACTIVE.
  await db.$executeRaw`
    UPDATE ${HISTORY_TABLE}
    SET "status" = 'ACTIVE'::${PERIOD_STATUS_TYPE}
    WHERE "status" = 'UPCOMING'::${PERIOD_STATUS_TYPE}
      AND "start_date" IS NOT NULL
      AND "expiry_date" IS NOT NULL
      AND "start_date" <= ${todayYmd}::date
      AND (
        "expiry_date" > ${todayYmd}::date
        OR "expiry_date" = "start_date"
      )`;

  // 3. Synchronize members who have an ACTIVE dated scheduled period (earliest active first).
  await db.$executeRaw`
    WITH current_period AS (
      SELECT DISTINCT ON ("member_id")
        "member_id",
        "membership_plan_id",
        "plan_name",
        "start_date",
        "expiry_date"
      FROM ${HISTORY_TABLE}
      WHERE "status" = 'ACTIVE'::${PERIOD_STATUS_TYPE}
        AND "start_date" IS NOT NULL
        AND "expiry_date" IS NOT NULL
        AND "start_date" <= ${todayYmd}::date
        AND (
          "expiry_date" > ${todayYmd}::date
          OR "expiry_date" = "start_date"
        )
      ORDER BY "member_id", "start_date" ASC, "created_at" ASC
    )
    UPDATE ${MEMBERS_TABLE} AS m
    SET
      "membership_plan_id" = cp."membership_plan_id",
      "membership_plan_name" = cp."plan_name",
      "membership_start_date" = cp."start_date",
      "membership_expiry_date" = cp."expiry_date",
      "status" = 'ACTIVE'::${MEMBER_STATUS_TYPE}
    FROM current_period AS cp
    WHERE m."id" = cp."member_id"
      AND m."status" NOT IN ('ARCHIVED'::${MEMBER_STATUS_TYPE}, 'INACTIVE'::${MEMBER_STATUS_TYPE})
      AND (
        m."membership_plan_id" IS DISTINCT FROM cp."membership_plan_id"
        OR m."membership_plan_name" IS DISTINCT FROM cp."plan_name"
        OR m."membership_start_date" IS DISTINCT FROM cp."start_date"
        OR m."membership_expiry_date" IS DISTINCT FROM cp."expiry_date"
        OR m."status" <> 'ACTIVE'::${MEMBER_STATUS_TYPE}
      )`;

  // 4. Mark members with no ACTIVE scheduled period and a passed expiry date as EXPIRED.
  await db.$executeRaw`
    UPDATE ${MEMBERS_TABLE} AS m
    SET "status" = 'EXPIRED'::${MEMBER_STATUS_TYPE}
    WHERE m."status" = 'ACTIVE'::${MEMBER_STATUS_TYPE}
      AND m."membership_expiry_date" IS NOT NULL
      AND (
        m."membership_expiry_date" < ${todayYmd}::date
        OR (
          m."membership_start_date" IS NOT NULL
          AND m."membership_expiry_date" > m."membership_start_date"
          AND m."membership_expiry_date" <= ${todayYmd}::date
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ${HISTORY_TABLE} AS h
        WHERE h."member_id" = m."id"
          AND h."status" = 'ACTIVE'::${PERIOD_STATUS_TYPE}
          AND h."start_date" IS NOT NULL
          AND h."expiry_date" IS NOT NULL
          AND h."start_date" <= ${todayYmd}::date
          AND (
            h."expiry_date" > ${todayYmd}::date
            OR h."expiry_date" = h."start_date"
          )
      )`;
}
