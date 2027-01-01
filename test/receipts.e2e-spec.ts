import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type TestAgent from 'supertest/lib/agent.js';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { vi } from 'vitest';
import { AuditService } from '../src/audit/audit.module.js';
import {
  DB_NOT_SET_UP,
  DB_UNREACHABLE,
  MIGRATIONS,
  PrismaService,
} from '../src/database/prisma.service.js';
import { adminClient, binary, createApp, CSRF, key, png, staffClient } from './helpers.js';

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
  let defaultMember: { id: string; memberCode: string };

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
    memberId: defaultMember.id,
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
    defaultMember = (
      await agent
        .post('/api/v1/members')
        .set(CSRF)
        .send({
          memberCode: 'REC-TEST-001',
          name: 'Asha Menon',
          mobile: '+91 9812345678',
        })
        .expect(201)
    ).body;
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
        // Plain catalogue items without a linked MembershipPlan never trust client membership dates.
        membershipStart: null,
        membershipEnd: null,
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
      const noMember = await issue(
        simpleReceipt({ memberId: undefined }),
      ).expect(400);
      expect(String(noMember.body.message)).toContain(
        'Please select a member before creating a receipt.',
      );
      const noItems = await issue(simpleReceipt({ items: [] })).expect(400);
      expect(String(noItems.body.message)).toContain(
        'Please add at least one plan or product to the receipt.',
      );
      const zeroAfterDiscount = await issue(
        simpleReceipt({ discount: '1500' }),
      ).expect(400);
      expect(String(zeroAfterDiscount.body.message)).toContain(
        'Please add at least one plan or product to the receipt.',
      );
      const freeItem = await addItem({ name: 'Free Promo Item', price: '0' });
      try {
        const zeroItem = await issue(
          simpleReceipt({ items: [{ catalogueItemId: freeItem.id, quantity: 1 }] }),
        ).expect(400);
        expect(String(zeroItem.body.message)).toContain(
          'Please add at least one plan or product to the receipt.',
        );
      } finally {
        await agent
          .patch(`/api/v1/catalogue/${freeItem.id}`)
          .set(CSRF)
          .send({ active: false })
          .expect(200);
      }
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

    it('computes cash change and refuses a 100% zero-total discount', async () => {
      const change = await issue(
        simpleReceipt({ amountReceived: '2000' }),
      ).expect(201);
      expect(change.body.changeDue).toBe('500');
      expect(change.body.showPaymentDetails).toBe(true);
      const free = await issue(simpleReceipt({ discount: '1500' })).expect(400);
      expect(String(free.body.message)).toContain(
        'Please add at least one plan or product to the receipt.',
      );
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

    it('rejects unsaved preview-pdf and requires an existing saved receipt for PDF export (no duplicate numbers)', async () => {
      const before = await prisma.receipt.count();
      const counters = await prisma.receiptCounter.findMany();
      // Unsaved draft PDF export must be rejected on the backend (save-first enforcement).
      await agent
        .post('/api/v1/receipts/preview-pdf?format=thermal')
        .set(CSRF)
        .send({
          memberName: 'Draft Member',
          items: [{ catalogueItemId: monthly.id, quantity: 1 }],
          paymentMethod: 'CASH',
        })
        .expect(404);
      expect(await prisma.receipt.count()).toBe(before);
      expect(await prisma.receiptCounter.findMany()).toEqual(counters);

      // Save once, then export repeatedly without creating extra receipts or advancing numbering.
      const saved = await issue(simpleReceipt()).expect(201);
      const countAfterSave = await prisma.receipt.count();
      const countersAfterSave = await prisma.receiptCounter.findMany();
      for (let i = 0; i < 2; i++) {
        const res = await agent
          .get(`/api/v1/receipts/${saved.body.id}/pdf?format=thermal`)
          .buffer(true)
          .parse(binary)
          .expect(200);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      }
      expect(await prisma.receipt.count()).toBe(countAfterSave);
      expect(await prisma.receiptCounter.findMany()).toEqual(countersAfterSave);
      expect(saved.body.createdByName).toBe('Test Admin');
      expect(saved.body.createdByAdminId).toEqual(expect.any(String));
    });

    it('requires a registered member for product-only receipts', async () => {
      const refused = await issue({
        items: [{ catalogueItemId: towel.id, quantity: 2 }],
        paymentMethod: 'CASH',
      }).expect(400);
      expect(String(refused.body.message)).toBe(
        'Please select a member before creating a receipt.',
      );
      const saved = await issue({
        memberId: defaultMember.id,
        items: [{ catalogueItemId: towel.id, quantity: 2 }],
        paymentMethod: 'CASH',
      }).expect(201);
      expect(saved.body.memberId).toBe(defaultMember.id);
      expect(saved.body.memberName).toBe('Asha Menon');
      expect(saved.body.total).toBe('199');
    });

    it('supports manual custom items alone and combined with catalogue items, with full validation and PDF export', async () => {
      // Invalid custom items are rejected.
      await issue({
        memberId: defaultMember.id,
        items: [{ customName: '   ', unitPrice: '500', quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        memberId: defaultMember.id,
        items: [{ customName: 'Locker Fee', quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        memberId: defaultMember.id,
        items: [{ customName: 'Locker Fee', unitPrice: '0', quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        memberId: defaultMember.id,
        items: [{ customName: 'Huge Digits', unitPrice: '999999999999', quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        memberId: defaultMember.id,
        items: [
          {
            catalogueItemId: towel.id,
            customName: 'Override Attempt',
            quantity: 1,
          },
        ],
        paymentMethod: 'CASH',
      }).expect(400);

      // Multiple custom items only (works even if catalogue has zero products/plans).
      const customOnly = (
        await issue({
          memberId: defaultMember.id,
          items: [
            { customName: 'Locker Fee', unitPrice: '500', quantity: 1 },
            { customName: 'Diet Consultation', unitPrice: '750.50', quantity: 2 },
          ],
          discount: '100',
          paymentMethod: 'CASH',
        }).expect(201)
      ).body;
      expect(customOnly.subtotal).toBe('2001');
      expect(customOnly.discount).toBe('100');
      expect(customOnly.total).toBe('1901');
      expect(customOnly.items[0].catalogueItemId).toBeNull();
      expect(customOnly.items[0].name).toBe('Locker Fee');
      expect(customOnly.items[1].catalogueItemId).toBeNull();
      expect(customOnly.items[1].amount).toBe('1501');

      // PDF export works for custom-only receipts.
      const customPdf = await pdf(customOnly.id, 'thermal');
      expect((customPdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

      // Combined: membership plan + product + custom item on one receipt.
      const combined = (
        await issue({
          memberId: defaultMember.id,
          items: [
            { catalogueItemId: monthly.id, quantity: 1 },
            { catalogueItemId: towel.id, quantity: 1 },
            { customName: 'Registration Fee', unitPrice: '300', quantity: 1 },
          ],
          paymentMethod: 'CASH',
        }).expect(201)
      ).body;
      expect(combined.subtotal).toBe('1899.5');
      expect(combined.total).toBe('1899.5');
      expect(combined.items).toHaveLength(3);

      // Edit & Reissue preserves custom items cleanly.
      const reissued = (
        await reissue(customOnly.id, {
          memberId: defaultMember.id,
          items: [
            { customName: 'Locker Fee', unitPrice: '600', quantity: 1 },
          ],
          paymentMethod: 'CASH',
          reason: 'Updated custom fee',
        }).expect(201)
      ).body;
      expect(reissued.total).toBe('600');
      expect(reissued.items[0].catalogueItemId).toBeNull();
      expect(reissued.reissuedFrom.id).toBe(customOnly.id);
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

    it('does not expose removed Google Sheets routes when issuing or voiding a receipt', async () => {
      const r = (await issue(simpleReceipt()).expect(201)).body;
      expect(r.sheetSync).toBeUndefined();
      expect(r.sheetStatus).toBeUndefined();
      await agent
        .post(`/api/v1/receipts/${r.id}/void`)
        .set(CSRF)
        .send({ reason: 'Wrong member' })
        .expect(200);
      await agent.get('/api/v1/sheets/status').expect(404);
      await agent.post('/api/v1/sheets/retry').set(CSRF).expect(404);
    });
  });

  describe('hard delete', () => {
    it('rejects blank deletion reasons and deletes receipts atomically with minimal audit logging', async () => {
      const r = (
        await issue(simpleReceipt({ memberName: 'Confidential Delete Member' })).expect(201)
      ).body;
      // Add a legacy sheet_sync row to confirm dependent records are cleaned up too.
      await prisma.sheetSync.create({ data: { receiptId: r.id } });

      // Empty and whitespace-only reasons are refused.
      await agent
        .delete(`/api/v1/receipts/${r.id}`)
        .set(CSRF)
        .send({ reason: '' })
        .expect(400);
      await agent
        .delete(`/api/v1/receipts/${r.id}`)
        .set(CSRF)
        .send({ reason: '    ' })
        .expect(400);

      const beforeDash = (
        await agent.get('/api/v1/admin/dashboard').expect(200)
      ).body as { totalReceipts: number };

      // Concurrent duplicate deletions: exactly one succeeds (200), the other returns 404.
      const results = await Promise.all([
        agent
          .delete(`/api/v1/receipts/${r.id}`)
          .set(CSRF)
          .send({ reason: '  Duplicate entry  ' }),
        agent
          .delete(`/api/v1/receipts/${r.id}`)
          .set(CSRF)
          .send({ reason: '  Duplicate entry  ' }),
      ]);
      expect(results.map((x) => x.status).sort((a, b) => a - b)).toEqual([
        200, 404,
      ]);

      // Receipt, line items, and legacy sheet_sync rows are permanently gone.
      expect(await prisma.receipt.findUnique({ where: { id: r.id } })).toBeNull();
      expect(
        await prisma.receiptItem.count({ where: { receiptId: r.id } }),
      ).toBe(0);
      expect(
        await prisma.sheetSync.findUnique({ where: { receiptId: r.id } }),
      ).toBeNull();
      await agent.get(`/api/v1/receipts/${r.id}`).expect(404);
      const search = await agent
        .get('/api/v1/admin/receipts')
        .query({ q: r.receiptNumber })
        .expect(200);
      expect(search.body.total).toBe(0);

      // Dashboard count updates immediately.
      const afterDash = (
        await agent.get('/api/v1/admin/dashboard').expect(200)
      ).body as { totalReceipts: number };
      expect(afterDash.totalReceipts).toBe(beforeDash.totalReceipts - 1);

      // Exactly one minimal RECEIPT_DELETED audit event without line items or member contents.
      const logs = await prisma.auditLog.findMany({
        where: { action: 'RECEIPT_DELETED', targetId: r.id },
      });
      expect(logs).toHaveLength(1);
      expect(logs[0].actorRole).toBe('ADMIN');
      expect(logs[0].metadata).toMatchObject({
        receiptNumber: r.receiptNumber,
        amount: r.total,
        reason: 'Duplicate entry',
      });
      const meta = logs[0].metadata as Record<string, unknown>;
      expect(typeof meta.deletedAtIst).toBe('string');
      expect(String(meta.deletedAtIst)).toMatch(/IST$/);
      const serialized = JSON.stringify({
        summary: logs[0].summary,
        metadata: logs[0].metadata,
      });
      expect(serialized).not.toContain('Confidential Delete Member');
      expect(serialized).not.toContain(r.items[0].name);

      // Deleted receipt number is never reused.
      const seqOf = (num: string) => Number(num.split('/').pop());
      const next = (await issue(simpleReceipt()).expect(201)).body;
      expect(seqOf(next.receiptNumber)).toBeGreaterThan(seqOf(r.receiptNumber));
    });

    it('rolls back cleanly on failure and preserves members, membership history, and replacement receipts', async () => {
      const member = (
        await agent
          .post('/api/v1/members')
          .set(CSRF)
          .send({
            memberCode: 'HDEL-0001',
            name: 'Keep Safe Member',
            mobile: '+91 9876543999',
          })
          .expect(201)
      ).body as { id: string };

      const plansRes = await agent.get('/api/v1/plans').expect(200);
      const monthlyPlan = (
        plansRes.body as Array<{
          id: string;
          planCode: string;
          catalogueItemId: string;
        }>
      ).find((p) => p.planCode === 'MONTHLY')!;

      const original = (
        await issue(
          simpleReceipt({
            memberId: member.id,
            memberName: 'Keep Safe Member',
            items: [{ catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 }],
            membershipStart: '2026-12-01',
          }),
        ).expect(201)
      ).body;

      // Force audit failure inside the transaction -> entire deletion must roll back.
      const auditSvc = app.get(AuditService);
      const spy = vi
        .spyOn(auditSvc, 'record')
        .mockRejectedValueOnce(new Error('Simulated audit failure'));
      try {
        await agent
          .delete(`/api/v1/receipts/${original.id}`)
          .set(CSRF)
          .send({ reason: 'Rollback test' })
          .expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(
        await prisma.receipt.findUnique({ where: { id: original.id } }),
      ).not.toBeNull();
      expect(
        await prisma.receiptItem.count({ where: { receiptId: original.id } }),
      ).toBe(original.items.length);
      expect(
        await prisma.membershipHistory.count({
          where: { receiptId: original.id },
        }),
      ).toBe(1);

      // Reissue original -> delete original -> member, membership history, and replacement stay intact.
      const replacement = (
        await reissue(original.id, {
          ...simpleReceipt({
            memberId: member.id,
            memberName: 'Keep Safe Member',
            items: [{ catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 }],
            membershipStart: '2026-12-01',
          }),
          reason: 'Corrected entry',
        }).expect(201)
      ).body;

      await agent
        .delete(`/api/v1/receipts/${original.id}`)
        .set(CSRF)
        .send({ reason: 'Remove superseded receipt' })
        .expect(200);

      expect(
        await prisma.receipt.findUnique({ where: { id: original.id } }),
      ).toBeNull();
      expect(
        await prisma.member.findUnique({ where: { id: member.id } }),
      ).not.toBeNull();
      const historyRows = await prisma.membershipHistory.findMany({
        where: { memberId: member.id },
      });
      expect(historyRows.length).toBe(2);
      expect(historyRows.some((h) => h.receiptId === null)).toBe(true);
      const keptReplacement = await prisma.receipt.findUnique({
        where: { id: replacement.id },
        include: { items: true },
      });
      expect(keptReplacement).not.toBeNull();
      expect(keptReplacement?.reissuedFromId).toBeNull();
      expect(keptReplacement?.items.length).toBe(replacement.items.length);
    });

    it('clears stale member snapshots on product-only or cross-member reissue and serializes reissue vs hard delete', async () => {
      const plansRes = await agent.get('/api/v1/plans').expect(200);
      const monthlyPlan = (
        plansRes.body as Array<{
          id: string;
          planCode: string;
          catalogueItemId: string;
        }>
      ).find((p) => p.planCode === 'MONTHLY')!;
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
      }).format(new Date());

      const memberA = (
        await agent
          .post('/api/v1/members')
          .set(CSRF)
          .send({
            memberCode: 'REIS-A-01',
            name: 'Reissue Member A',
            mobile: '+91 9844400001',
          })
          .expect(201)
      ).body as { id: string; memberCode: string; name: string };
      const memberB = (
        await agent
          .post('/api/v1/members')
          .set(CSRF)
          .send({
            memberCode: 'REIS-B-01',
            name: 'Reissue Member B',
            mobile: '+91 9844400002',
          })
          .expect(201)
      ).body as { id: string; memberCode: string; name: string };

      // 1. Member A buys a linked Monthly plan; then reissue as product-only.
      const planReceipt = (
        await issue({
          memberId: memberA.id,
          memberCode: memberA.memberCode,
          memberName: memberA.name,
          items: [{ catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 }],
          paymentMethod: 'CASH',
        }).expect(201)
      ).body as { id: string; receiptNumber: string };

      const beforeReissueA = await prisma.member.findUniqueOrThrow({
        where: { id: memberA.id },
      });
      expect(beforeReissueA.membershipPlanId).toBe(monthlyPlan.id);
      expect(beforeReissueA.membershipExpiryDate).not.toBeNull();

      const productReissue = (
        await reissue(planReceipt.id, {
          memberId: memberA.id,
          memberCode: memberA.memberCode,
          memberName: memberA.name,
          items: [{ catalogueItemId: towel.id, quantity: 1 }],
          paymentMethod: 'CASH',
          reason: 'Bought towel only',
        }).expect(201)
      ).body as { id: string; total: string };

      const afterProductReissueA = await prisma.member.findUniqueOrThrow({
        where: { id: memberA.id },
      });
      expect(afterProductReissueA.membershipPlanId).toBeNull();
      expect(afterProductReissueA.membershipStartDate).toBeNull();
      expect(afterProductReissueA.membershipExpiryDate).toBeNull();
      const origHist = await prisma.membershipHistory.findMany({
        where: { receiptId: planReceipt.id },
      });
      expect(origHist).toHaveLength(1);
      expect(origHist[0].status).toBe('CANCELLED');

      // Replacement receipt PDF carries fresh product-only data (and replaces original number).
      const replacementPdf = await pdf(productReissue.id, 'thermal');
      expect((replacementPdf.body as Buffer).subarray(0, 5).toString()).toBe(
        '%PDF-',
      );

      // 2. Subsequent Monthly purchase starts TODAY (no phantom extra month from cancelled period).
      const freshPlanReceipt = (
        await issue({
          memberId: memberA.id,
          memberCode: memberA.memberCode,
          memberName: memberA.name,
          items: [{ catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 }],
          paymentMethod: 'CASH',
        }).expect(201)
      ).body as { id: string; membershipStart: string };
      expect(freshPlanReceipt.membershipStart.slice(0, 10)).toBe(today);

      // 3. Reissue from Member A to Member B cancels Member A's period and activates Member B.
      const moved = (
        await reissue(freshPlanReceipt.id, {
          memberId: memberB.id,
          memberCode: memberB.memberCode,
          memberName: memberB.name,
          items: [{ catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 }],
          paymentMethod: 'CASH',
          reason: 'Wrong member selected',
        }).expect(201)
      ).body as { id: string; memberId: string };
      expect(moved.memberId).toBe(memberB.id);

      const postMoveA = await prisma.member.findUniqueOrThrow({
        where: { id: memberA.id },
      });
      const postMoveB = await prisma.member.findUniqueOrThrow({
        where: { id: memberB.id },
      });
      expect(postMoveA.membershipPlanId).toBeNull();
      expect(postMoveA.membershipExpiryDate).toBeNull();
      expect(postMoveB.membershipPlanId).toBe(monthlyPlan.id);
      expect(postMoveB.membershipStartDate?.toISOString().slice(0, 10)).toBe(
        today,
      );

      // 4. Concurrent reissue vs hardDelete must never fail with 500 or 400 (P2003).
      const raceOrig = (
        await issue({
          memberId: memberB.id,
          memberCode: memberB.memberCode,
          memberName: memberB.name,
          items: [{ catalogueItemId: towel.id, quantity: 1 }],
          paymentMethod: 'CASH',
        }).expect(201)
      ).body as { id: string };
      const reissueHash = await quoteHashFor({
        items: [{ catalogueItemId: towel.id, quantity: 1 }],
      });
      const [reisRes, delRes] = await Promise.all([
        agent
          .post(`/api/v1/receipts/${raceOrig.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            memberId: memberB.id,
            memberCode: memberB.memberCode,
            memberName: memberB.name,
            items: [{ catalogueItemId: towel.id, quantity: 1 }],
            paymentMethod: 'CASH',
            quoteHash: reissueHash,
            reason: 'Race reissue',
          }),
        agent
          .delete(`/api/v1/receipts/${raceOrig.id}`)
          .set(CSRF)
          .send({ reason: 'Race delete' }),
      ]);
      expect(delRes.status).toBe(200);
      expect([201, 404]).toContain(reisRes.status);
      if (reisRes.status === 201) {
        const survived = await prisma.receipt.findUnique({
          where: { id: reisRes.body.id as string },
        });
        expect(survived).not.toBeNull();
        expect(survived?.reissuedFromId).toBeNull();
      }
      expect(
        await prisma.receipt.findUnique({ where: { id: raceOrig.id } }),
      ).toBeNull();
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
      await putLogo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), 'image/jpeg').expect(400); // truncated JPEG
      await putLogo(png().subarray(0, 30)).expect(400); // truncated PNG
      await putLogo(Buffer.alloc(210 * 1024, 1)).expect(413);
      const settings = await agent.get('/api/v1/settings').expect(200);
      expect(settings.body.logoSha256).toBeNull();
    });

    it('serves the sanitized logo (EXIF stripped, orientation preserved) and keeps each receipt on its original logo', async () => {
      const red = png(2, 1, [200, 30, 30]);
      const blue = png(2, 1, [30, 30, 200]);
      const set = await putLogo(red).expect(200);
      const redSha = set.body.logoSha256 as string;
      expect(redSha).toMatch(/^[0-9a-f]{64}$/);

      const served = await agent
        .get(`/api/v1/logos/${redSha}`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(served.headers['content-type']).toBe('image/png');
      expect(served.headers['cache-control']).toContain('immutable');
      expect(served.headers['cross-origin-resource-policy']).toBe(
        'cross-origin',
      );
      expect(sha(served.body as Buffer)).toBe(redSha);
      const redRaw = await sharp(served.body as Buffer)
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(redRaw.info.width).toBe(2);
      expect(redRaw.info.height).toBe(1);
      expect([...redRaw.data.subarray(0, 3)]).toEqual([200, 30, 30]);

      const withRed = (await issue(simpleReceipt()).expect(201)).body;
      expect(withRed.issuer.logoSha256).toBe(redSha);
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
      expect(again.body.issuer.logoSha256).toBe(redSha);
      await agent.get(`/api/v1/logos/${redSha}`).expect(200);
      await expect(
        prisma.logo.delete({ where: { sha256: redSha } }),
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
      expect(width).toBeCloseTo(283.46, 1); // 100 mm default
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
          reason: 'database_unavailable',
          category: 'Database unavailable',
          message: DB_UNREACHABLE,
        });
        for (const path of ['/api/v1/catalogue', '/api/v1/plans']) {
          await request(server).get(path).expect(401);
        }
        const failed = await request(server)
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ email: 'admin@test.local', password: 'TestPassword123!' })
          .expect(503);
        expect(failed.body).toEqual({ statusCode: 503, message: DB_UNREACHABLE });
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
          reason: 'schema_not_ready',
          category: 'Schema not ready',
          pending: MIGRATIONS,
          message: DB_NOT_SET_UP,
        });
        // Readable by the web app even without CORS, to tell a stopped server from a refused page.
        expect(health.headers['cross-origin-resource-policy']).toBe('cross-origin');
        for (const path of ['/api/v1/settings', '/api/v1/catalogue', '/api/v1/plans']) {
          await request(server).get(path).expect(401);
        }
        const failed = await request(server)
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ email: 'admin@test.local', password: 'TestPassword123!' })
          .expect(503);
        expect(failed.body).toEqual({ statusCode: 503, message: DB_NOT_SET_UP });
        const reqId = failed.headers['x-request-id'];
        expect(reqId).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
        expect(logged.mock.calls.map((c) => String(c[0]))).toContain(
          `[${reqId}] POST /api/v1/auth/login failed: database not set up: table gym_billing.admins is missing (P2021). Apply the migrations.`,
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

  describe('PDF rendering rate limit', () => {
    it('allows 20 PDF downloads per minute per client and rejects the 21st with 429', async () => {
      const saved = (await issue(simpleReceipt()).expect(201)).body as {
        id: string;
      };
      const pdfApp = await createApp();
      try {
        const pdfAgent = await adminClient(pdfApp);
        for (let i = 0; i < 20; i++) {
          const res = await pdfAgent
            .get(`/api/v1/receipts/${saved.id}/pdf?format=thermal`)
            .buffer(true)
            .parse(binary)
            .expect(200);
          expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
        }
      await pdfAgent
          .get(`/api/v1/receipts/${saved.id}/pdf?format=thermal`)
          .expect(429);
      } finally {
        await pdfApp.close();
      }
    });
  });

  describe('independent Personal Training & walk-in PT-only receipts', () => {
    const ptItem = (
      ptStaffId: string | undefined,
      ptSections: number,
      ptDurationMonths: number,
      extra: Record<string, unknown> = {},
    ) => ({
      itemType: 'PERSONAL_TRAINING',
      quantity: 1,
      ...(ptStaffId !== undefined ? { ptStaffId } : {}),
      ptSections,
      ptDurationMonths,
      ...extra,
    });

    it('supports per-staff PT pricing, walk-in PT-only receipts, validation, immutable snapshots, reissue, hard delete, and RBAC', async () => {
      const staff = await staffClient(app, 'ptstaff', 'PtStaffPass123!', 'PT Cashier');
      const otherStaff = await staffClient(
        app,
        'ptotherstaff',
        'PtOtherPass123!',
        'PT Other Staff',
      );
      const beforeMembers = await prisma.member.count();
      const beforeHistory = await prisma.membershipHistory.count();

      // 1. Create PT-enabled STAFF accounts (Rahul ₹800, Arun ₹500) + a non-PT STAFF account.
      const rahul = (
        await agent
          .post('/api/v1/admin/staff')
          .set(CSRF)
          .send({
            fullName: 'Rahul',
            email: 'rahul.pt.receipts@test.local',
            password: 'RahulPtPassword123!',
            confirmPassword: 'RahulPtPassword123!',
            active: true,
            ptEnabled: true,
            ptRatePerSession: '800',
          })
          .expect(201)
      ).body as { id: string; fullName: string; ptRatePerSession: string };
      const arun = (
        await agent
          .post('/api/v1/admin/staff')
          .set(CSRF)
          .send({
            fullName: 'Arun',
            email: 'arun.pt.receipts@test.local',
            password: 'ArunPtPassword123!',
            confirmPassword: 'ArunPtPassword123!',
            active: true,
            ptEnabled: true,
            ptRatePerSession: '500',
          })
          .expect(201)
      ).body as { id: string; fullName: string; ptRatePerSession: string };
      const nonPtStaff = (
        await agent
          .post('/api/v1/admin/staff')
          .set(CSRF)
          .send({
            fullName: 'No PT Desk',
            email: 'nopt.receipts@test.local',
            password: 'NoPtPassword123!',
            confirmPassword: 'NoPtPassword123!',
            active: true,
          })
          .expect(201)
      ).body as { id: string };
      const adminRow = await prisma.adminUser.findFirstOrThrow({
        where: { role: 'ADMIN' },
        select: { id: true },
      });

      // Global gym_settings.ptEnabled remains false — staff-based PT works independently of it!
      const globalCfg = await agent.get('/api/v1/settings/personal-training').expect(200);
      expect(globalCfg.body.ptEnabled).toBe(false);

      // Dropdown endpoint returns only active PT-enabled STAFF sorted by name.
      const ptDropdown = await staff.get('/api/v1/billing/pt-staff').expect(200);
      expect(ptDropdown.body.map((s: { fullName: string }) => s.fullName)).toEqual([
        'Arun',
        'Rahul',
      ]);

      // 2. Reject missing/ineligible ptStaffId, invalid sessions/duration, qty != 1, dupes, and spoofed fields.
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(undefined, 5, 3)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(nonPtStaff.id, 5, 3)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(adminRow.id, 5, 3)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(rahul.id, 0, 1)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(rahul.id, 101, 1)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(rahul.id, 5, 0)] }).expect(400);
      await agent.post('/api/v1/receipts/quote').set(CSRF).send({ items: [ptItem(rahul.id, 5, 13)] }).expect(400);
      await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 5, 3, { unitPrice: '10' })] })
        .expect(400);
      await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 5, 3, { ptRatePerSection: '10' })] })
        .expect(400);
      await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 5, 3, { ptStaffName: 'Fake' })] })
        .expect(400);
      await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 5, 3, { quantity: 2 })] })
        .expect(400);
      await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 5, 3), ptItem(arun.id, 2, 1)] })
        .expect(400);

      // 3. Same sessions with different durations (1, 3, 5, 12 months) produce identical totals.
      const quotesByMonth = await Promise.all(
        [1, 3, 5, 12].map((months) =>
          agent
            .post('/api/v1/receipts/quote')
            .set(CSRF)
            .send({ items: [ptItem(rahul.id, 10, months)] })
            .expect(200),
        ),
      );
      expect(quotesByMonth.map((r) => Number(r.body.total))).toEqual([
        8000, 8000, 8000, 8000,
      ]);
      expect(new Set(quotesByMonth.map((r) => r.body.quoteHash)).size).toBe(4);
      expect(quotesByMonth[1].body.lines[0]).toMatchObject({
        ptStaffId: rahul.id,
        ptStaffName: 'Rahul',
        ptRatePerSection: '800',
        ptSections: 10,
        ptDurationMonths: 3,
      });

      // Boundary sessions: 1 session and 100 sessions (Arun ₹500).
      const q1 = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(arun.id, 1, 1)] })
        .expect(200);
      expect(Number(q1.body.total)).toBe(500);
      const q100 = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(arun.id, 100, 12)] })
        .expect(200);
      expect(Number(q100.body.total)).toBe(50000);

      // 4. PT-only receipt without member (walk-in) succeeds for Staff & Admin.
      const staffPtRes = await staff
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items: [ptItem(rahul.id, 10, 3)],
          paymentMethod: 'CASH',
          quoteHash: quotesByMonth[1].body.quoteHash,
        })
        .expect(201);
      expect(staffPtRes.body).toMatchObject({
        memberId: null,
        memberName: 'Walk-in Customer',
        memberCode: null,
        membershipPlanId: null,
        membershipStart: null,
        membershipEnd: null,
        membershipType: 'Personal Training',
        total: '8000',
      });
      expect(staffPtRes.body.items[0]).toMatchObject({
        catalogueItemId: null,
        name: 'Personal Training',
        ptStaffId: rahul.id,
        ptStaffName: 'Rahul',
        ptSections: 10,
        ptDurationMonths: 3,
        ptRatePerSection: '800',
        unitPrice: '8000',
        amount: '8000',
      });
      expect(await prisma.member.count()).toBe(beforeMembers);
      expect(await prisma.membershipHistory.count()).toBe(beforeHistory);

      // PDF export works for walk-in PT-only receipt with PT Staff snapshot.
      const ptPdf = await pdf(staffPtRes.body.id, 'thermal');
      expect((ptPdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

      // 5. Membership-only, product-only, and PT+product WITHOUT member remain rejected (400).
      await issue({
        items: [{ catalogueItemId: monthly.id, quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        items: [{ catalogueItemId: towel.id, quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);
      await issue({
        items: [ptItem(rahul.id, 5, 3), { catalogueItemId: towel.id, quantity: 1 }],
        paymentMethod: 'CASH',
      }).expect(400);

      // 6. Staff ownership & admin dashboard/history compatibility on PT-only walk-in receipt.
      await otherStaff.get(`/api/v1/receipts/${staffPtRes.body.id}`).expect(403);
      await otherStaff
        .delete(`/api/v1/receipts/${staffPtRes.body.id}`)
        .set(CSRF)
        .send({ reason: 'Not allowed' })
        .expect(403);
      await staff
        .delete(`/api/v1/receipts/${staffPtRes.body.id}`)
        .set(CSRF)
        .send({ reason: 'Staff cannot delete' })
        .expect(403);

      // 7. Quote race safety: rate change between Quote and Save returns 409 with fresh quote.
      const staleQuote = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 4, 2)] })
        .expect(200);
      await agent
        .patch(`/api/v1/admin/staff/${rahul.id}`)
        .set(CSRF)
        .send({ fullName: 'Rahul Sharma', ptRatePerSession: '1000' })
        .expect(200);
      const conflictRes = await agent
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items: [ptItem(rahul.id, 4, 2)],
          paymentMethod: 'CASH',
          quoteHash: staleQuote.body.quoteHash,
        })
        .expect(409);
      expect(Number(conflictRes.body.quote.total)).toBe(4000);
      expect(conflictRes.body.quote.lines[0].ptStaffName).toBe('Rahul Sharma');

      // New receipt uses updated name and rate; old receipt retains original snapshot ('Rahul', ₹800, ₹8,000).
      const newRateReceipt = await issue({
        items: [ptItem(rahul.id, 4, 2)],
        paymentMethod: 'CASH',
      }).expect(201);
      expect(newRateReceipt.body.items[0]).toMatchObject({
        ptStaffId: rahul.id,
        ptStaffName: 'Rahul Sharma',
        ptRatePerSection: '1000',
        amount: '4000',
      });
      const oldPtAgain = await agent.get(`/api/v1/receipts/${staffPtRes.body.id}`).expect(200);
      expect(oldPtAgain.body.items[0]).toMatchObject({
        ptStaffId: rahul.id,
        ptStaffName: 'Rahul',
        ptRatePerSection: '800',
        amount: '8000',
      });

      // 8. Disabling Rahul from PT keeps his account active and historical receipts intact,
      //    blocks new receipts / stale reissue with Rahul, and requires selecting Arun on reissue.
      await agent
        .patch(`/api/v1/admin/staff/${rahul.id}`)
        .set(CSRF)
        .send({ ptEnabled: false })
        .expect(200);
      expect((await staff.get(`/api/v1/receipts/${staffPtRes.body.id}`).expect(200)).body.items[0].ptStaffName).toBe('Rahul');
      await staff
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(rahul.id, 6, 2)] })
        .expect(400);

      // Reissue by another staff blocked (403); reissue by owner with Arun succeeds (₹500 × 6 = ₹3,000).
      const qArunReissue = await staff
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [ptItem(arun.id, 6, 2)] })
        .expect(200);
      await otherStaff
        .post(`/api/v1/receipts/${staffPtRes.body.id}/reissue`)
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items: [ptItem(arun.id, 6, 2)],
          paymentMethod: 'CASH',
          quoteHash: qArunReissue.body.quoteHash,
          reason: 'Cross staff attempt',
        })
        .expect(403);
      const reissuedPt = await staff
        .post(`/api/v1/receipts/${staffPtRes.body.id}/reissue`)
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items: [ptItem(arun.id, 6, 2)],
          paymentMethod: 'CASH',
          quoteHash: qArunReissue.body.quoteHash,
          reason: 'Switched to Arun',
        })
        .expect(201);
      expect(reissuedPt.body.memberId).toBeNull();
      expect(reissuedPt.body.memberName).toBe('Walk-in Customer');
      expect(reissuedPt.body.items[0]).toMatchObject({
        ptStaffId: arun.id,
        ptStaffName: 'Arun',
        ptRatePerSection: '500',
        amount: '3000',
      });
      // Original voided receipt keeps original Rahul snapshot.
      const voidedOrig = await agent.get(`/api/v1/receipts/${staffPtRes.body.id}`).expect(200);
      expect(voidedOrig.body.status).toBe('VOID');
      expect(voidedOrig.body.items[0]).toMatchObject({
        ptStaffName: 'Rahul',
        ptRatePerSection: '800',
        amount: '8000',
      });

      // 9. Membership + PT combined receipt keeps PT duration informational only.
      const memberForCombo = (
        await agent
          .post('/api/v1/members')
          .set(CSRF)
          .send({
            memberCode: 'PTCOMBO-01',
            name: 'PT Combo Member',
            mobile: '+91 9855500001',
          })
          .expect(201)
      ).body as { id: string; memberCode: string; name: string };
      const monthlyPlan = (
        (await agent.get('/api/v1/plans').expect(200)).body as Array<{
          id: string;
          planCode: string;
          catalogueItemId: string;
        }>
      ).find((p) => p.planCode === 'MONTHLY')!;
      const combo = await issue({
        memberId: memberForCombo.id,
        memberCode: memberForCombo.memberCode,
        memberName: memberForCombo.name,
        items: [
          { catalogueItemId: monthlyPlan.catalogueItemId, quantity: 1 },
          ptItem(arun.id, 4, 12),
        ],
        paymentMethod: 'CASH',
      }).expect(201);
      expect(Number(combo.body.total)).toBe(4000 + 4 * 500);
      const comboDays = Math.round(
        (new Date(combo.body.membershipEnd).getTime() -
          new Date(combo.body.membershipStart).getTime()) /
          86_400_000,
      );
      expect(comboDays).toBeGreaterThanOrEqual(28);
      expect(comboDays).toBeLessThanOrEqual(31);

      // Reissuing membership+PT receipt as walk-in PT-only cancels original period & clears snapshot.
      const convertedToWalkIn = await reissue(combo.body.id, {
        items: [ptItem(arun.id, 4, 12)],
        paymentMethod: 'CASH',
        reason: 'Switched to walk-in PT only',
      }).expect(201);
      expect(convertedToWalkIn.body.memberId).toBeNull();
      expect(convertedToWalkIn.body.memberName).toBe('Walk-in Customer');
      const clearedMember = await prisma.member.findUniqueOrThrow({
        where: { id: memberForCombo.id },
      });
      expect(clearedMember.membershipPlanId).toBeNull();
      expect(clearedMember.membershipExpiryDate).toBeNull();

      // 10. Deleting Rahul directly in DB is blocked by ON DELETE RESTRICT while receipts reference him.
      await expect(
        prisma.adminUser.delete({ where: { id: rahul.id } }),
      ).rejects.toThrow();

      // 11. Admin hard-deletes a PT-only walk-in receipt safely; staff account remains intact.
      const dashBeforeDel = (await agent.get('/api/v1/admin/dashboard').expect(200)).body
        .totalReceipts as number;
      await agent
        .delete(`/api/v1/receipts/${newRateReceipt.body.id}`)
        .set(CSRF)
        .send({ reason: 'Walk-in PT duplicate' })
        .expect(200);
      const dashAfterDel = (await agent.get('/api/v1/admin/dashboard').expect(200)).body
        .totalReceipts as number;
      expect(dashAfterDel).toBe(dashBeforeDel - 1);
      expect(await prisma.adminUser.findUnique({ where: { id: rahul.id } })).not.toBeNull();
      const delAudit = await prisma.auditLog.findMany({
        where: { action: 'RECEIPT_DELETED', targetId: newRateReceipt.body.id },
      });
      expect(delAudit).toHaveLength(1);

      // Disable Arun cleanly so sibling suites remain unaffected.
      await agent
        .patch(`/api/v1/admin/staff/${arun.id}`)
        .set(CSRF)
        .send({ ptEnabled: false })
        .expect(200);
    });

    it('enforces self-only PT scoping and ownership on quote, create, and reissue for PT Staff without affecting Admin or normal Staff', async () => {
      // Fresh Nest app instance keeps its in-memory login throttle bucket separate from prior suites.
      const isolated = await createApp();
      let createdPtIds: string[] = [];
      let isoAdmin: Awaited<ReturnType<typeof adminClient>> | undefined;
      try {
        isoAdmin = await adminClient(isolated);
        const ptA = await staffClient(isolated, 'ptlocka', 'PtLockAPass123!', 'Trainer Alpha');
        const ptB = await staffClient(isolated, 'ptlockb', 'PtLockBPass123!', 'Trainer Beta');
        const normalStaff = await staffClient(
          isolated,
          'ptlockdesk',
          'PtLockDeskPass123!',
          'Front Desk Lock',
        );
        createdPtIds = [ptA.user.id, ptB.user.id, normalStaff.user.id];

        await isoAdmin
          .patch(`/api/v1/admin/staff/${ptA.user.id}`)
          .set(CSRF)
          .send({ ptEnabled: true, ptRatePerSession: '700' })
          .expect(200);
        await isoAdmin
          .patch(`/api/v1/admin/staff/${ptB.user.id}`)
          .set(CSRF)
          .send({ ptEnabled: true, ptRatePerSession: '900' })
          .expect(200);

        const member = (
          await isoAdmin
            .post('/api/v1/members')
            .set(CSRF)
            .send({
              memberCode: 'PTLOCK-M1',
              name: 'PT Lock Member',
              mobile: '+91 9855500999',
            })
            .expect(201)
        ).body as { id: string; memberCode: string; name: string };
        const towel = (
          (await isoAdmin.get('/api/v1/catalogue?productsOnly=true').expect(200)).body as Array<{
            id: string;
            name: string;
          }>
        )[0];

        // 1. PT Staff A sees only A; PT Staff B sees only B.
        const listA = await ptA.get('/api/v1/billing/pt-staff').expect(200);
        expect(listA.body.map((s: { id: string }) => s.id)).toEqual([ptA.user.id]);
        expect(Number(listA.body[0].ptRatePerSession)).toBe(700);
        const listB = await ptB.get('/api/v1/billing/pt-staff').expect(200);
        expect(listB.body.map((s: { id: string }) => s.id)).toEqual([ptB.user.id]);

        // 5 & 6. Normal Staff and Admin still see both PT Staff A and B.
        const normalList = await normalStaff.get('/api/v1/billing/pt-staff').expect(200);
        const normalIds = normalList.body.map((s: { id: string }) => s.id);
        expect(normalIds).toContain(ptA.user.id);
        expect(normalIds).toContain(ptB.user.id);
        const adminList = await isoAdmin.get('/api/v1/billing/pt-staff').expect(200);
        const adminIds = adminList.body.map((s: { id: string }) => s.id);
        expect(adminIds).toContain(ptA.user.id);
        expect(adminIds).toContain(ptB.user.id);

        // 2. PT Staff A cannot quote or create with PT Staff B's ID, and missing ptStaffId stays 400.
        await ptA
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(undefined, 3, 1)] })
          .expect(400);
        await ptA
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptB.user.id, 3, 1)] })
          .expect(403);

        const adminQuoteForB = await isoAdmin
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptB.user.id, 3, 1)] })
          .expect(200);
        const countBeforeSpoof = await prisma.receipt.count();
        await ptA
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 3, 1)],
            paymentMethod: 'CASH',
            quoteHash: adminQuoteForB.body.quoteHash,
          })
          .expect(403);
        expect(await prisma.receipt.count()).toBe(countBeforeSpoof);

        // 3. PT Staff A can create a member-linked PT receipt for themselves.
        const qA = await ptA
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptA.user.id, 4, 2)] })
          .expect(200);
        expect(qA.body.lines[0]).toMatchObject({
          ptStaffId: ptA.user.id,
          ptStaffName: 'Trainer Alpha',
          ptRatePerSection: '700',
        });
        const memberPtRes = await ptA
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            memberId: member.id,
            memberCode: member.memberCode,
            memberName: member.name,
            items: [ptItem(ptA.user.id, 4, 2)],
            paymentMethod: 'CASH',
            quoteHash: qA.body.quoteHash,
          })
          .expect(201);
        expect(memberPtRes.body.memberId).toBe(member.id);
        expect(memberPtRes.body.items[0]).toMatchObject({
          ptStaffId: ptA.user.id,
          ptStaffName: 'Trainer Alpha',
          ptRatePerSection: '700',
          amount: '2800',
        });
        const memberPtPdf = await ptA
          .get(`/api/v1/receipts/${memberPtRes.body.id}/pdf?format=thermal`)
          .buffer(true)
          .parse(binary)
          .expect(200);
        expect((memberPtPdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

        // 4. PT Staff A can create a PT-only walk-in receipt without selecting a member.
        const walkInKey = key();
        const walkInPayload = {
          items: [ptItem(ptA.user.id, 2, 1)],
          paymentMethod: 'CASH',
          quoteHash: (
            await ptA
              .post('/api/v1/receipts/quote')
              .set(CSRF)
              .send({ items: [ptItem(ptA.user.id, 2, 1)] })
              .expect(200)
          ).body.quoteHash,
        };
        const walkInRes = await ptA
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', walkInKey)
          .send(walkInPayload)
          .expect(201);
        expect(walkInRes.body).toMatchObject({
          memberId: null,
          memberName: 'Walk-in Customer',
          total: '1400',
        });
        expect(walkInRes.body.items[0]).toMatchObject({
          ptStaffId: ptA.user.id,
          ptStaffName: 'Trainer Alpha',
        });

        // 8. Idempotency & creator-ownership rules remain intact.
        const replay = await ptA
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', walkInKey)
          .send(walkInPayload)
          .expect(201);
        expect(replay.body.id).toBe(walkInRes.body.id);
        await ptA
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', walkInKey)
          .send({ ...walkInPayload, items: [ptItem(ptA.user.id, 5, 1)] })
          .expect(422);
        await ptB.get(`/api/v1/receipts/${walkInRes.body.id}`).expect(403);
        await ptB
          .post(`/api/v1/receipts/${walkInRes.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 2, 1)],
            paymentMethod: 'CASH',
            quoteHash: (
              await ptB
                .post('/api/v1/receipts/quote')
                .set(CSRF)
                .send({ items: [ptItem(ptB.user.id, 2, 1)] })
                .expect(200)
            ).body.quoteHash,
            reason: 'Cross staff reissue blocked',
          })
          .expect(403);

        // 5 & 6. Normal Staff and Admin can issue receipts for both PT Staff A and B.
        const qNormalA = await normalStaff
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptA.user.id, 1, 1)] })
          .expect(200);
        await normalStaff
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptA.user.id, 1, 1)],
            paymentMethod: 'CASH',
            quoteHash: qNormalA.body.quoteHash,
          })
          .expect(201);
        const qNormalB = await normalStaff
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptB.user.id, 2, 1)] })
          .expect(200);
        const normalReceiptForB = await normalStaff
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 2, 1)],
            paymentMethod: 'CASH',
            quoteHash: qNormalB.body.quoteHash,
          })
          .expect(201);
        expect(normalReceiptForB.body.items[0].ptStaffId).toBe(ptB.user.id);

        const qAdminA = await isoAdmin
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptA.user.id, 1, 1)] })
          .expect(200);
        await isoAdmin
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptA.user.id, 1, 1)],
            paymentMethod: 'CASH',
            quoteHash: qAdminA.body.quoteHash,
          })
          .expect(201);
        await isoAdmin
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 3, 1)],
            paymentMethod: 'CASH',
            quoteHash: adminQuoteForB.body.quoteHash,
          })
          .expect(201);

        // 7a. PT Staff A reissuing its own receipt with PT Staff B's ID is rejected (403); original untouched.
        await ptA
          .post(`/api/v1/receipts/${walkInRes.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 3, 1)],
            paymentMethod: 'CASH',
            quoteHash: adminQuoteForB.body.quoteHash,
            reason: 'Attempt swap to Trainer B',
          })
          .expect(403);
        const stillIssuedA = await ptA.get(`/api/v1/receipts/${walkInRes.body.id}`).expect(200);
        expect(stillIssuedA.body.status).toBe('ISSUED');
        expect(stillIssuedA.body.items[0].ptStaffId).toBe(ptA.user.id);

        // 7b. PT Staff A reissuing its own receipt with its own ID succeeds.
        const qAReissue = await ptA
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptA.user.id, 3, 2)] })
          .expect(200);
        const reissuedOwn = await ptA
          .post(`/api/v1/receipts/${walkInRes.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptA.user.id, 3, 2)],
            paymentMethod: 'CASH',
            quoteHash: qAReissue.body.quoteHash,
            reason: 'Updated session count',
          })
          .expect(201);
        expect(reissuedOwn.body.items[0]).toMatchObject({
          ptStaffId: ptA.user.id,
          ptStaffName: 'Trainer Alpha',
          amount: '2100',
        });

        // 7c. Normal Staff promoted to PT mid-session immediately scopes to self and cannot reissue old Trainer B receipt.
        await isoAdmin
          .patch(`/api/v1/admin/staff/${normalStaff.user.id}`)
          .set(CSRF)
          .send({ ptEnabled: true, ptRatePerSession: '600' })
          .expect(200);
        const promotedList = await normalStaff.get('/api/v1/billing/pt-staff').expect(200);
        expect(promotedList.body.map((s: { id: string }) => s.id)).toEqual([normalStaff.user.id]);

        const qPromotedSelf = await normalStaff
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(normalStaff.user.id, 2, 1)] })
          .expect(200);
        // Switching original Trainer B to self on reissue -> 403.
        await normalStaff
          .post(`/api/v1/receipts/${normalReceiptForB.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(normalStaff.user.id, 2, 1)],
            paymentMethod: 'CASH',
            quoteHash: qPromotedSelf.body.quoteHash,
            reason: 'Try reassigning old receipt to self',
          })
          .expect(403);
        // Keeping Trainer B on reissue -> 403.
        await normalStaff
          .post(`/api/v1/receipts/${normalReceiptForB.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptB.user.id, 2, 1)],
            paymentMethod: 'CASH',
            quoteHash: qNormalB.body.quoteHash,
            reason: 'Try keeping Trainer B',
          })
          .expect(403);
        // Removing PT line completely from old Trainer B receipt -> 403.
        if (towel) {
          const qProduct = await normalStaff
            .post('/api/v1/receipts/quote')
            .set(CSRF)
            .send({ items: [{ catalogueItemId: towel.id, quantity: 1 }] })
            .expect(200);
          await normalStaff
            .post(`/api/v1/receipts/${normalReceiptForB.body.id}/reissue`)
            .set(CSRF)
            .set('Idempotency-Key', key())
            .send({
              memberId: member.id,
              memberCode: member.memberCode,
              memberName: member.name,
              items: [{ catalogueItemId: towel.id, quantity: 1 }],
              paymentMethod: 'CASH',
              quoteHash: qProduct.body.quoteHash,
              reason: 'Try dropping Trainer B PT line',
            })
            .expect(403);
        }
        const origBStillIntact = await normalStaff
          .get(`/api/v1/receipts/${normalReceiptForB.body.id}`)
          .expect(200);
        expect(origBStillIntact.body.status).toBe('ISSUED');
        expect(origBStillIntact.body.items[0].ptStaffId).toBe(ptB.user.id);

        // Disabling PT on PT Staff A mid-session restores normal Staff access immediately.
        await isoAdmin
          .patch(`/api/v1/admin/staff/${ptA.user.id}`)
          .set(CSRF)
          .send({ ptEnabled: false })
          .expect(200);
        const afterDisableA = await ptA.get('/api/v1/billing/pt-staff').expect(200);
        expect(afterDisableA.body.map((s: { id: string }) => s.id)).toContain(ptB.user.id);
        await ptA
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptB.user.id, 1, 1)] })
          .expect(200);
      } finally {
        if (isoAdmin) {
          for (const id of createdPtIds) {
            await isoAdmin
              .patch(`/api/v1/admin/staff/${id}`)
              .set(CSRF)
              .send({ ptEnabled: false })
              .catch(() => undefined);
          }
        }
        await isolated.close();
      }
    });

    it('validates PT Start Date, computes inclusive PT validity on the backend, persists dates, and preserves them across reissue', async () => {
      const isolated = await createApp();
      let ptTrainerId: string | undefined;
      let isoAdmin: Awaited<ReturnType<typeof adminClient>> | undefined;
      const addDays = (ymd: string, delta: number) => {
        const [y, m, d] = ymd.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
      };
      const expectedPtEnd = (startYmd: string, months: number) => {
        const [y, m, d] = startYmd.split('-').map(Number);
        const rawMonth = m - 1 + months;
        const ty = y + Math.floor(rawMonth / 12);
        const tm = ((rawMonth % 12) + 12) % 12;
        const maxDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
        const nextCycle = new Date(Date.UTC(ty, tm, Math.min(d, maxDay)))
          .toISOString()
          .slice(0, 10);
        return addDays(nextCycle, -1);
      };
      const todayYmd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      const tomorrowYmd = addDays(todayYmd, 1);

      try {
        isoAdmin = await adminClient(isolated);
        const trainer = await staffClient(
          isolated,
          'ptdates',
          'PtDatesPass123!',
          'Trainer Dates',
        );
        ptTrainerId = trainer.user.id;
        await isoAdmin
          .patch(`/api/v1/admin/staff/${ptTrainerId}`)
          .set(CSRF)
          .send({ ptEnabled: true, ptRatePerSession: '750' })
          .expect(200);

        // 1. Default start date when omitted is today (IST) with computed valid-until.
        const qDefault = await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 5, 1)] })
          .expect(200);
        expect(qDefault.body.lines[0]).toMatchObject({
          ptStartDate: todayYmd,
          ptEndDate: expectedPtEnd(todayYmd, 1),
        });

        // 2. Reject future dates, invalid calendar dates, client-supplied ptEndDate, and ptStartDate on non-PT items.
        await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 5, 1, { ptStartDate: tomorrowYmd })] })
          .expect(400);
        await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 5, 1, { ptStartDate: '2026-02-30' })] })
          .expect(400);
        await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({
            items: [
              ptItem(ptTrainerId, 5, 1, {
                ptStartDate: '2026-12-01',
                ptEndDate: '2027-05-01',
              }),
            ],
          })
          .expect(400);
        await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({
            items: [{ customName: 'Shaker', unitPrice: '200', quantity: 1, ptStartDate: '2026-12-01' }],
          })
          .expect(400);

        // 3. Past start date (multi-month, month-end, leap-year) calculates exact inclusive validity without affecting pricing.
        const qMonthEnd = await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 4, 1, { ptStartDate: '2026-01-31' })] })
          .expect(200);
        expect(qMonthEnd.body.lines[0]).toMatchObject({
          ptStartDate: '2026-01-31',
          ptEndDate: '2026-02-27',
        });
        expect(Number(qMonthEnd.body.total)).toBe(3000);

        const qLeapYear = await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 4, 1, { ptStartDate: '2024-02-01' })] })
          .expect(200);
        expect(qLeapYear.body.lines[0]).toMatchObject({
          ptStartDate: '2024-02-01',
          ptEndDate: '2024-02-29',
        });

        const pastStart = '2026-01-15';
        const qPast = await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 6, 3, { ptStartDate: pastStart })] })
          .expect(200);
        expect(qPast.body.lines[0]).toMatchObject({
          ptStartDate: '2026-01-15',
          ptEndDate: '2026-04-14',
        });
        expect(Number(qPast.body.total)).toBe(4500);

        // 4. Persist PT-only walk-in receipt with past start date; membership dates remain null; PDF renders cleanly.
        const walkInRes = await trainer
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptTrainerId, 6, 3, { ptStartDate: pastStart })],
            paymentMethod: 'CASH',
            quoteHash: qPast.body.quoteHash,
          })
          .expect(201);
        expect(walkInRes.body.memberId).toBeNull();
        expect(walkInRes.body.membershipStart).toBeNull();
        expect(walkInRes.body.membershipEnd).toBeNull();
        expect(walkInRes.body.items[0].ptStartDate.slice(0, 10)).toBe('2026-01-15');
        expect(walkInRes.body.items[0].ptEndDate.slice(0, 10)).toBe('2026-04-14');
        const pdfRes = await trainer
          .get(`/api/v1/receipts/${walkInRes.body.id}/pdf?format=thermal`)
          .buffer(true)
          .parse(binary)
          .expect(200);
        expect((pdfRes.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

        // 5. Reissue preserves original past PT dates when unchanged; updating duration recalculates end date server-side.
        const reissuedSame = await trainer
          .post(`/api/v1/receipts/${walkInRes.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptTrainerId, 6, 3, { ptStartDate: pastStart })],
            paymentMethod: 'CASH',
            quoteHash: qPast.body.quoteHash,
            reason: 'Preserved original PT dates',
          })
          .expect(201);
        expect(reissuedSame.body.items[0].ptStartDate.slice(0, 10)).toBe('2026-01-15');
        expect(reissuedSame.body.items[0].ptEndDate.slice(0, 10)).toBe('2026-04-14');

        const qUpdatedDur = await trainer
          .post('/api/v1/receipts/quote')
          .set(CSRF)
          .send({ items: [ptItem(ptTrainerId, 6, 6, { ptStartDate: pastStart })] })
          .expect(200);
        const reissuedNewDur = await trainer
          .post(`/api/v1/receipts/${reissuedSame.body.id}/reissue`)
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptTrainerId, 6, 6, { ptStartDate: pastStart })],
            paymentMethod: 'CASH',
            quoteHash: qUpdatedDur.body.quoteHash,
            reason: 'Extended PT duration to 6 months',
          })
          .expect(201);
        expect(reissuedNewDur.body.items[0].ptStartDate.slice(0, 10)).toBe('2026-01-15');
        expect(reissuedNewDur.body.items[0].ptEndDate.slice(0, 10)).toBe('2026-07-14');

        // Reject future PT start date on create as well (400).
        await trainer
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items: [ptItem(ptTrainerId, 6, 3, { ptStartDate: tomorrowYmd })],
            paymentMethod: 'CASH',
            quoteHash: qPast.body.quoteHash,
          })
          .expect(400);
      } finally {
        if (isoAdmin && ptTrainerId) {
          await isoAdmin
            .patch(`/api/v1/admin/staff/${ptTrainerId}`)
            .set(CSRF)
            .send({ ptEnabled: false })
            .catch(() => undefined);
        }
        await isolated.close();
      }
    });
  });
});
