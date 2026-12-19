import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  Controller,
  Get,
  HttpCode,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Prisma, SheetSyncStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { AppConfig } from '../config.js';
import { Roles } from '../auth/auth.guard.js';
import { describeError } from '../common/http.js';
import type { Decimal } from '../common/money.js';
import { istDate } from '../receipts/numbering.js';

/**
 * Google Sheets receipt history (docs/GOOGLE-SHEETS.md).
 *
 * PostgreSQL is the source of truth. Every receipt gets a `sheet_sync` row in the same
 * transaction that saves it (an outbox), and this service copies receipts to the sheet
 * after they commit, so Google being down, slow or misconfigured never stops or undoes a
 * receipt. Each receipt is one row, found by its receipt number: a retry or a void updates
 * that row instead of adding another.
 */

export const SHEET_COLUMNS = [
  'Receipt Number',
  'Date',
  'Time',
  'Member Name',
  'Member ID',
  'Membership Type',
  'Membership Validity',
  'Items Summary',
  'Subtotal',
  'Discount',
  'Total',
  'Payment Method',
  'Amount Received',
  'Change',
  'Status',
] as const;

const PAYMENT = {
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank transfer',
};
const IST_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
});
const amount = (d: Decimal) => Number(d.toFixed(2));

type ReceiptWithItems = Prisma.ReceiptGetPayload<{ include: { items: true } }>;

/** The sheet row for a receipt. Amounts are numbers so the sheet can add them up. */
export function sheetRow(r: ReceiptWithItems): (string | number)[] {
  return [
    r.receiptNumber,
    istDate(r.issuedAt),
    IST_TIME.format(r.issuedAt),
    r.memberName,
    r.memberCode ?? '',
    r.membershipType ?? '',
    r.membershipEnd?.toISOString().slice(0, 10) ?? '',
    [...r.items]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((i) => `${i.name} x${i.quantity}`)
      .join('; '),
    amount(r.subtotal),
    amount(r.discount),
    amount(r.total),
    PAYMENT[r.paymentMethod],
    amount(r.amountReceived),
    amount(r.changeDue),
    r.status,
  ];
}

/** A failed Google call. Permanent ones need a person (credentials, sharing, sheet name). */
export class SheetsError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const TIMEOUT_MS = 20_000;
const base64url = (data: string | Buffer) =>
  Buffer.from(data).toString('base64url');

/** Minimal Sheets API v4 client: service-account token + read column A + write one row. */
export class GoogleSheetsClient {
  private token?: { value: string; expires: number };

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly sheetId: string,
    private readonly tab: string,
  ) {}

  /** Writes the receipt's row: in place if its number is already in column A, else appended. */
  async upsertRow(row: (string | number)[]) {
    const tab = `'${this.tab.replaceAll("'", "''")}'`;
    const lastColumn = String.fromCharCode(64 + SHEET_COLUMNS.length);
    const column = await this.request<{ values?: string[][] }>(
      'GET',
      `/values/${encodeURIComponent(`${tab}!A:A`)}`,
    );
    const numbers = (column.values ?? []).map((v) => v[0]);
    if (!numbers.length) {
      await this.request(
        'PUT',
        `/values/${encodeURIComponent(`${tab}!A1:${lastColumn}1`)}?valueInputOption=RAW`,
        { values: [SHEET_COLUMNS] },
      );
    }
    const index = numbers.indexOf(String(row[0]));
    if (index >= 0) {
      const n = index + 1;
      await this.request(
        'PUT',
        `/values/${encodeURIComponent(`${tab}!A${n}:${lastColumn}${n}`)}?valueInputOption=RAW`,
        { values: [row] },
      );
    } else {
      // ponytail: one writer (this API process) appends, so no two appends race; running
      // several API instances would need a lock around read-then-append.
      await this.request(
        'POST',
        `/values/${encodeURIComponent(`${tab}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        { values: [row] },
      );
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60_000)
      return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify({
        iss: this.key.client_email,
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600,
      }),
    )}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256')
        .update(unsigned)
        .sign(this.key.private_key, 'base64url');
    } catch {
      throw new SheetsError('The service account private key is invalid', true);
    }
    const body = await this.fetchJson<{ access_token: string; expires_in: number }>(
      TOKEN_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${signature}`,
        }),
      },
      'Google sign-in',
    );
    this.token = {
      value: body.access_token,
      expires: Date.now() + body.expires_in * 1000,
    };
    return this.token.value;
  }

  private async request<T>(method: string, path: string, json?: unknown) {
    const token = await this.accessToken();
    try {
      return await this.fetchJson<T>(
        `${SHEETS_URL}/${encodeURIComponent(this.sheetId)}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(json !== undefined && { 'content-type': 'application/json' }),
          },
          body: json === undefined ? undefined : JSON.stringify(json),
        },
        'Google Sheets',
      );
    } catch (e) {
      // An expired or revoked token: sign in again on the next attempt.
      if (e instanceof SheetsError && e.status === 401) {
        this.token = undefined;
        throw new SheetsError(e.message, false);
      }
      throw e;
    }
  }

  private async fetchJson<T>(url: string, init: RequestInit, what: string) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new SheetsError(`${what} unreachable: ${(e as Error).message}`, false);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text.slice(0, 200);
      try {
        const body = JSON.parse(text) as {
          error?: string | { message?: string };
          error_description?: string;
        };
        detail =
          typeof body.error === 'object'
            ? (body.error.message ?? detail)
            : [body.error, body.error_description].filter(Boolean).join(': ') ||
              detail;
      } catch {
        // not JSON: keep the text
      }
      // 400 bad range/tab, 401/403 credentials or sharing, 404 no such sheet: a person
      // must fix these. 429 (rate limit) and 5xx are worth retrying on their own.
      const permanent = [400, 401, 403, 404].includes(res.status);
      throw new SheetsError(
        `${what} ${res.status}: ${detail}`,
        permanent,
        res.status,
      );
    }
    return (await res.json()) as T;
  }
}

const SYNC_INTERVAL_MS = 60_000;
const BATCH = 20;
/** 30 s, 1 min, 2 min ... capped at 1 hour. Transient failures are retried indefinitely. */
const backoff = (attempts: number) =>
  Math.min(30_000 * 2 ** (attempts - 1), 3_600_000);

@Injectable()
export class SheetsSyncService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger('GoogleSheets');
  private readonly client?: GoogleSheetsClient;
  /** Why the sheet cannot be used, when it is configured incorrectly. */
  readonly problem?: string;
  private timer?: NodeJS.Timeout;
  private chain = Promise.resolve();
  private queued = false;

  constructor(
    private readonly prisma: PrismaService,
    config: AppConfig,
  ) {
    const { googleSheetId: id, googleKeyFile: file } = config;
    if (!id && !file) return; // not set up yet: receipts wait as PENDING
    try {
      if (!id || !file) {
        throw new Error(
          'set both GOOGLE_SHEETS_ID and GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
        );
      }
      let key: Partial<ServiceAccountKey>;
      try {
        key = JSON.parse(readFileSync(file, 'utf8')) as typeof key;
      } catch {
        // Never echo the parse error: it can quote part of the private key.
        throw new Error(`cannot read a JSON key from ${file}`);
      }
      if (
        typeof key.client_email !== 'string' ||
        typeof key.private_key !== 'string'
      ) {
        throw new Error('the key file is not a service account JSON key');
      }
      this.client = new GoogleSheetsClient(
        key as ServiceAccountKey,
        id,
        config.googleSheetTab,
      );
    } catch (e) {
      // Logged, never thrown: a Sheets problem must not stop receipts.
      this.problem = `Google Sheets is not set up correctly: ${(e as Error).message}`;
      this.log.error(this.problem);
    }
  }

  get configured() {
    return !!this.client;
  }

  /**
   * One receipt's copy in the sheet, as the app shows it: its queue status, except that a copy
   * not yet made reads NOT_CONFIGURED while the sheet is not set up (it cannot be made until it
   * is). null: no queue row (saved before Sheets sync existed).
   */
  receiptState(status: SheetSyncStatus | null | undefined) {
    if (!status) return null;
    return status !== 'SYNCED' && !this.configured ? 'NOT_CONFIGURED' : status;
  }

  onApplicationBootstrap() {
    if (!this.client) return;
    this.timer = setInterval(() => void this.drain(), SYNC_INTERVAL_MS);
    this.timer.unref();
    void this.drain();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Syncs soon (after a receipt commits). Never throws, never delays the caller. */
  kick() {
    void this.drain();
  }

  /** One sync pass, run after any pass in progress. Resolves when it has finished. */
  drain(): Promise<void> {
    if (!this.client) return Promise.resolve();
    if (!this.queued) {
      this.queued = true;
      this.chain = this.chain
        .then(() => {
          this.queued = false;
          return this.pass();
        })
        .catch((e: unknown) =>
          this.log.error(`Sync pass stopped: ${describeError(e)}`),
        );
    }
    return this.chain;
  }

  /**
   * The sheet's state. "connected" only once a receipt has actually reached the sheet, never
   * because the API started. When the database itself fails, the request answers 503 instead.
   */
  async status() {
    const { groups, latest } = await this.prisma.withRetry(async () => {
      const groups = await this.prisma.sheetSync.groupBy({
        by: ['status'],
        _count: { _all: true },
        _max: { syncedAt: true },
      });
      const latest = await this.prisma.sheetSync.findFirst({
        where: { status: { not: 'SYNCED' }, lastError: { not: null } },
        orderBy: { updatedAt: 'desc' },
        select: { lastError: true },
      });
      return { groups, latest };
    });
    const count = (s: string) =>
      groups.find((g) => g.status === s)?._count._all ?? 0;
    const [pending, synced, failed] = [count('PENDING'), count('SYNCED'), count('FAILED')];
    const state = !this.client
      ? 'not_configured'
      : failed
        ? 'failed' // needs a person: credentials, sharing, sheet or tab name
        : pending && latest
          ? 'google_unavailable' // a copy failed and is retried on its own (Google down, slow or rate-limiting)
          : pending
            ? 'pending'
            : synced
              ? 'connected'
              : 'not_verified'; // set up, but nothing has been copied yet
    return {
      state,
      configured: this.configured,
      problem: this.problem ?? null,
      pending,
      synced,
      failed,
      lastError: latest?.lastError ?? null,
      lastSyncedAt:
        groups.find((g) => g.status === 'SYNCED')?._max.syncedAt ?? null,
    };
  }

  /** Queues failed receipts again and retries waiting ones now. */
  async retry() {
    const failed = await this.prisma.sheetSync.updateMany({
      where: { status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date() },
    });
    await this.prisma.sheetSync.updateMany({
      where: { status: 'PENDING', nextAttemptAt: { gt: new Date() } },
      data: { nextAttemptAt: new Date() },
    });
    this.kick();
    return { requeued: failed.count };
  }

  private async pass() {
    for (;;) {
      const due = await this.prisma.sheetSync.findMany({
        where: { status: 'PENDING', nextAttemptAt: { lte: new Date() } },
        orderBy: { nextAttemptAt: 'asc' },
        take: BATCH,
        include: { receipt: { include: { items: true } } },
      });
      for (const job of due) {
        // Stop at the first failure: Google is down, rate-limiting or misconfigured.
        if (!(await this.syncOne(job))) return;
      }
      if (due.length < BATCH) return;
    }
  }

  private async syncOne(
    job: Prisma.SheetSyncGetPayload<{
      include: { receipt: { include: { items: true } } };
    }>,
  ) {
    // Only the revision that was read is marked: a void that lands meanwhile stays queued.
    const mine = { receiptId: job.receiptId, revision: job.revision };
    try {
      await this.client!.upsertRow(sheetRow(job.receipt));
      await this.prisma.sheetSync.updateMany({
        where: mine,
        data: {
          status: 'SYNCED',
          syncedAt: new Date(),
          lastError: null,
          attempts: 0,
        },
      });
      return true;
    } catch (e) {
      const permanent = e instanceof SheetsError && e.permanent;
      const attempts = job.attempts + 1;
      const message = (
        e instanceof SheetsError
          ? e.message
          : `Unexpected error: ${describeError(e)}`
      ).slice(0, 500);
      await this.prisma.sheetSync.updateMany({
        where: mine,
        data: {
          status: permanent ? 'FAILED' : 'PENDING',
          attempts,
          lastError: message,
          nextAttemptAt: new Date(Date.now() + backoff(attempts)),
        },
      });
      this.log.warn(
        `${job.receipt.receiptNumber} not copied to Google Sheets (${
          permanent ? 'needs attention' : 'will retry'
        }): ${message}`,
      );
      return false;
    }
  }
}

@ApiTags('sheets')
@Controller('sheets')
export class SheetsController {
  constructor(private readonly sheets: SheetsSyncService) {}

  /** Whether the sheet is set up, and how many receipts are pending, synced or failed. */
  @Get('status')
  status() {
    return this.sheets.status();
  }

  /** Retries failed receipts (after fixing the cause) and waiting ones, now. */
  @Post('retry')
  @Roles('ADMIN')
  @HttpCode(200)
  retry() {
    return this.sheets.retry();
  }
}

@Module({
  controllers: [SheetsController],
  providers: [SheetsSyncService],
  exports: [SheetsSyncService],
})
export class SheetsModule {}
