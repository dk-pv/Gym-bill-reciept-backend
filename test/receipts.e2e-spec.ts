import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type TestAgent from 'supertest/lib/agent.js';
import pg from 'pg';
import request from 'supertest';
import {
  DB_NOT_SET_UP,
  DB_UNREACHABLE,
  MIGRATIONS,
  PrismaService,
} from '../src/database/prisma.service.js';
import { adminClient, binary, createApp, CSRF, key, png } from './helpers.js';

type Agent = TestAgent;

const SETTINGS = {
  businessName: 'Test Gym',
  address: '1 MG Road, Kochi',
  phone: '9876543210',
  receiptPrefix: 'BNB',
  receiptFooter: 'Thank you',
  gstEnabled: false,
  pricesIncludeGst: true,
};
const GST = {
  gstEnabled: true,
  gstin: '27AAPFU0939F1ZV',
  gstLegalName: 'Test Gym LLP',
};

describe('Billing (e2e)', () => {
  let app: NestExpressApplication;
  let agent: Agent;
  let prisma: PrismaService;
  let monthly: { id: string };
  let towel: { id: string };

  const putSettings = (overrides: Record<string, unknown> = {}) =>
    agent
      .put('/api/v1/settings')
      .set(CSRF)
      .send({ ...SETTINGS, ...overrides });
  const addItem = async (body: Record<string, unknown>) =>
    (await agent.post('/api/v1/catalogue').set(CSRF).send(body).expect(201))
      .body;
  /** The quoteHash a user would confirm for this receipt (undefined if the quote fails). */
  const quoteHashFor = async (body: Record<string, unknown>) => {
    const res = await agent.post('/api/v1/receipts/quote').set(CSRF).send({
      items: body.items,
      discount: body.discount,
      amountReceived: body.amountReceived,
    });
    return res.status === 200 ? (res.body.quoteHash as string) : undefined;
  };
  /** Sends a receipt the way the web app does: quote first, then save with its hash. */
  const send = (path: string, body: Record<string, unknown>, k: string) => {
    const res = quoteHashFor(body).then((quoteHash) =>
      agent
        .post(path)
        .set(CSRF)
        .set('Idempotency-Key', k)
        .send({ quoteHash, ...body }),
    );
    return Object.assign(res, {
      expect: async (status: number) => {
        const r = await res;
        expect(r.status, JSON.stringify(r.body)).toBe(status);
        return r;
      },
    });
  };
  const issue = (body: Record<string, unknown>, idempotencyKey = key()) =>
    send('/api/v1/receipts', body, idempotencyKey);
  const reissue = (id: string, body: Record<string, unknown>) =>
    send(`/api/v1/receipts/${id}/reissue`, body, key());
  const pdf = (id: string, format: string) =>
    agent
      .get(`/api/v1/receipts/${id}/pdf`)
      .query({ format })
      .buffer(true)
      .parse(binary)
      .expect(200);
  const simpleReceipt = (extra: Record<string, unknown> = {}) => ({
    memberName: 'Asha Menon',
    memberCode: 'M-001',
    memberPhone: '9812345678',
    membershipType: 'Monthly',
    membershipStart: '2026-12-01',
    membershipEnd: '2026-12-31',
    items: [{ catalogueItemId: monthly.id, quantity: 1 }],
    paymentMethod: 'CASH',
    ...extra,
  });

  let seeded: unknown;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    agent = await adminClient(app);
    // As the migration left them, before the tests replace them with test details.
    seeded = await prisma.gymSettings.findUnique({ where: { id: 1 } });
    monthly = await addItem({
      name: 'Monthly membership',
      price: '1500',
      gstRate: '18',
      sacCode: '999723',
    });
    towel = await addItem({
      name: 'Towel',
      price: '99.50',
      gstRate: '5',
      sacCode: '999723',
    });
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    await putSettings().expect(200);
  });

  describe('settings and catalogue', () => {
    it('validates the receipt prefix', async () => {
      await putSettings({ receiptPrefix: 'bnb' }).expect(400);
      await putSettings({ receiptPrefix: 'TOOLONG' }).expect(400);
    });

    it('accepts the business phone as printed', async () => {
      await putSettings({ phone: '(+91) 96457 84580' }).expect(200);
      await putSettings({ phone: '(+91) 9645' }).expect(400);
      await putSettings({ phone: 'call us' }).expect(400);
    });

    it('refuses GST mode while an active item has no SAC code', async () => {
      const bare = await addItem({ name: 'No SAC yet', price: '5' });
      const res = await putSettings(GST).expect(400);
      expect(res.body.message).toContain('No SAC yet');
      await agent
        .patch(`/api/v1/catalogue/${bare.id}`)
        .set(CSRF)
        .send({ active: false })
        .expect(200);
    });

    it('rejects null for required catalogue fields instead of failing with 500', async () => {
      for (const field of ['name', 'price', 'active', 'gstRate']) {
        await agent
          .patch(`/api/v1/catalogue/${towel.id}`)
          .set(CSRF)
          .send({ [field]: null })
          .expect(400);
      }
    });

    it('rejects item names the receipt fonts cannot print', async () => {
      const res = await agent
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Gym 健身', price: '1' })
        .expect(400);
      expect(String(res.body.message)).toContain('健');
    });

    it('keeps GST mode off unless a valid GSTIN and legal name are given', async () => {
      await putSettings({ gstEnabled: true }).expect(400);
      await putSettings({
        gstEnabled: true,
        gstin: '27AAPFU0939F1ZA',
        gstLegalName: 'X',
      }).expect(400);
      const ok = await putSettings(GST).expect(200);
      expect(ok.body.gstEnabled).toBe(true);
    });

    it('rejects duplicate item names and invalid prices', async () => {
      const post = (body: Record<string, unknown>) =>
        agent.post('/api/v1/catalogue').set(CSRF).send(body);
      await post({ name: 'Monthly membership', price: '1' }).expect(409);
      await agent
        .patch(`/api/v1/catalogue/${towel.id}`)
        .set(CSRF)
        .send({ name: 'Monthly membership' })
        .expect(409);
      await post({ name: 'Bad', price: '1.999' }).expect(400);
      await post({ name: 'Bad', price: 10 }).expect(400);
      await post({ name: 'Bad', price: '1', gstRate: '101' }).expect(400);
      await post({ name: '', price: '1' }).expect(400);
    });
  });

  describe('BAR N BOX details', () => {
    it('come from the migration, so a new database is ready to issue receipts', () => {
      expect(seeded).toMatchObject({
        businessName: 'BAR N BOX',
        address: '506, Cyclekaravattam, Meyyanur,\nSalem, Tamil Nadu - 636004.',
        phone: '(+91) 96457 84580',
        receiptPrefix: 'BNB',
        receiptFooter: 'KEEP PUSHING YOUR LIMITS!\nwww.barnbox.com',
        gstEnabled: false,
      });
    });
  });

  describe('receipt creation', () => {
    it('calculates totals on the server and snapshots member, item and issuer details', async () => {
      const res = await issue(
        simpleReceipt({
          items: [
            { catalogueItemId: monthly.id, quantity: 2 },
            { catalogueItemId: towel.id, quantity: 1 },
          ],
          discount: '99.50',
          amountReceived: '3000',
        }),
      ).expect(201);
      const r = res.body;
      expect(r.receiptNumber).toMatch(/^BNB\/\d\d-\d\d\/\d{5}$/);
      expect(r).toMatchObject({
        status: 'ISSUED',
        subtotal: '3099.5',
        discount: '99.5',
        total: '3000',
        cgstAmount: '0',
        amountReceived: '3000',
        changeDue: '0',
        gstApplied: false,
        memberName: 'Asha Menon',
        membershipStart: '2026-12-01T00:00:00.000Z',
        membershipEnd: '2026-12-31T00:00:00.000Z',
        issuer: { businessName: 'Test Gym', gstin: null },
      });
      expect(
        r.items.map(
          (i: { name: string; unitPrice: string; quantity: number }) => [
            i.name,
            i.unitPrice,
            i.quantity,
          ],
        ),
      ).toEqual([
        ['Monthly membership', '1500', 2],
        ['Towel', '99.5', 1],
      ]);
      expect(r).not.toHaveProperty('requestHash');
      expect(r).not.toHaveProperty('idempotencyKey');

      // Later catalogue and settings changes do not rewrite history.
      await agent
        .patch(`/api/v1/catalogue/${monthly.id}`)
        .set(CSRF)
        .send({ price: '1800' })
        .expect(200);
      await putSettings({ businessName: 'Renamed Gym' }).expect(200);
      const again = await agent.get(`/api/v1/receipts/${r.id}`).expect(200);
      expect(again.body.items[0].unitPrice).toBe('1500');
      expect(again.body.issuer.businessName).toBe('Test Gym');
      await agent
        .patch(`/api/v1/catalogue/${monthly.id}`)
        .set(CSRF)
        .send({ price: '1500' })
        .expect(200);
    });

    it('refuses to save totals that differ from the confirmed quote (409 with the new quote)', async () => {
      const body = simpleReceipt({ amountReceived: '2000' });
      const confirmed = await quoteHashFor(body);
      await agent
        .patch(`/api/v1/catalogue/${monthly.id}`)
        .set(CSRF)
        .send({ price: '1600' })
        .expect(200);
      try {
        const before = await prisma.receipt.count();
        const stale = await agent
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({ ...body, quoteHash: confirmed })
          .expect(409);
        expect(stale.body.quote).toMatchObject({ total: '1600', changeDue: '400' });
        expect(stale.body.quote.quoteHash).not.toBe(confirmed);
        expect(await prisma.receipt.count()).toBe(before);
        // Confirming the new quote saves it.
        const saved = await agent
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({ ...body, quoteHash: stale.body.quote.quoteHash })
          .expect(201);
        expect(saved.body.total).toBe('1600');
        // A missing or malformed hash is a validation error.
        await agent
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send(body)
          .expect(400);
      } finally {
        await agent
          .patch(`/api/v1/catalogue/${monthly.id}`)
          .set(CSRF)
          .send({ price: '1500' })
          .expect(200);
      }
    });

    it('rejects member text the receipt cannot print, and accepts Tamil, Malayalam and accents', async () => {
      const bad = await issue(simpleReceipt({ memberName: 'Ravi 💪' })).expect(400);
      expect(String(bad.body.message)).toContain('memberName');
      const ok = await issue(
        simpleReceipt({
          memberName: 'அருண் / അരുൺ / José',
          membershipType: 'மாதாந்திர',
        }),
      ).expect(201);
      expect(ok.body.memberName).toBe('அருண் / അരുൺ / José');

      // Blank text, control characters (NUL used to reach PostgreSQL and fail with 500) and
      // bidi overrides (which can make a name read backwards) are refused with 400.
      for (const memberName of [' ', 'Asha\u0000Menon', 'Asha\nMenon', 'Asha\u202eMenon']) {
        const res = await issue(simpleReceipt({ memberName })).expect(400);
        expect(String(res.body.message)).toContain('memberName');
      }
      await issue(simpleReceipt({ memberCode: 'M-\u0000' })).expect(400);
      await issue(simpleReceipt({ membershipType: 'Gold\u0007' })).expect(400);
      await agent.post('/api/v1/catalogue').set(CSRF).send({ name: 'Bad\u0000', price: '1' }).expect(400);
      await agent.get('/api/v1/receipts').query({ q: 'a\u0000' }).expect(400);
      await agent
        .post(`/api/v1/receipts/${ok.body.id}/void`)
        .set(CSRF)
        .send({ reason: 'Wrong \u0000 name' })
        .expect(400);
    });

    it('refuses a subtotal above 1 crore with 400, not a database error', async () => {
      const huge = await addItem({ name: 'Huge', price: '9999999.99' });
      const lines = { items: [{ catalogueItemId: huge.id, quantity: 2 }] };
      await agent.post('/api/v1/receipts/quote').set(CSRF).send(lines).expect(400);
      await agent
        .patch(`/api/v1/catalogue/${huge.id}`)
        .set(CSRF)
        .send({ active: false })
        .expect(200);
    });

    it('never accepts prices or totals from the client', async () => {
      await issue(simpleReceipt({ total: '1' })).expect(400);
      await issue(
        simpleReceipt({
          items: [{ catalogueItemId: monthly.id, quantity: 1, price: '1' }],
        }),
      ).expect(400);
    });

    it('validates discount, payment and items', async () => {
      await issue(simpleReceipt({ discount: '1500.01' })).expect(400);
      await issue(simpleReceipt({ amountReceived: '1000' })).expect(400); // less than total
      await issue(
        simpleReceipt({ paymentMethod: 'UPI', amountReceived: '2000' }),
      ).expect(400);
      await issue(
        simpleReceipt({
          membershipStart: '2026-12-31',
          membershipEnd: '2026-12-01',
        }),
      ).expect(400);
      await issue(simpleReceipt({ membershipStart: '2026-02-30' })).expect(400);
      await issue(simpleReceipt({ items: [] })).expect(400);
      await issue(
        simpleReceipt({
          items: [
            { catalogueItemId: monthly.id, quantity: 1 },
            { catalogueItemId: monthly.id, quantity: 1 },
          ],
        }),
      ).expect(400);
      const retired = await addItem({
        name: 'Retired',
        price: '10',
        active: false,
      });
      await issue(
        simpleReceipt({
          items: [{ catalogueItemId: retired.id, quantity: 1 }],
        }),
      ).expect(400);
      await agent
        .post('/api/v1/receipts')
        .set(CSRF)
        .send(simpleReceipt())
        .expect(400); // no Idempotency-Key
    });

    it('refuses every new receipt while a temporary "TEST - " item is active', async () => {
      const ok = await issue(simpleReceipt()).expect(201);
      const before = await prisma.receipt.count();
      const temp = await addItem({ name: 'TEST - Monthly', price: '1' });
      try {
        const refused = async (res: Promise<request.Response>) => {
          const r = await res;
          expect(r.status, JSON.stringify(r.body)).toBe(409);
          expect(r.body.message).toMatch(/1 active temporary test item .*"TEST - "/);
        };
        // Only real items, the test item, a reissue, and a direct call that skips the quote
        // (a well-formed but made-up hash): all refused, and nothing is saved or voided.
        await refused(issue(simpleReceipt()));
        await refused(issue(simpleReceipt({ items: [{ catalogueItemId: temp.id, quantity: 1 }] })));
        await refused(reissue(ok.body.id, { ...simpleReceipt(), reason: 'Wrong plan' }));
        await refused(
          agent
            .post('/api/v1/receipts')
            .set(CSRF)
            .set('Idempotency-Key', key())
            .send({ ...simpleReceipt(), quoteHash: '0'.repeat(64) }),
        );
        expect(await prisma.receipt.count()).toBe(before);
        expect((await agent.get(`/api/v1/receipts/${ok.body.id}`).expect(200)).body.status).toBe('ISSUED');
        // The editor can still show totals.
        await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: simpleReceipt().items }).expect(200);
      } finally {
        // Retired (deactivated), it no longer blocks.
        await agent.patch(`/api/v1/catalogue/${temp.id}`).set(CSRF).send({ active: false }).expect(200);
      }
      // Numbering has no gap.
      const next = await issue(simpleReceipt()).expect(201);
      const seq = (n: string) => Number(n.split('/').at(-1));
      expect(seq(next.body.receiptNumber)).toBe(seq(ok.body.receiptNumber) + 1);
    });

    it('computes cash change and a 100% discount', async () => {
      const change = await issue(
        simpleReceipt({ amountReceived: '2000' }),
      ).expect(201);
      expect(change.body.changeDue).toBe('500');
      expect(change.body.showPaymentDetails).toBe(true);
      const free = await issue(simpleReceipt({ discount: '1500' })).expect(201);
      expect(free.body.total).toBe('0');
    });

    it('validates and stores Card, UPI, and showPaymentDetails dynamically', async () => {
      // Card: requires cardType and exact 4 numeric digits; rejects UPI or cash-change fields.
      for (const cardType of ['VISA', 'MASTERCARD', 'RUPAY', 'AMEX', 'OTHER']) {
        const cardRes = await issue(
          simpleReceipt({
            paymentMethod: 'CARD',
            cardType,
            cardLastFour: '4242',
          }),
        ).expect(201);
        expect(cardRes.body.cardType).toBe(cardType);
        expect(cardRes.body.cardLastFour).toBe('4242');
        expect(cardRes.body.upiId).toBeNull();
        expect(cardRes.body.changeDue).toBe('0');
      }
      await issue(simpleReceipt({ paymentMethod: 'CARD' })).expect(400);
      await issue(
        simpleReceipt({ paymentMethod: 'CARD', cardType: 'VISA', cardLastFour: '42a2' }),
      ).expect(400);
      await issue(
        simpleReceipt({ paymentMethod: 'CARD', cardType: 'VISA', cardLastFour: '424' }),
      ).expect(400);
      await issue(
        simpleReceipt({
          paymentMethod: 'CARD',
          cardType: 'VISA',
          cardLastFour: '4242',
          upiId: 'name@okaxis',
        }),
      ).expect(400);

      // UPI: trims whitespace, validates format, rejects missing/invalid UPI or card fields.
      const upiRes = await issue(
        simpleReceipt({
          paymentMethod: 'UPI',
          upiId: '  name@okaxis  ',
          showPaymentDetails: false,
        }),
      ).expect(201);
      expect(upiRes.body.upiId).toBe('name@okaxis');
      expect(upiRes.body.showPaymentDetails).toBe(false);
      expect(upiRes.body.cardType).toBeNull();
      expect(upiRes.body.cardLastFour).toBeNull();

      await issue(simpleReceipt({ paymentMethod: 'UPI' })).expect(400);
      await issue(simpleReceipt({ paymentMethod: 'UPI', upiId: '   ' })).expect(400);
      await issue(simpleReceipt({ paymentMethod: 'UPI', upiId: 'invalid-upi' })).expect(400);
      await issue(
        simpleReceipt({
          paymentMethod: 'UPI',
          upiId: 'name@okaxis',
          cardType: 'VISA',
          cardLastFour: '4242',
        }),
      ).expect(400);

      // Cash rejects card/UPI fields.
      await issue(
        simpleReceipt({ paymentMethod: 'CASH', cardLastFour: '4242' }),
      ).expect(400);
      await issue(
        simpleReceipt({ paymentMethod: 'CASH', upiId: 'name@okaxis' }),
      ).expect(400);

      // Draft and saved PDFs still succeed when showPaymentDetails is false.
      const pdfHidden = await pdf(upiRes.body.id, 'thermal');
      expect((pdfHidden.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('applies GST only in GST mode, inclusive and exclusive', async () => {
      await putSettings(GST).expect(200);
      const inclusive = await issue(simpleReceipt()).expect(201);
      expect(inclusive.body).toMatchObject({
        gstApplied: true,
        total: '1500',
        taxableAmount: '1271.18',
        cgstAmount: '114.41',
        sgstAmount: '114.41',
        issuer: { gstin: GST.gstin, gstLegalName: GST.gstLegalName },
      });
      expect(inclusive.body.items[0]).toMatchObject({
        gstRate: '18',
        sacCode: '999723',
      });

      await putSettings({ ...GST, pricesIncludeGst: false }).expect(200);
      const exclusive = await issue(simpleReceipt()).expect(201);
      expect(exclusive.body).toMatchObject({
        taxableAmount: '1500',
        cgstAmount: '135',
        total: '1770',
      });

      // The tax snapshot survives GST being switched off again.
      await putSettings().expect(200);
      const kept = await agent
        .get(`/api/v1/receipts/${exclusive.body.id}`)
        .expect(200);
      expect(kept.body).toMatchObject({ gstApplied: true, total: '1770' });
      const plain = await issue(simpleReceipt()).expect(201);
      expect(plain.body).toMatchObject({
        gstApplied: false,
        total: '1500',
        cgstAmount: '0',
      });
    });

    it('quotes everything the preview shows without issuing anything', async () => {
      const before = await prisma.receipt.count();
      const counters = await prisma.receiptCounter.findMany();
      const q = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [{ catalogueItemId: monthly.id, quantity: 3 }],
          discount: '500',
          amountReceived: '5000',
        })
        .expect(200);
      expect(q.body).toMatchObject({
        subtotal: '4500',
        total: '4000',
        amountReceived: '5000',
        changeDue: '1000',
        gstApplied: false,
        pricesIncludeGst: true,
        issuer: {
          businessName: 'Test Gym',
          address: SETTINGS.address,
          phone: SETTINGS.phone,
          receiptFooter: 'Thank you',
          gstin: null,
        },
      });
      expect(q.body.lines).toEqual([
        expect.objectContaining({
          name: 'Monthly membership',
          unitPrice: '1500',
          quantity: 3,
          amount: '4500',
          discount: '500',
          gstRate: '0', // GST mode is off
          lineTotal: '4000',
        }),
      ]);
      // Nothing saved and no receipt number used up.
      expect(await prisma.receipt.count()).toBe(before);
      expect(await prisma.receiptCounter.findMany()).toEqual(counters);
    });

    it('renders an 80 mm PDF for an unsaved draft without saving or consuming a receipt number', async () => {
      const before = await prisma.receipt.count();
      const counters = await prisma.receiptCounter.findMany();
      const temp = await addItem({ name: 'TEST - Draft Check', price: '500' });
      try {
        const res = await agent
          .post('/api/v1/receipts/preview-pdf?format=thermal')
          .set(CSRF)
          .send({
            memberName: 'Draft Member',
            items: [{ catalogueItemId: temp.id, quantity: 2 }],
            paymentMethod: 'CASH',
            amountReceived: '1000',
          })
          .buffer(true)
          .parse(binary)
          .expect(200);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['content-disposition']).toContain('BAR-N-BOX-Draft-Receipt.pdf');
        expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
        // No database row and no counter increment.
        expect(await prisma.receipt.count()).toBe(before);
        expect(await prisma.receiptCounter.findMany()).toEqual(counters);
        // Missing CSRF or insufficient cash is still refused.
        await agent
          .post('/api/v1/receipts/preview-pdf')
          .send({ items: [{ catalogueItemId: temp.id, quantity: 1 }], paymentMethod: 'CASH' })
          .expect(403);
        await agent
          .post('/api/v1/receipts/preview-pdf')
          .set(CSRF)
          .send({
            items: [{ catalogueItemId: temp.id, quantity: 1 }],
            paymentMethod: 'CASH',
            amountReceived: '100',
          })
          .expect(400);
      } finally {
        await agent
          .patch(`/api/v1/catalogue/${temp.id}`)
          .set(CSRF)
          .send({ active: false })
          .expect(200);
      }
      // Next saved receipt still gets the very next gapless number.
      const prevLast = counters.reduce((max, c) => Math.max(max, c.lastNumber), 0);
      const saved = await issue(simpleReceipt()).expect(201);
      const seq = Number(saved.body.receiptNumber.split('/').at(-1));
      expect(seq).toBe(prevLast + 1);
    });
  });

  describe('numbering', () => {
    it('numbers receipts consecutively per prefix and financial year', async () => {
      await putSettings({ receiptPrefix: 'SEQ' }).expect(200);
      const a = (await issue(simpleReceipt()).expect(201)).body.receiptNumber;
      const b = (await issue(simpleReceipt()).expect(201)).body.receiptNumber;
      expect(a).toMatch(/^SEQ\/\d\d-\d\d\/00001$/);
      expect(b).toBe(a.replace(/00001$/, '00002'));
    });

    it('gives 20 concurrent receipts 20 unique, gapless numbers', async () => {
      await putSettings({ receiptPrefix: 'CONC' }).expect(200);
      const results = await Promise.all(
        Array.from({ length: 20 }, () => issue(simpleReceipt())),
      );
      expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
      const numbers = results
        .map((r) => Number(r.body.receiptNumber.split('/')[2]))
        .sort((x, y) => x - y);
      expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    });
  });

  describe('idempotency', () => {
    it('returns the same receipt for a retried request', async () => {
      const k = key();
      const first = await issue(simpleReceipt(), k).expect(201);
      const retry = await issue(simpleReceipt(), k).expect(201);
      expect(retry.body.id).toBe(first.body.id);
      expect(retry.body.receiptNumber).toBe(first.body.receiptNumber);
    });

    it('rejects a reused key with a different payload', async () => {
      const k = key();
      await issue(simpleReceipt(), k).expect(201);
      await issue(simpleReceipt({ memberName: 'Someone Else' }), k).expect(422);
    });

    it('creates exactly one receipt when the same request arrives concurrently', async () => {
      await putSettings({ receiptPrefix: 'IDEM' }).expect(200);
      const k = key();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => issue(simpleReceipt(), k)),
      );
      expect(results.map((r) => r.status)).toEqual(Array(5).fill(201));
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      const next = await issue(simpleReceipt()).expect(201);
      expect(next.body.receiptNumber).toMatch(/\/00002$/); // the counter moved once
    });
  });

  describe('void and reissue', () => {
    it('voids an issued receipt once', async () => {
      const r = (await issue(simpleReceipt()).expect(201)).body;
      await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'x' })
        .expect(400);
      const voided = await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'Wrong member' })
        .expect(200);
      expect(voided.body).toMatchObject({
        status: 'VOID',
        voidReason: 'Wrong member',
        total: r.total,
      });
      await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'Again please' })
        .expect(409);
      await agent
        .post(`/api/v1/receipts/00000000-0000-4000-8000-000000000000/void`)
        .set(CSRF)
        .send({ reason: 'Missing' })
        .expect(404);
    });

    it('reissues atomically: the original is voided and linked to its replacement', async () => {
      const original = (await issue(simpleReceipt()).expect(201)).body;
      const res = await reissue(original.id, {
        ...simpleReceipt({ memberName: 'Asha M. Menon' }),
        reason: 'Name misspelt',
      }).expect(201);
      expect(res.body).toMatchObject({
        status: 'ISSUED',
        memberName: 'Asha M. Menon',
        reissuedFrom: {
          id: original.id,
          receiptNumber: original.receiptNumber,
        },
      });
      expect(res.body.receiptNumber).not.toBe(original.receiptNumber);

      const old = await agent
        .get(`/api/v1/receipts/${original.id}`)
        .expect(200);
      expect(old.body).toMatchObject({
        status: 'VOID',
        voidReason: 'Reissued: Name misspelt',
        reissuedAs: { id: res.body.id },
      });
    });

    it('allows only one replacement even under concurrent reissues', async () => {
      const original = (await issue(simpleReceipt()).expect(201)).body;
      const attempt = () =>
        reissue(original.id, { ...simpleReceipt(), reason: 'Concurrent fix' });
      const results = await Promise.all([attempt(), attempt(), attempt()]);
      expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([
        201, 409, 409,
      ]);
      // A voided receipt that already has a replacement cannot be reissued again.
      await attempt().expect(409);
    });

    it('refuses to delete or edit issued receipts at the database level', async () => {
      const r = (await issue(simpleReceipt()).expect(201)).body;
      await expect(
        prisma.receipt.update({ where: { id: r.id }, data: { total: '1' } }),
      ).rejects.toThrow();
      await expect(
        prisma.receipt.delete({ where: { id: r.id } }),
      ).rejects.toThrow();
      await expect(
        prisma.receiptItem.updateMany({
          where: { receiptId: r.id },
          data: { quantity: 9 },
        }),
      ).rejects.toThrow();
      // A void reason can only exist on a void receipt.
      await expect(
        prisma.receipt.update({
          where: { id: r.id },
          data: { voidReason: 'sneaky note' },
        }),
      ).rejects.toThrow();
      const stillThere = await agent
        .get(`/api/v1/receipts/${r.id}`)
        .expect(200);
      expect(stillThere.body.total).toBe(r.total);
      expect(stillThere.body.voidReason).toBeNull();
    });

    it('queues every receipt for Google Sheets with the receipt, and again when it is voided', async () => {
      const r = (await issue(simpleReceipt()).expect(201)).body;
      expect(r.sheetSync).toMatchObject({ status: 'PENDING' });
      const queued = await prisma.sheetSync.findUniqueOrThrow({
        where: { receiptId: r.id },
      });
      expect(queued.revision).toBe(1);
      await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'Wrong member' })
        .expect(200);
      const requeued = await prisma.sheetSync.findUniqueOrThrow({
        where: { receiptId: r.id },
      });
      expect(requeued).toMatchObject({ status: 'PENDING', revision: 2 });
      const status = await agent.get('/api/v1/sheets/status').expect(200);
      expect(status.body).toMatchObject({ configured: false, problem: null });
      expect(status.body.pending).toBeGreaterThan(0);
      // Sheets is not set up here: the receipt reads "not configured", not pending.
      const detail = await agent.get(`/api/v1/receipts/${r.id}`).expect(200);
      expect(detail.body.sheetStatus).toBe('NOT_CONFIGURED');
      const list = await agent
        .get('/api/v1/receipts')
        .query({ q: r.receiptNumber })
        .expect(200);
      expect(
        list.body.data.find((x: { id: string }) => x.id === r.id),
      ).toMatchObject({ sheetStatus: 'NOT_CONFIGURED' });
    });
  });

  describe('logo', () => {
    const putLogo = (body: Buffer | string, type = 'image/png') =>
      agent
        .put('/api/v1/settings/logo')
        .set(CSRF)
        .set('Content-Type', type)
        .send(body);
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

    it('accepts only a readable PNG or JPEG of at most 200 KB', async () => {
      await agent
        .put('/api/v1/settings/logo')
        .set(CSRF)
        .send({ logo: 'x' })
        .expect(415);
      await putLogo('hello', 'text/plain').expect(415);
      await putLogo(Buffer.from('not really a png')).expect(415); // bytes are checked
      await putLogo(png(3000, 1)).expect(415); // too many pixels to decode safely
      // A JPEG whose frame header claims 60000 x 60000 pixels.
      const sof = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0xea, 0x60, 0xea, 0x60,
        0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff,
        0xd9,
      ]);
      await putLogo(sof, 'image/jpeg').expect(415);
      await putLogo(png().subarray(0, 30)).expect(400); // truncated
      await putLogo(Buffer.alloc(210 * 1024, 1)).expect(413);
      const settings = await agent.get('/api/v1/settings').expect(200);
      expect(settings.body.logoSha256).toBeNull();
    });

    it('serves the logo and keeps each receipt on the logo it was issued with', async () => {
      const red = png(2, 1, [200, 30, 30]);
      const blue = png(2, 1, [30, 30, 200]);
      const set = await putLogo(red).expect(200);
      expect(set.body.logoSha256).toBe(sha(red));

      const served = await agent
        .get(`/api/v1/logos/${sha(red)}`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(served.headers['content-type']).toBe('image/png');
      expect(served.headers['cache-control']).toContain('immutable');
      expect(served.headers['cross-origin-resource-policy']).toBe(
        'cross-origin',
      );
      expect(Buffer.compare(served.body as Buffer, red)).toBe(0);

      const withRed = (await issue(simpleReceipt()).expect(201)).body;
      expect(withRed.issuer.logoSha256).toBe(sha(red));
      for (const format of ['a4', 'thermal']) {
        const doc = (await pdf(withRed.id, format)).body as Buffer;
        expect(doc.toString('latin1')).toContain('/Subtype /Image');
      }

      await putLogo(blue).expect(200);
      await agent.delete('/api/v1/settings/logo').set(CSRF).expect(200);
      const plain = (await issue(simpleReceipt()).expect(201)).body;
      expect(plain.issuer.logoSha256).toBeNull();
      const doc = (await pdf(plain.id, 'a4')).body as Buffer;
      expect(doc.toString('latin1')).not.toContain('/Subtype /Image');

      // The old receipt and its logo are untouched, and logos cannot be deleted.
      const again = await agent.get(`/api/v1/receipts/${withRed.id}`);
      expect(again.body.issuer.logoSha256).toBe(sha(red));
      await agent.get(`/api/v1/logos/${sha(red)}`).expect(200);
      await expect(
        prisma.logo.delete({ where: { sha256: sha(red) } }),
      ).rejects.toThrow();
    });

    it('answers 404 for unknown or malformed logo keys', async () => {
      await agent.get(`/api/v1/logos/${'0'.repeat(64)}`).expect(404);
      await agent.get('/api/v1/logos/not-a-hash').expect(404);
    });
  });

  describe('history and documents', () => {
    it('lists, searches, filters and paginates receipt history', async () => {
      const phone = '9000012345';
      const mine = (
        await issue(
          simpleReceipt({ memberPhone: phone, memberName: 'Ravi Kumar' }),
        ).expect(201)
      ).body;

      const byPhone = await agent
        .get('/api/v1/receipts')
        .query({ q: phone })
        .expect(200);
      expect(byPhone.body.data.map((r: { id: string }) => r.id)).toEqual([
        mine.id,
      ]);
      const byName = await agent
        .get('/api/v1/receipts')
        .query({ q: 'ravi' })
        .expect(200);
      expect(byName.body.total).toBe(1);

      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
      }).format(new Date());
      const todays = await agent
        .get('/api/v1/receipts')
        .query({ from: today, to: today, pageSize: 5 })
        .expect(200);
      expect(todays.body.data).toHaveLength(5);
      expect(todays.body.total).toBeGreaterThan(5);
      expect(
        new Date(todays.body.data[0].issuedAt) >=
          new Date(todays.body.data[4].issuedAt),
      ).toBe(true);

      const voided = await agent
        .get('/api/v1/receipts')
        .query({ status: 'VOID' })
        .expect(200);
      expect(
        voided.body.data.every((r: { status: string }) => r.status === 'VOID'),
      ).toBe(true);
      const old = await agent
        .get('/api/v1/receipts')
        .query({ to: '2020-01-01' })
        .expect(200);
      expect(old.body.total).toBe(0);
      await agent.get('/api/v1/receipts').query({ pageSize: 500 }).expect(400);
    });

    it('renders a one-page 80 mm PDF and an A4 PDF with embedded receipt fonts', async () => {
      // Many lines, so the thermal roll must grow to fit them all on one page.
      const items = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          addItem({ name: `PDF line ${i + 1}`, price: '10' }),
        ),
      );
      const r = (
        await issue(
          simpleReceipt({
            items: items.map((i: { id: string }) => ({
              catalogueItemId: i.id,
              quantity: 1,
            })),
            notes: 'Paid at the front desk',
          }),
        ).expect(201)
      ).body;
      const sizes: Record<string, number[]> = {};
      for (const format of ['a4', 'thermal']) {
        const res = await pdf(r.id, format);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['content-disposition']).toContain(
          r.receiptNumber.replaceAll('/', '-'),
        );
        const text = (res.body as Buffer).toString('latin1');
        expect(text.startsWith('%PDF-')).toBe(true);
        expect(text).toContain('/FontFile2');
        const pages = text.match(/\/Type \/Page\b(?!s)/g)!.length;
        if (format === 'thermal') expect(pages).toBe(1);
        else expect(pages).toBeGreaterThanOrEqual(1);
        sizes[format] = text
          .match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/)!
          .slice(1)
          .map(Number);
      }
      expect(sizes.a4).toEqual([595.28, 841.89]);
      const [width, height] = sizes.thermal;
      expect(width).toBeCloseTo(226.77, 1); // 80 mm
      expect(height).toBeGreaterThan(500); // grew with the 12 lines
      expect(height).toBeLessThan(1000); // but no blank tail
      await agent
        .get(`/api/v1/receipts/${r.id}/pdf`)
        .query({ format: 'a5' })
        .expect(400);
    });
  });

  describe('database failures', () => {
    it('rolls back a receipt that fails mid-transaction, leaving no gap in numbering', async () => {
      await putSettings({ receiptPrefix: 'FAIL' }).expect(200);
      await prisma.$executeRawUnsafe(`
        CREATE FUNCTION gym_billing.test_explode() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.name = 'Explode' THEN RAISE EXCEPTION 'simulated storage failure for %', NEW.name; END IF; RETURN NEW; END $$`);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER test_explode BEFORE INSERT ON gym_billing.receipt_items
        FOR EACH ROW EXECUTE FUNCTION gym_billing.test_explode()`);
      const logged = vi.spyOn(Logger.prototype, 'error');
      try {
        const bomb = await addItem({
          name: 'Explode',
          price: '1',
        });
        const before = await prisma.receipt.count();
        const failed = await issue(
          simpleReceipt({ items: [{ catalogueItemId: bomb.id, quantity: 1 }] }),
        ).expect(500);
        expect(JSON.stringify(failed.body)).not.toMatch(
          /simulated|gym_billing|receipt_items/,
        );
        // The log says where it failed, but not the database message: it quotes the data.
        const log = logged.mock.calls.flat().map(String).join('\n');
        expect(log).toMatch(/POST \/api\/v1\/receipts failed: \w+/);
        expect(log).not.toMatch(/simulated|Explode|Asha/);
        expect(await prisma.receipt.count()).toBe(before);
        const next = await issue(simpleReceipt()).expect(201);
        expect(next.body.receiptNumber).toMatch(/\/00001$/);
      } finally {
        logged.mockRestore();
        await prisma.$executeRawUnsafe(
          'DROP TRIGGER test_explode ON gym_billing.receipt_items',
        );
        await prisma.$executeRawUnsafe(
          'DROP FUNCTION gym_billing.test_explode()',
        );
      }
    });

    it('reports an unreachable database as 503, saying so without internals', async () => {
      const realUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL =
        'postgresql://postgres:postgres@127.0.0.1:1/unreachable';
      const broken = await createApp();
      process.env.DATABASE_URL = realUrl;
      try {
        const server = broken.getHttpServer();
        const health = await request(server).get('/api/v1/health').expect(503);
        expect(health.body).toEqual({
          status: 'error',
          database: 'down',
          message: DB_UNREACHABLE,
        });
        for (const path of ['/api/v1/catalogue', '/api/v1/sheets/status']) {
          const failed = await request(server).get(path).expect(503);
          expect(failed.body).toEqual({ statusCode: 503, message: DB_UNREACHABLE });
        }
      } finally {
        await broken.close();
      }
      await request(app.getHttpServer())
        .get('/api/v1/health')
        .expect(200, { status: 'ok', database: 'up', schema: 'ready' });
    });

    it('says a database without this app\'s tables is not set up (503), naming the table in the log only', async () => {
      // A second, empty database on the same local server: like one the migrations never ran on.
      const realUrl = process.env.DATABASE_URL!;
      const admin = new pg.Client({ connectionString: realUrl });
      await admin.connect();
      await admin
        .query('CREATE DATABASE gym_billing_unmigrated')
        .catch((e: { code?: string }) => {
          if (e.code !== '42P04') throw e; // left by an earlier run
        })
        .finally(() => admin.end());
      process.env.DATABASE_URL = realUrl.replace(/\/[^/]+$/, '/gym_billing_unmigrated');
      const logged = vi.spyOn(Logger.prototype, 'error');
      const bare = await createApp();
      process.env.DATABASE_URL = realUrl;
      try {
        const server = bare.getHttpServer();
        expect(MIGRATIONS).toContain('20261215000000_sheets_sync_and_bnb_details');
        const health = await request(server).get('/api/v1/health').expect(503);
        expect(health.body).toEqual({
          status: 'error',
          database: 'up',
          schema: 'not set up',
          pending: MIGRATIONS,
          message: DB_NOT_SET_UP,
        });
        // Readable by the web app even without CORS, to tell a stopped server from a refused page.
        expect(health.headers['cross-origin-resource-policy']).toBe('cross-origin');
        for (const path of ['/api/v1/settings', '/api/v1/catalogue', '/api/v1/sheets/status']) {
          const failed = await request(server).get(path).expect(503);
          expect(failed.body).toEqual({ statusCode: 503, message: DB_NOT_SET_UP });
        }
        expect(logged.mock.calls.map((c) => String(c[0]))).toContain(
          'GET /api/v1/sheets/status failed: database not set up: table gym_billing.sheet_sync is missing (P2021). Apply the migrations.',
        );
        // Said once at start too, not only as failing requests.
        await vi.waitFor(() =>
          expect(logged).toHaveBeenCalledWith(
            expect.stringContaining(`migrations not applied: ${MIGRATIONS.join(', ')}`),
          ),
        );
      } finally {
        logged.mockRestore();
        await bare.close();
      }
    });
  });
});
