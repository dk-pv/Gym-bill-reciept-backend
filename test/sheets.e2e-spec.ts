import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type TestAgent from 'supertest/lib/agent.js';
import { AppConfig } from '../src/config.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { SHEET_COLUMNS, SheetsSyncService } from '../src/sheets/sheets.js';
import { adminClient, createApp, CSRF, key } from './helpers.js';

// A service account key made for this test, and the environment that points the app at
// the fake Google below. Real Google is never called.
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const dir = mkdtempSync(join(tmpdir(), 'gym-sheets-'));
const keyFile = join(dir, 'service-account.json');
writeFileSync(
  keyFile,
  JSON.stringify({
    type: 'service_account',
    client_email: 'receipts@bnb-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }),
);
Object.assign(process.env, {
  GOOGLE_SHEETS_ID: 'test-sheet-id',
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: keyFile,
  GOOGLE_SHEETS_TAB: 'Receipts',
});

/** Fake Google: OAuth token endpoint + Sheets values API over one in-memory sheet. */
const google = {
  rows: [] as unknown[][],
  mode: 'ok' as
    | 'ok'
    | 'down'
    | 'bad-credentials'
    | 'rate-limited'
    | 'lose-append-response',
  tokens: 0,
  beforeWrite: undefined as (() => Promise<void>) | undefined,
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const realFetch = globalThis.fetch;

async function fakeFetch(input: string | URL, init: RequestInit = {}) {
  const url = new URL(input);
  if (!url.hostname.endsWith('googleapis.com')) return realFetch(input, init);
  if (google.mode === 'down') throw new TypeError('fetch failed');

  if (url.hostname === 'oauth2.googleapis.com') {
    if (google.mode === 'bad-credentials') {
      return json(400, {
        error: 'invalid_grant',
        error_description: 'Invalid JWT Signature.',
      });
    }
    const assertion = new URLSearchParams(init.body as URLSearchParams).get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    const signed = createVerify('RSA-SHA256')
      .update(`${header}.${claims}`)
      .verify(publicKey, signature, 'base64url');
    const c = JSON.parse(Buffer.from(claims, 'base64url').toString()) as {
      scope: string;
    };
    if (!signed || c.scope !== 'https://www.googleapis.com/auth/spreadsheets') {
      return json(400, { error: 'invalid_grant' });
    }
    google.tokens++;
    return json(200, { access_token: `token-${google.tokens}`, expires_in: 3600 });
  }

  const headers = init.headers as Record<string, string>;
  if (
    google.mode === 'bad-credentials' ||
    headers.authorization !== `Bearer token-${google.tokens}`
  ) {
    return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
  }
  if (google.mode === 'rate-limited') {
    return json(429, { error: { code: 429, message: 'Quota exceeded for quota metric Write requests' } });
  }
  const [, sheetId, range] = /\/v4\/spreadsheets\/([^/]+)\/values\/(.+)$/.exec(
    url.pathname,
  )!;
  expect(sheetId).toBe('test-sheet-id');
  const a1 = decodeURIComponent(range);
  expect(a1.startsWith("'Receipts'!")).toBe(true);
  const method = init.method ?? 'GET';

  if (method === 'GET') {
    return json(
      200,
      google.rows.length ? { values: google.rows.map((r) => [r[0]]) } : {},
    );
  }
  await google.beforeWrite?.();
  const values = (JSON.parse(init.body as string) as { values: unknown[][] }).values;
  if (method === 'PUT') {
    const row = Number(/!A(\d+):/.exec(a1)![1]);
    google.rows[row - 1] = values[0];
    return json(200, { updatedRange: a1 });
  }
  google.rows.push(values[0]); // append
  if (google.mode === 'lose-append-response') {
    return json(503, { error: { code: 503, message: 'The service is currently unavailable.' } });
  }
  return json(200, { updates: { updatedRows: 1 } });
}

describe('Google Sheets history (e2e, fake Google)', () => {
  let app: NestExpressApplication;
  let agent: TestAgent;
  let prisma: PrismaService;
  let sheets: SheetsSyncService;
  let plan: { id: string };

  const rowsFor = (receiptNumber: string) =>
    google.rows.filter((r) => r[0] === receiptNumber);
  const syncOf = (receiptId: string) =>
    prisma.sheetSync.findUniqueOrThrow({ where: { receiptId } });
  /** The receipt's Sheets status as the history list reports it. */
  async function listed(r: { id: string; receiptNumber: string }) {
    const res = await agent
      .get('/api/v1/receipts')
      .query({ q: r.receiptNumber })
      .expect(200);
    return res.body.data.find((x: { id: string }) => x.id === r.id).sheetStatus;
  }
  async function issue(memberName = 'Sheets Member') {
    const body = {
      memberName,
      memberCode: 'S-1',
      membershipType: 'Monthly',
      membershipEnd: '2027-01-14',
      items: [{ catalogueItemId: plan.id, quantity: 2 }],
      discount: '100',
      paymentMethod: 'CASH',
      amountReceived: '2000',
    };
    const quote = await agent
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: body.items, discount: body.discount, amountReceived: body.amountReceived })
      .expect(200);
    const res = await agent
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({ ...body, quoteHash: quote.body.quoteHash })
      .expect(201);
    return res.body as { id: string; receiptNumber: string };
  }
  const retry = () =>
    agent.post('/api/v1/sheets/retry').set(CSRF).send().expect(200);

  beforeAll(async () => {
    vi.stubGlobal('fetch', fakeFetch);
    app = await createApp();
    prisma = app.get(PrismaService);
    sheets = app.get(SheetsSyncService);
    agent = await adminClient(app);
    plan = (
      await agent
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Sheets test plan', price: '1000' })
        .expect(201)
    ).body;
    // Receipts made by other test files before this one: copy them now.
    await sheets.drain();
  });
  afterAll(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    google.mode = 'ok';
    google.beforeWrite = undefined;
  });

  it('1. copies a saved receipt to the sheet as one row, under a header row', async () => {
    const r = await issue();
    await sheets.drain();
    expect(google.rows[0]).toEqual([...SHEET_COLUMNS]);
    const [row] = rowsFor(r.receiptNumber);
    expect(row).toEqual([
      r.receiptNumber,
      expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      expect.stringMatching(/^\d\d:\d\d$/),
      'Sheets Member',
      'S-1',
      'Monthly',
      '2027-01-14',
      'Sheets test plan x2',
      2000,
      100,
      1900,
      'Cash',
      2000,
      100,
      'ISSUED',
    ]);
    expect(await syncOf(r.id)).toMatchObject({ status: 'SYNCED', lastError: null });
    expect((await agent.get('/api/v1/sheets/status').expect(200)).body).toMatchObject({ state: 'connected', pending: 0, failed: 0, lastSyncedAt: expect.any(String) });
    const detail = await agent.get(`/api/v1/receipts/${r.id}`).expect(200);
    expect(detail.body.sheetSync.status).toBe('SYNCED');
    expect(detail.body.sheetStatus).toBe('SYNCED');
    expect(await listed(r)).toBe('SYNCED');
  });

  it('2-3. saves receipts while Google is unreachable, then catches up', async () => {
    google.mode = 'down';
    const before = await prisma.receipt.count();
    const r = await issue('Offline Member');
    expect(await prisma.receipt.count()).toBe(before + 1); // saved regardless
    await sheets.drain();
    const waiting = await syncOf(r.id);
    expect(waiting).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(waiting.lastError).toContain('unreachable');
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(rowsFor(r.receiptNumber)).toHaveLength(0);
    expect((await agent.get('/api/v1/sheets/status').expect(200)).body).toMatchObject({ state: 'google_unavailable', lastError: expect.stringContaining('unreachable') });
    expect(await listed(r)).toBe('PENDING');

    google.mode = 'ok';
    await sheets.drain(); // still backing off: nothing happens yet
    expect((await syncOf(r.id)).status).toBe('PENDING');
    await retry(); // "Retry now"
    await sheets.drain();
    expect(await syncOf(r.id)).toMatchObject({ status: 'SYNCED', attempts: 0 });
    expect(rowsFor(r.receiptNumber)).toHaveLength(1);
    expect(await listed(r)).toBe('SYNCED');
  });

  it('4. syncing the same receipt again and again keeps exactly one row', async () => {
    const r = await issue('Repeat Member');
    await sheets.drain();
    for (let i = 0; i < 3; i++) {
      await prisma.sheetSync.update({
        where: { receiptId: r.id },
        data: { status: 'PENDING', syncedAt: null, revision: { increment: 1 } },
      });
      await sheets.drain();
    }
    expect(rowsFor(r.receiptNumber)).toHaveLength(1);
    expect((await syncOf(r.id)).status).toBe('SYNCED');
  });

  it('5. finds its row when an append landed but the reply was lost', async () => {
    google.mode = 'lose-append-response';
    const r = await issue('Lost Reply Member');
    await sheets.drain();
    expect((await syncOf(r.id)).status).toBe('PENDING');
    expect(rowsFor(r.receiptNumber)).toHaveLength(1); // the row is there already

    google.mode = 'ok';
    await retry();
    await sheets.drain();
    expect(rowsFor(r.receiptNumber)).toHaveLength(1); // updated, not appended again
    expect((await syncOf(r.id)).status).toBe('SYNCED');
  });

  it('6. marks receipts failed on invalid credentials, keeps them, and retries after the fix', async () => {
    google.mode = 'bad-credentials';
    const r = await issue('Bad Key Member');
    await sheets.drain(); // Sheets rejects the old token: sign in again next time
    await retry();
    await sheets.drain(); // sign-in itself is refused: needs a person
    const failed = await syncOf(r.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.lastError).toContain('invalid_grant');
    const status = await agent.get('/api/v1/sheets/status').expect(200);
    expect(status.body).toMatchObject({ state: 'failed', configured: true, problem: null });
    expect(status.body.failed).toBeGreaterThanOrEqual(1);
    expect(await listed(r)).toBe('FAILED');
    // The receipt itself is untouched.
    const saved = await agent.get(`/api/v1/receipts/${r.id}`).expect(200);
    expect(saved.body).toMatchObject({ status: 'ISSUED', total: '1900', sheetStatus: 'FAILED' });

    google.mode = 'ok'; // credentials fixed
    expect((await retry()).body.requeued).toBeGreaterThanOrEqual(1);
    await sheets.drain();
    expect((await syncOf(r.id)).status).toBe('SYNCED');
    expect(rowsFor(r.receiptNumber)).toHaveLength(1);
  });

  it('7. backs off when Google rate-limits, without duplicate rows', async () => {
    google.mode = 'rate-limited';
    const r = await issue('Busy Member');
    await sheets.drain();
    const limited = await syncOf(r.id);
    expect(limited.status).toBe('PENDING');
    expect(limited.lastError).toContain('429');
    google.mode = 'ok';
    await retry();
    await sheets.drain();
    expect(rowsFor(r.receiptNumber)).toHaveLength(1);
    expect((await syncOf(r.id)).status).toBe('SYNCED');
  });

  it('updates the same row to VOID, even when the void lands during a sync', async () => {
    google.mode = 'down'; // hold the automatic first sync back
    const r = await issue('Void Member');
    await sheets.drain();
    google.mode = 'ok';
    await retry();
    google.beforeWrite = async () => {
      google.beforeWrite = undefined;
      await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'Entered twice' })
        .expect(200);
    };
    await sheets.drain(); // writes ISSUED while the void commits
    await sheets.drain(); // the void's revision is still queued
    const rows = rowsFor(r.receiptNumber);
    expect(rows).toHaveLength(1);
    expect(rows[0].at(-1)).toBe('VOID');
    expect(await syncOf(r.id)).toMatchObject({ status: 'SYNCED', revision: 2 });
  });

  it('reports a broken key file without echoing its contents, and never throws', async () => {
    const bad = join(dir, 'broken.json');
    writeFileSync(bad, '-----BEGIN PRIVATE KEY-----\nMIIsecretmaterial\n');
    const service = new SheetsSyncService(prisma, {
      googleSheetId: 'x',
      googleKeyFile: bad,
      googleSheetTab: 'Receipts',
    } as AppConfig);
    expect(service.configured).toBe(false);
    expect(service.problem).toContain('cannot read a JSON key');
    expect(service.problem).not.toContain('secret');
    expect(await service.status()).toMatchObject({ state: 'not_configured', configured: false });
  });
});
