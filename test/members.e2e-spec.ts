import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaService } from '../src/database/prisma.service.js';
import { resetMembershipSyncCache } from '../src/members/membership-schedule.js';
import { addDurationYmd, istDate } from '../src/receipts/numbering.js';
import {
  adminClient,
  binary,
  client,
  createApp,
  CSRF,
  key,
  staffClient,
} from './helpers.js';

describe('Membership plans, configurable Member IDs & Member management (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let originalSettings: Record<string, unknown> | null = null;
  let admin: Awaited<ReturnType<typeof adminClient>>;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    originalSettings = (await prisma.gymSettings.findUnique({
      where: { id: 1 },
    })) as unknown as Record<string, unknown> | null;
    admin = await adminClient(app);

    await admin
      .put('/api/v1/settings')
      .set(CSRF)
      .send({
        businessName: 'BAR N BOX',
        address: '506, Meyyanur Main Rd',
        phone: '+91 96457 84580',
        receiptPrefix: 'MEMT',
        gstEnabled: false,
        pricesIncludeGst: true,
        paperWidthMm: 100,
        memberIdPrefix: 'BNB',
        memberIdSeparator: '-',
        memberIdDigits: 4,
        memberIdStartNumber: 1,
        memberIdYearMode: 'NONE',
      })
      .expect(200);
  });

  afterAll(async () => {
    if (originalSettings) {
      await prisma.gymSettings.update({
        where: { id: 1 },
        data: {
          businessName: originalSettings.businessName as string,
          address: originalSettings.address as string,
          phone: (originalSettings.phone as string | null) ?? null,
          receiptPrefix: originalSettings.receiptPrefix as string,
          receiptFooter: (originalSettings.receiptFooter as string | null) ?? null,
          gstEnabled: originalSettings.gstEnabled as boolean,
          pricesIncludeGst: originalSettings.pricesIncludeGst as boolean,
          memberIdPrefix: originalSettings.memberIdPrefix as string,
          memberIdSeparator: originalSettings.memberIdSeparator as string,
          memberIdDigits: originalSettings.memberIdDigits as number,
          memberIdStartNumber: originalSettings.memberIdStartNumber as number,
        },
      });
    }
    await prisma.catalogueItem.updateMany({
      where: {
        name: {
          in: [
            'Water Bottle E2E',
            'Gym Cap E2E',
            'Gym T-shirt E2E',
            'Cap Duplicate Guard E2E',
            'Bottle Duplicate Guard E2E',
          ],
        },
      },
      data: { active: false },
    });
    await app.close();
  });

  it('keeps member routes admin-only while exposing seeded active plans cleanly', async () => {
    const anon = client(app);
    await anon.get('/api/v1/members').expect(401);
    await anon.get('/api/v1/members/search?q=a').expect(401);
    await anon.post('/api/v1/members').set(CSRF).send({ name: 'Anon' }).expect(401);
    await anon.get('/api/v1/plans?includeInactive=true').expect(401);
    await anon.get('/api/v1/settings/member-id/preview').expect(401);

    await anon.get('/api/v1/plans').expect(401);
    const publicPlans = await admin.get('/api/v1/plans').expect(200);
    const names = (publicPlans.body as Array<{ name: string; price: string; pricingType: string }>).map(
      (p) => ({ name: p.name, price: Number(p.price), pricingType: p.pricingType }),
    );
    expect(names).toEqual(
      expect.arrayContaining([
        { name: 'Monthly', price: 4000, pricingType: 'FIXED' },
        { name: 'Quarterly', price: 10000, pricingType: 'FIXED' },
        { name: 'Half Yearly', price: 14000, pricingType: 'FIXED' },
        { name: 'Annual', price: 20000, pricingType: 'FIXED' },
        { name: 'Personal Training', price: 0, pricingType: 'VARIABLE' },
      ]),
    );
  });

  it('supports Membership Plan CRUD, activation, archiving, and syncs catalogue item', async () => {
    const created = await admin
      .post('/api/v1/plans')
      .set(CSRF)
      .send({
        planCode: 'E2E_CUSTOM',
        name: 'E2E Transformation Pack',
        description: '90-day intensive coaching',
        durationValue: 90,
        durationUnit: 'DAYS',
        pricingType: 'FIXED',
        price: '12500',
        active: true,
        displayOrder: 50,
      })
      .expect(201);

    const planId = created.body.id as string;
    const catId = created.body.catalogueItemId as string;

    await admin
      .patch(`/api/v1/plans/${planId}`)
      .set(CSRF)
      .send({ price: '13000', name: 'E2E Transformation Pro' })
      .expect(200);

    const cat = await prisma.catalogueItem.findUniqueOrThrow({ where: { id: catId } });
    expect(cat.name).toBe('E2E Transformation Pro');
    expect(Number(cat.price)).toBe(13000);
    expect(cat.active).toBe(true);

    await admin.post(`/api/v1/plans/${planId}/archive`).set(CSRF).expect(200);
    const archivedCat = await prisma.catalogueItem.findUniqueOrThrow({ where: { id: catId } });
    expect(archivedCat.active).toBe(false);

    // Linked plan price cannot be zeroed via PATCH /catalogue/:id (bypasses PlansService check).
    await admin
      .patch(`/api/v1/catalogue/${catId}`)
      .set(CSRF)
      .send({ price: '0' })
      .expect(400);

    await admin.post(`/api/v1/plans/${planId}/restore`).set(CSRF).expect(200);
    const restoredCat = await prisma.catalogueItem.findUniqueOrThrow({ where: { id: catId } });
    expect(restoredCat.active).toBe(true);
  });

  it('generates configurable Member IDs, keeps existing IDs unchanged when format updates, and blocks reuse/duplicates', async () => {
    const monthly = (await admin.get('/api/v1/plans').expect(200)).body.find(
      (p: { planCode: string }) => p.planCode === 'MONTHLY',
    );

    const p1 = await admin.get('/api/v1/settings/member-id/preview').expect(200);
    const initialCode = p1.body.sample as string;
    expect(initialCode).toMatch(/^BNB-\d{4}$/);

    const m1 = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({
        name: 'Aarav Sharma',
        mobile: '+919876543210',
        email: 'aarav@example.com',
        membershipPlanId: monthly.id,
        membershipStartDate: '2026-12-01',
      })
      .expect(201);
    expect(m1.body.memberCode).toBe(initialCode);
    expect(m1.body.membershipExpiryDate.slice(0, 10)).toBe('2027-01-01');

    // Switching format applies ONLY to future members; m1 keeps its original code.
    await admin
      .put('/api/v1/settings/member-id')
      .set(CSRF)
      .send({
        memberIdPrefix: 'MEM',
        memberIdSeparator: '-',
        memberIdDigits: 5,
        memberIdStartNumber: 1,
        memberIdYearMode: 'CALENDAR_YEAR',
      })
      .expect(200);

    const previewYear = await admin.get('/api/v1/settings/member-id/preview').expect(200);
    expect(previewYear.body.sample).toMatch(/^MEM-\d{4}-00001$/);

    const m2 = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({ name: 'Diya Nair', mobile: '9123456789' })
      .expect(201);
    expect(m2.body.memberCode).toBe(previewYear.body.sample);

    // m1 was NOT rewritten.
    const m1Reload = await admin.get(`/api/v1/members/${m1.body.id}`).expect(200);
    expect(m1Reload.body.memberCode).toBe(initialCode);
    expect(m1Reload.body.history).toHaveLength(1);

    // Duplicate manual code rejected with 409.
    await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({ name: 'Dup Attempt', memberCode: initialCode })
      .expect(409);

    // Manual edit of m1 code reserves its old code permanently so nobody can reuse it.
    await admin
      .patch(`/api/v1/members/${m1.body.id}`)
      .set(CSRF)
      .send({ memberCode: 'VIP-0900' })
      .expect(200);

    await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({ name: 'Reuse Attempt', memberCode: initialCode })
      .expect(409);
  });

  it('allocates unique Member IDs under concurrent member registration', async () => {
    await admin
      .put('/api/v1/settings/member-id')
      .set(CSRF)
      .send({
        memberIdPrefix: 'CONC',
        memberIdSeparator: '/',
        memberIdDigits: 4,
        memberIdStartNumber: 1,
        memberIdYearMode: 'FINANCIAL_YEAR',
      })
      .expect(200);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        admin
          .post('/api/v1/members')
          .set(CSRF)
          .send({ name: `Concurrent Member ${idx + 1}` }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    const codes = results.map((r) => r.body.memberCode as string);
    expect(new Set(codes).size).toBe(10);
    expect(codes.every((c) => /^CONC\/\d{2}-\d{2}\/\d{4}$/.test(c))).toBe(true);
  });

  it('supports member search, filters, renewal, archiving, and restoration', async () => {
    const monthly = (await admin.get('/api/v1/plans').expect(200)).body.find(
      (p: { planCode: string }) => p.planCode === 'MONTHLY',
    );
    const quarterly = (await admin.get('/api/v1/plans').expect(200)).body.find(
      (p: { planCode: string }) => p.planCode === 'QUARTERLY',
    );

    const created = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({
        name: 'Vikram Menon',
        mobile: '9988776655',
        membershipPlanId: monthly.id,
        membershipStartDate: '2026-10-01',
      })
      .expect(201);
    const memberId = created.body.id as string;

    const search = await admin.get('/api/v1/members/search?q=Vikram').expect(200);
    expect(
      (search.body as Array<{ id: string }>).some((m) => m.id === memberId),
    ).toBe(true);

    // Membership started 2026-10-01 (1 month) expired 2026-11-01, so sync marks it EXPIRED automatically.
    const filtered = await admin
      .get(`/api/v1/members?membershipPlanId=${monthly.id}&status=EXPIRED&q=998877`)
      .expect(200);
    expect(
      (filtered.body.data as Array<{ id: string }>).some((m) => m.id === memberId),
    ).toBe(true);

    const renewed = await admin
      .post(`/api/v1/members/${memberId}/renew`)
      .set(CSRF)
      .send({
        membershipPlanId: quarterly.id,
        membershipStartDate: '2026-12-01',
        notes: 'Upgraded to quarterly',
      })
      .expect(200);
    expect(renewed.body.membershipPlanId).toBe(quarterly.id);
    expect(renewed.body.membershipExpiryDate.slice(0, 10)).toBe('2027-03-01');

    const archived = await admin
      .post(`/api/v1/members/${memberId}/archive`)
      .set(CSRF)
      .expect(200);
    expect(archived.body.status).toBe('ARCHIVED');

    // Archived hidden by default in search and list, unless includeArchived=true
    const afterArchiveList = await admin
      .get('/api/v1/members?q=Vikram')
      .expect(200);
    expect(
      (afterArchiveList.body.data as Array<{ id: string }>).some(
        (m) => m.id === memberId,
      ),
    ).toBe(false);

    const restored = await admin
      .post(`/api/v1/members/${memberId}/restore`)
      .set(CSRF)
      .expect(200);
    expect(restored.body.status).toBe('ACTIVE');
  });

  it('links receipts to existing members without duplicates, enforces section-based PT pricing, auto-calculates validity dates, and retains historical prices after plan edits', async () => {
    const plansRes = await admin.get('/api/v1/plans').expect(200);
    const monthly = plansRes.body.find(
      (p: { planCode: string }) => p.planCode === 'MONTHLY',
    );
    const pt = plansRes.body.find(
      (p: { planCode: string }) => p.planCode === 'PT',
    );
    expect(pt.pricingType).toBe('VARIABLE');

    const memberRes = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({ name: 'Riya Kapoor', mobile: '9876012345' })
      .expect(201);
    const memberId = memberRes.body.id as string;
    const beforeCount = await prisma.member.count();

    // Fixed plan price cannot be overridden on quote or create
    await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({
        items: [
          { catalogueItemId: monthly.catalogueItemId, quantity: 1, unitPrice: '1' },
        ],
      })
      .expect(400);

    // PT rate not yet configured -> 400
    await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({
        items: [
          {
            catalogueItemId: pt.catalogueItemId,
            quantity: 1,
            ptSections: 4,
            ptDurationMonths: 3,
          },
        ],
      })
      .expect(400);

    // Admin enables independent PT and sets price per session = ₹650
    await admin
      .put('/api/v1/settings/personal-training')
      .set(CSRF)
      .send({ ptEnabled: true, ptRatePerSession: '650' })
      .expect(200);

    try {
      // Manual unitPrice override on PT is rejected
      await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              unitPrice: '5500',
              ptSections: 10,
              ptDurationMonths: 2,
            },
          ],
        })
        .expect(400);

      // Invalid duration (>12 months) rejected
      await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 13,
            },
          ],
        })
        .expect(400);

      // Verify calculation = sections × rate ONLY (duration is informational and never multiplies total).
      const pt10m1 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 1,
            },
          ],
        })
        .expect(200);
      expect(Number(pt10m1.body.total)).toBe(6500);

      const pt10m2 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 2,
            },
          ],
        })
        .expect(200);
      expect(Number(pt10m2.body.total)).toBe(6500);
      // Duration is fingerprinted in quoteHash even though it doesn't alter total.
      expect(pt10m2.body.quoteHash).not.toBe(pt10m1.body.quoteHash);

      const pt4m3 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 4,
              ptDurationMonths: 3,
            },
          ],
        })
        .expect(200);
      expect(Number(pt4m3.body.total)).toBe(2600);

      const pt6m6 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 6,
              ptDurationMonths: 6,
            },
          ],
        })
        .expect(200);
      expect(Number(pt6m6.body.total)).toBe(3900);

      // PT (10 sections × ₹650 = ₹6,500, 6 Months) + Fixed Monthly (₹4,000) = ₹10,500.
      // Membership validity MUST reflect Monthly (1 month), NOT PT's 6 months.
      const q1 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 6,
            },
          ],
        })
        .expect(200);
      expect(Number(q1.body.total)).toBe(10500);

      const issued = await admin
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          memberId,
          membershipPlanId: monthly.id,
          memberName: memberRes.body.name,
          memberCode: memberRes.body.memberCode,
          memberPhone: memberRes.body.mobile,
          membershipType: monthly.name,
          items: [
            { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 6,
            },
          ],
          paymentMethod: 'CASH',
          quoteHash: q1.body.quoteHash,
        })
        .expect(201);

      expect(issued.body.memberId).toBe(memberId);
      expect(issued.body.membershipPlanId).toBe(monthly.id);
      expect(issued.body.paperWidthMm).toBe(100);
      expect(issued.body.membershipStart).toBeTruthy();
      expect(issued.body.membershipEnd).toBeTruthy();

      // Expect Monthly's 1-month expiry, NOT PT's 6-month expiry.
      const startYmd = issued.body.membershipStart.slice(0, 10) as string;
      const endYmd = issued.body.membershipEnd.slice(0, 10) as string;
      const startDate = new Date(`${startYmd}T00:00:00.000Z`);
      const endDate = new Date(`${endYmd}T00:00:00.000Z`);
      const diffDays = Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000);
      expect(diffDays).toBeGreaterThanOrEqual(28);
      expect(diffDays).toBeLessThanOrEqual(31);

      const issuedPtLine = issued.body.items.find(
        (i: { catalogueItemId: string }) =>
          i.catalogueItemId === pt.catalogueItemId,
      );
      expect(issuedPtLine.ptSections).toBe(10);
      expect(issuedPtLine.ptDurationMonths).toBe(6);
      expect(Number(issuedPtLine.ptRatePerSection)).toBe(650);
      expect(Number(issuedPtLine.unitPrice)).toBe(6500);

      // Existing member record preserved without duplication; receipt & history added
      expect(await prisma.member.count()).toBe(beforeCount);
      const detail = await admin.get(`/api/v1/members/${memberId}`).expect(200);
      expect(detail.body.membershipPlanId).toBe(monthly.id);
      expect(detail.body.receipts).toHaveLength(1);
      expect(detail.body.history).toHaveLength(1);
      expect(detail.body.history[0].receiptId).toBe(issued.body.id);

      // PT-only receipt linked to the same member must NOT change regular membership plan or expiry!
      const ptOnlyLinked = await admin
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          memberId,
          memberName: memberRes.body.name,
          memberCode: memberRes.body.memberCode,
          membershipPlanId: pt.id,
          membershipType: pt.name,
          items: [
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 4,
              ptDurationMonths: 12,
            },
          ],
          paymentMethod: 'CASH',
          quoteHash: (
            await admin
              .post('/api/v1/receipts/quote')
              .set(CSRF)
              .send({
                items: [
                  {
                    catalogueItemId: pt.catalogueItemId,
                    quantity: 1,
                    ptSections: 4,
                    ptDurationMonths: 12,
                  },
                ],
              })
              .expect(200)
          ).body.quoteHash,
        })
        .expect(201);
      expect(ptOnlyLinked.body.membershipStart).toBeNull();
      expect(ptOnlyLinked.body.membershipEnd).toBeNull();
      expect(Number(ptOnlyLinked.body.total)).toBe(2600);

      const detailAfterPt = await admin.get(`/api/v1/members/${memberId}`).expect(200);
      expect(detailAfterPt.body.membershipPlanId).toBe(monthly.id);
      expect(detailAfterPt.body.membershipExpiryDate.slice(0, 10)).toBe(endYmd);

      // Change Monthly 4000 -> 4500 and PT rate 650 -> 800; old receipt keeps snapshots
      await admin
        .patch(`/api/v1/plans/${monthly.id}`)
        .set(CSRF)
        .send({ price: '4500' })
        .expect(200);
      await admin
        .put('/api/v1/settings/personal-training')
        .set(CSRF)
        .send({ ptEnabled: true, ptRatePerSession: '800' })
        .expect(200);

      const oldReceipt = await admin
        .get(`/api/v1/receipts/${issued.body.id}`)
        .expect(200);
      const oldMonthlyLine = oldReceipt.body.items.find(
        (i: { catalogueItemId: string }) =>
          i.catalogueItemId === monthly.catalogueItemId,
      );
      const oldPtLine = oldReceipt.body.items.find(
        (i: { catalogueItemId: string }) =>
          i.catalogueItemId === pt.catalogueItemId,
      );
      expect(Number(oldMonthlyLine.unitPrice)).toBe(4000);
      expect(Number(oldPtLine.ptRatePerSection)).toBe(650);
      expect(oldPtLine.ptSections).toBe(10);
      expect(oldPtLine.ptDurationMonths).toBe(6);
      expect(Number(oldPtLine.unitPrice)).toBe(6500);

      const q2 = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({
          items: [
            { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
            {
              catalogueItemId: pt.catalogueItemId,
              quantity: 1,
              ptSections: 10,
              ptDurationMonths: 6,
            },
          ],
        })
        .expect(200);
      expect(Number(q2.body.total)).toBe(4500 + 800 * 10);
    } finally {
      await admin
        .patch(`/api/v1/plans/${monthly.id}`)
        .set(CSRF)
        .send({ price: '4000' })
        .expect(200);
      await prisma.gymSettings.update({
        where: { id: 1 },
        data: { ptEnabled: false, ptRatePerSession: 0 },
      });
    }
  });

  it('uses 100mm paper width by default, adapts 80/100/120mm PDFs, and preserves existing receipt widths', async () => {
    const monthly = (await admin.get('/api/v1/plans').expect(200)).body.find(
      (p: { planCode: string }) => p.planCode === 'MONTHLY',
    );
    const paperMember = (
      await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({
          memberCode: 'PW-0001',
          name: 'Paper Width Member',
          mobile: '+91 9800000099',
        })
        .expect(201)
    ).body as { id: string };
    const mm = 72 / 25.4;

    const createAtCurrentWidth = async (name: string) => {
      const q = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }] })
        .expect(200);
      return (
        await admin
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            memberId: paperMember.id,
            memberName: name,
            membershipType: 'Monthly',
            items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
            paymentMethod: 'CASH',
            quoteHash: q.body.quoteHash,
          })
          .expect(201)
      ).body as { id: string; paperWidthMm: number };
    };

    const widthOfPdf = async (receiptId: string) => {
      const res = await admin
        .get(`/api/v1/receipts/${receiptId}/pdf?format=thermal`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      const match = (res.body as Buffer)
        .toString('latin1')
        .match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/);
      return Number(match![1]);
    };

    // 100 mm default
    await admin.put('/api/v1/settings/paper').set(CSRF).send({ paperWidthMm: 100 }).expect(200);
    const r100 = await createAtCurrentWidth('Width 100 Member');
    expect(r100.paperWidthMm).toBe(100);
    expect(await widthOfPdf(r100.id)).toBeCloseTo(100 * mm, 1);

    // Switch to 80 mm -> future receipt uses 80 mm, old r100 stays 100 mm
    await admin.put('/api/v1/settings/paper').set(CSRF).send({ paperWidthMm: 80 }).expect(200);
    const r80 = await createAtCurrentWidth('Width 80 Member');
    expect(r80.paperWidthMm).toBe(80);
    expect(await widthOfPdf(r80.id)).toBeCloseTo(80 * mm, 1);
    expect(await widthOfPdf(r100.id)).toBeCloseTo(100 * mm, 1);

    // Switch to 120 mm -> future receipt uses 120 mm, earlier receipts preserve 80 mm / 100 mm
    await admin.put('/api/v1/settings/paper').set(CSRF).send({ paperWidthMm: 120 }).expect(200);
    const r120 = await createAtCurrentWidth('Width 120 Member');
    expect(r120.paperWidthMm).toBe(120);
    expect(await widthOfPdf(r120.id)).toBeCloseTo(120 * mm, 1);
    expect(await widthOfPdf(r80.id)).toBeCloseTo(80 * mm, 1);
    expect(await widthOfPdf(r100.id)).toBeCloseTo(100 * mm, 1);

    // Restore 100 mm default
    await admin.put('/api/v1/settings/paper').set(CSRF).send({ paperWidthMm: 100 }).expect(200);
  });

  it('supports Staff & Admin billing member creation/search and all combined receipt combinations', async () => {
    const staff = await staffClient(app, 'billingstaff', 'StaffPass123!', 'Billing Staff');
    const plansRes = await staff.get('/api/v1/plans').expect(200);
    const allPlans = plansRes.body as Array<{
      id: string;
      planCode: string;
      name: string;
      catalogueItemId: string;
    }>;
    const monthly = allPlans.find((p) => p.planCode === 'MONTHLY')!;
    const annual = allPlans.find((p) => p.planCode === 'ANNUAL')!;
    const pt = allPlans.find((p) => p.planCode === 'PT')!;

    // Admin adds standalone products; staff cannot modify catalogue prices.
    const bottle = (
      await admin
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Water Bottle E2E', price: '250' })
        .expect(201)
    ).body as { id: string };
    const cap = (
      await admin
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Gym Cap E2E', price: '350' })
        .expect(201)
    ).body as { id: string };
    const tshirt = (
      await admin
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Gym T-shirt E2E', price: '700' })
        .expect(201)
    ).body as { id: string };
    await staff
      .patch(`/api/v1/catalogue/${bottle.id}`)
      .set(CSRF)
      .send({ price: '1' })
      .expect(403);

    // Reset Member ID format explicitly so this test stays independent of earlier test configs.
    await admin
      .put('/api/v1/settings/member-id')
      .set(CSRF)
      .send({
        memberIdPrefix: 'BNB',
        memberIdSeparator: '-',
        memberIdDigits: 4,
        memberIdStartNumber: 1,
        memberIdYearMode: 'NONE',
      })
      .expect(200);

    // Billing member creation rejects membershipPlanId; plans are chosen only on receipts.
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({
        name: 'Should Reject Plan',
        mobile: '9876543218',
        membershipPlanId: monthly.id,
      })
      .expect(400);

    // Staff creates a new member during billing (auto Member ID, minimal fields, no plan/history yet).
    const createdMember = (
      await staff
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({
          name: 'Billing Desk Member',
          mobile: '9876543219',
          gender: 'MALE',
        })
        .expect(201)
    ).body as {
      id: string;
      memberCode: string;
      name: string;
      mobile: string;
      membershipPlanId: string | null;
      membershipPlanName: string | null;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
    };
    expect(createdMember.memberCode).toMatch(/^BNB-/);
    expect(createdMember.membershipPlanId).toBeNull();
    expect(createdMember.membershipPlanName).toBeNull();
    expect(createdMember.membershipStartDate).toBeNull();
    expect(createdMember.membershipExpiryDate).toBeNull();
    expect('email' in createdMember).toBe(false);
    expect('address' in createdMember).toBe(false);
    expect(
      (await admin.get(`/api/v1/members/${createdMember.id}`).expect(200)).body
        .history,
    ).toHaveLength(0);

    // Accidental duplicate rejected cleanly.
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({
        name: 'Billing Desk Member',
        mobile: '9876543219',
      })
      .expect(409);

    // Staff search requires >= 2 chars and finds the member by partial ID, name, and mobile.
    expect(
      (await staff.get('/api/v1/billing/members?q=a').expect(200)).body,
    ).toEqual([]);
    for (const term of [
      createdMember.memberCode.slice(0, 5),
      'Billing Desk',
      '543219',
    ]) {
      const found = (
        await staff
          .get(`/api/v1/billing/members?q=${encodeURIComponent(term)}`)
          .expect(200)
      ).body as Array<{ id: string }>;
      expect(found.map((m) => m.id)).toContain(createdMember.id);
    }

    // Legacy unlinked TEST membership rows and active plans are excluded when productsOnly=true.
    await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({
        name: 'TEST - Monthly Membership',
        price: '1500',
        active: false,
      })
      .expect(201);
    await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({
        name: 'TEST - Personal Training',
        price: '500',
        active: false,
      })
      .expect(201);
    const productsOnlyRes = (
      await admin
        .get('/api/v1/catalogue?includeInactive=true&productsOnly=true')
        .expect(200)
    ).body as Array<{
      name: string;
      membershipPlan: { id: string } | null;
    }>;
    const productNames = productsOnlyRes.map((i) => i.name);
    expect(productNames).toContain('Water Bottle E2E');
    expect(productNames).toContain('Gym Cap E2E');
    expect(productNames).toContain('Gym T-shirt E2E');
    expect(productsOnlyRes.every((i) => i.membershipPlan === null)).toBe(true);
    expect(productNames).not.toContain('TEST - Monthly Membership');
    expect(productNames).not.toContain('TEST - Personal Training');
    expect(productNames).not.toContain('Personal Training');
    expect(productNames).not.toContain('Monthly');

    // Admin enables independent PT with price per session = ₹650.
    await admin
      .put('/api/v1/settings/personal-training')
      .set(CSRF)
      .send({ ptEnabled: true, ptRatePerSession: '650' })
      .expect(200);

    // Staff cannot configure or modify the PT rate.
    await staff
      .put('/api/v1/settings/personal-training')
      .set(CSRF)
      .send({ ptEnabled: true, ptRatePerSession: '100' })
      .expect(403);
    await staff
      .patch(`/api/v1/plans/${pt.id}`)
      .set(CSRF)
      .send({ price: '100' })
      .expect(403);

    // Manual unitPrice override on PT is rejected.
    const badPtOverride = await staff
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({
        items: [
          {
            catalogueItemId: pt.catalogueItemId,
            quantity: 1,
            unitPrice: '5000',
            ptSections: 2,
            ptDurationMonths: 2,
          },
        ],
      })
      .expect(400);
    expect(String(badPtOverride.body.message)).toBe(
      'Personal Training rate is set by Admin and cannot be modified.',
    );

    // Personal Training quantity != 1 is rejected by the backend.
    const badPtQty = await staff
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({
        items: [
          {
            catalogueItemId: pt.catalogueItemId,
            quantity: 2,
            ptSections: 2,
            ptDurationMonths: 2,
          },
        ],
      })
      .expect(400);
    expect(String(badPtQty.body.message)).toBe(
      'Personal Training quantity must be 1.',
    );

    const issueWith = async (
      agent: Awaited<ReturnType<typeof adminClient>>,
      items: Array<{
        catalogueItemId: string;
        quantity: number;
        unitPrice?: string;
        ptSections?: number;
        ptDurationMonths?: number;
      }>,
      extra: Record<string, unknown> = {},
    ) => {
      const q = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items })
        .expect(200);
      return (
        await agent
          .post('/api/v1/receipts')
          .set(CSRF)
          .set('Idempotency-Key', key())
          .send({
            items,
            paymentMethod: 'CASH',
            quoteHash: q.body.quoteHash,
            ...extra,
          })
          .expect(201)
      ).body as {
        id: string;
        memberName: string;
        total: string;
        createdByName: string | null;
        items: Array<{ catalogueItemId: string; unitPrice: string }>;
      };
    };

    // 1. Missing memberId rejected with mandatory message.
    const qProducts = await staff
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({
        items: [
          { catalogueItemId: bottle.id, quantity: 1 },
          { catalogueItemId: cap.id, quantity: 1 },
          { catalogueItemId: tshirt.id, quantity: 1 },
        ],
      })
      .expect(200);
    const noMemberRes = await staff
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        items: [
          { catalogueItemId: bottle.id, quantity: 1 },
          { catalogueItemId: cap.id, quantity: 1 },
          { catalogueItemId: tshirt.id, quantity: 1 },
        ],
        paymentMethod: 'CASH',
        quoteHash: qProducts.body.quoteHash,
      })
      .expect(400);
    expect(String(noMemberRes.body.message)).toContain(
      'Please select a member before creating a receipt.',
    );

    // 1b. Product-only receipt for a registered member (Staff).
    const memberProducts = await issueWith(
      staff,
      [
        { catalogueItemId: bottle.id, quantity: 1 },
        { catalogueItemId: cap.id, quantity: 1 },
        { catalogueItemId: tshirt.id, quantity: 1 },
      ],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
      },
    );
    expect(memberProducts.memberName).toBe(createdMember.name);
    expect(memberProducts.total).toBe('1300');
    expect(memberProducts.createdByName).toBe('Billing Staff');

    // 2. Membership-only receipt (Staff, linked member) activates plan and records history once.
    const memOnly = await issueWith(
      staff,
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
        membershipPlanId: monthly.id,
        membershipType: monthly.name,
      },
    );
    expect(memOnly.total).toBe('4000');
    const afterMemReceipt = (
      await admin.get(`/api/v1/members/${createdMember.id}`).expect(200)
    ).body as { membershipPlanId: string | null; history: Array<{ receiptId: string | null }> };
    expect(afterMemReceipt.membershipPlanId).toBe(monthly.id);
    expect(afterMemReceipt.history).toHaveLength(1);
    expect(afterMemReceipt.history[0].receiptId).toBe(memOnly.id);

    // Product-only receipt linked to the same member does NOT create spurious membership history.
    await issueWith(
      staff,
      [{ catalogueItemId: bottle.id, quantity: 1 }],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
      },
    );
    const afterProductReceipt = (
      await admin.get(`/api/v1/members/${createdMember.id}`).expect(200)
    ).body as { history: Array<unknown>; receipts: Array<unknown> };
    expect(afterProductReceipt.history).toHaveLength(1);
    expect(afterProductReceipt.receipts).toHaveLength(3);

    // 3. Membership + multiple products (Staff).
    const memAndProducts = await issueWith(
      staff,
      [
        { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
        { catalogueItemId: bottle.id, quantity: 1 },
        { catalogueItemId: cap.id, quantity: 1 },
      ],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
        membershipType: monthly.name,
      },
    );
    expect(memAndProducts.total).toBe('4600');

    // 4. Personal Training + products (Staff): 10 sections × ₹650 + bottle = ₹6,750.
    const ptAndProducts = await issueWith(
      staff,
      [
        {
          catalogueItemId: pt.catalogueItemId,
          quantity: 1,
          ptSections: 10,
          ptDurationMonths: 2,
        },
        { catalogueItemId: bottle.id, quantity: 1 },
      ],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
        membershipType: pt.name,
      },
    );
    expect(ptAndProducts.total).toBe('6750');

    // 5. Membership + Personal Training (Staff): ₹20,000 + 10 sections × ₹650 = ₹26,500.
    const memAndPt = await issueWith(
      staff,
      [
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        {
          catalogueItemId: pt.catalogueItemId,
          quantity: 1,
          ptSections: 10,
          ptDurationMonths: 2,
        },
      ],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
        membershipPlanId: annual.id,
        membershipType: 'Annual, Personal Training',
      },
    );
    expect(memAndPt.total).toBe('26500');

    // 6. Membership + Personal Training + multiple products (Admin).
    const comboAll = await issueWith(
      admin,
      [
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        {
          catalogueItemId: pt.catalogueItemId,
          quantity: 1,
          ptSections: 10,
          ptDurationMonths: 2,
        },
        { catalogueItemId: bottle.id, quantity: 1 },
        { catalogueItemId: tshirt.id, quantity: 1 },
      ],
      {
        memberId: createdMember.id,
        memberCode: createdMember.memberCode,
        memberName: createdMember.name,
        membershipPlanId: annual.id,
        membershipType: 'Annual, Personal Training',
      },
    );
    expect(comboAll.total).toBe('27450');
    expect(comboAll.items).toHaveLength(4);
    expect(comboAll.createdByName).toBe('Test Admin');
    // Fixed product price override by staff is still rejected.
    await staff
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: bottle.id, quantity: 1, unitPrice: '1' }] })
      .expect(400);
  });

  it('stores and validates international phone numbers, edits safely, and prevents duplicates across formats', async () => {
    const staff = await staffClient(app, 'intlstaff', 'StaffPass123!', 'Intl Staff');
    const monthly = (await staff.get('/api/v1/plans').expect(200)).body.find(
      (p: { planCode: string }) => p.planCode === 'MONTHLY',
    ) as { id: string; catalogueItemId: string };

    // Legacy Indian number saved without "+" normalizes to "+91 9876543211"
    const legacyIn = (
      await staff
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Intl Indian Member', mobile: '9876543211' })
        .expect(201)
    ).body as { id: string; mobile: string };
    expect(legacyIn.mobile).toBe('+91 9876543211');

    // Duplicate check matches "+91 9876543211" and compact "+919876543211"
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Intl Indian Member', mobile: '+91 9876543211' })
      .expect(409);
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Intl Indian Member', mobile: '+919876543211' })
      .expect(409);

    // UAE (+971) and USA (+1) numbers preserve their country codes
    const uae = (
      await staff
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'UAE Member', mobile: '+971 501234567' })
        .expect(201)
    ).body as { id: string; mobile: string; memberCode: string };
    expect(uae.mobile).toBe('+971 501234567');

    // Duplicate check catches compact UAE format
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'UAE Member', mobile: '+971501234567' })
      .expect(409);

    const usa = (
      await staff
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'USA Member', mobile: '+1 4155551234' })
        .expect(201)
    ).body as { id: string; mobile: string };
    expect(usa.mobile).toBe('+1 4155551234');

    // Duplicate country code and short Indian numbers rejected cleanly
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Bad Prefix Member', mobile: '+91 +91 9876543210' })
      .expect(400);
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Short Indian Member', mobile: '+91 12345' })
      .expect(400);

    // Editing an existing member's phone from Indian to UAE updates cleanly
    const edited = (
      await admin
        .patch(`/api/v1/members/${legacyIn.id}`)
        .set(CSRF)
        .send({ mobile: '+971 509876543' })
        .expect(200)
    ).body as { mobile: string };
    expect(edited.mobile).toBe('+971 509876543');

    // Issuing a receipt with UAE international phone preserves "+971 501234567"
    const q = await staff
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }] })
      .expect(200);
    const issued = (
      await staff
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          memberId: uae.id,
          memberCode: uae.memberCode,
          memberName: 'UAE Member',
          memberPhone: '+971 501234567',
          membershipPlanId: monthly.id,
          membershipType: 'Monthly',
          items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
          paymentMethod: 'CASH',
          quoteHash: q.body.quoteHash,
        })
        .expect(201)
    ).body as { memberPhone: string };
    expect(issued.memberPhone).toBe('+971 501234567');
  });

  it('never re-charges existing membership plans and enforces explicit receipt items on the backend', async () => {
    const plansRes = await admin.get('/api/v1/plans').expect(200);
    const allPlans = plansRes.body as Array<{
      id: string;
      planCode: string;
      name: string;
      catalogueItemId: string;
    }>;
    const annual = allPlans.find((p) => p.planCode === 'ANNUAL')!;
    const monthly = allPlans.find((p) => p.planCode === 'MONTHLY')!;

    const cap = (
      await admin
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Cap Duplicate Guard E2E', price: '399' })
        .expect(201)
    ).body as { id: string };
    const bottle = (
      await admin
        .post('/api/v1/catalogue')
        .set(CSRF)
        .send({ name: 'Bottle Duplicate Guard E2E', price: '250' })
        .expect(201)
    ).body as { id: string };

    const issueReceipt = async (
      items: Array<{
        catalogueItemId?: string;
        customName?: string;
        unitPrice?: string;
        quantity: number;
      }>,
      extra: Record<string, unknown> = {},
    ) => {
      const q = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items })
        .expect(200);
      return admin
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items,
          paymentMethod: 'CASH',
          quoteHash: q.body.quoteHash,
          ...extra,
        });
    };

    // 1. Existing member first receipt: Annual Plan (₹20,000) + Cap (₹399) = ₹20,399.
    const existingMember = (
      await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({ name: 'Repeat Buyer Member', mobile: '+91 9811122233' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };

    const firstReceipt = (
      await issueReceipt(
        [
          { catalogueItemId: annual.catalogueItemId, quantity: 1 },
          { catalogueItemId: cap.id, quantity: 1 },
        ],
        {
          memberId: existingMember.id,
          memberCode: existingMember.memberCode,
          memberName: existingMember.name,
          membershipPlanId: annual.id,
          membershipType: annual.name,
        },
      )
    );
    expect(firstReceipt.status).toBe(201);
    expect(Number(firstReceipt.body.total)).toBe(20399);

    const afterFirst = (
      await admin.get(`/api/v1/members/${existingMember.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      membershipExpiryDate: string | null;
      history: Array<unknown>;
    };
    expect(afterFirst.membershipPlanId).toBe(annual.id);
    expect(afterFirst.membershipExpiryDate).toBeTruthy();
    expect(afterFirst.history).toHaveLength(1);

    // 2. Existing member + stale membershipPlanId NOT present in items is rejected.
    const stalePlanRes = await issueReceipt(
      [{ catalogueItemId: cap.id, quantity: 1 }],
      {
        memberId: existingMember.id,
        memberCode: existingMember.memberCode,
        memberName: existingMember.name,
        membershipPlanId: annual.id,
        membershipType: annual.name,
      },
    );
    expect(stalePlanRes.status).toBe(400);
    expect(String(stalePlanRes.body.message)).toBe(
      'Selected membership plan must be included as a receipt line item.',
    );

    // 3. Existing member + new product only: Cap (₹399) only; Annual Plan untouched.
    const productOnly = await issueReceipt(
      [{ catalogueItemId: cap.id, quantity: 1 }],
      {
        memberId: existingMember.id,
        memberCode: existingMember.memberCode,
        memberName: existingMember.name,
        membershipType: 'Annual', // stray label must be ignored when no plan is purchased
      },
    );
    expect(productOnly.status).toBe(201);
    expect(Number(productOnly.body.total)).toBe(399);
    expect(productOnly.body.items).toHaveLength(1);
    expect(productOnly.body.items[0].catalogueItemId).toBe(cap.id);
    expect(productOnly.body.membershipPlanId).toBeNull();
    expect(productOnly.body.membershipType).toBeNull();
    expect(productOnly.body.membershipStart).toBeNull();
    expect(productOnly.body.membershipEnd).toBeNull();

    const afterProductOnly = (
      await admin.get(`/api/v1/members/${existingMember.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      membershipExpiryDate: string | null;
      history: Array<unknown>;
    };
    expect(afterProductOnly.membershipPlanId).toBe(annual.id);
    expect(afterProductOnly.membershipExpiryDate).toBe(
      afterFirst.membershipExpiryDate,
    );
    expect(afterProductOnly.history).toHaveLength(1);

    // 4. Existing member + custom item only: membership & history unchanged.
    const customOnly = await issueReceipt(
      [{ customName: 'Locker Key Replacement', unitPrice: '500', quantity: 1 }],
      {
        memberId: existingMember.id,
        memberCode: existingMember.memberCode,
        memberName: existingMember.name,
      },
    );
    expect(customOnly.status).toBe(201);
    expect(Number(customOnly.body.total)).toBe(500);
    expect(customOnly.body.items).toHaveLength(1);
    expect(customOnly.body.membershipPlanId).toBeNull();

    const afterCustomOnly = (
      await admin.get(`/api/v1/members/${existingMember.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      membershipExpiryDate: string | null;
      history: Array<unknown>;
    };
    expect(afterCustomOnly.membershipPlanId).toBe(annual.id);
    expect(afterCustomOnly.membershipExpiryDate).toBe(
      afterFirst.membershipExpiryDate,
    );
    expect(afterCustomOnly.history).toHaveLength(1);

    // 5. Existing member + new membership plan only (derived even when membershipPlanId omitted).
    // Current active Annual stays ACTIVE; new Monthly is queued sequentially as UPCOMING.
    const newPlanOnly = await issueReceipt(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: existingMember.id,
        memberCode: existingMember.memberCode,
        memberName: existingMember.name,
        membershipType: monthly.name,
      },
    );
    expect(newPlanOnly.status).toBe(201);
    expect(Number(newPlanOnly.body.total)).toBe(4000);
    expect(newPlanOnly.body.membershipPlanId).toBe(monthly.id);

    const afterPlanOnly = (
      await admin.get(`/api/v1/members/${existingMember.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      history: Array<{ planName: string; status: string }>;
      upcomingMemberships: Array<{ planName: string; status: string }>;
    };
    expect(afterPlanOnly.membershipPlanId).toBe(annual.id);
    expect(afterPlanOnly.history).toHaveLength(2);
    expect(afterPlanOnly.upcomingMemberships).toHaveLength(1);
    expect(afterPlanOnly.upcomingMemberships[0].planName).toBe(monthly.name);
    expect(afterPlanOnly.upcomingMemberships[0].status).toBe('UPCOMING');

    // 6. Existing member + membership plan + multiple products.
    const planPlusProducts = await issueReceipt(
      [
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        { catalogueItemId: cap.id, quantity: 1 },
        { catalogueItemId: bottle.id, quantity: 2 },
      ],
      {
        memberId: existingMember.id,
        memberCode: existingMember.memberCode,
        memberName: existingMember.name,
        membershipPlanId: annual.id,
        membershipType: annual.name,
      },
    );
    expect(planPlusProducts.status).toBe(201);
    expect(Number(planPlusProducts.body.total)).toBe(20000 + 399 + 500);
    expect(planPlusProducts.body.items).toHaveLength(3);

    const afterPlanPlusProducts = (
      await admin.get(`/api/v1/members/${existingMember.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      history: Array<unknown>;
      upcomingMemberships: Array<{ planName: string; status: string }>;
    };
    expect(afterPlanPlusProducts.membershipPlanId).toBe(annual.id);
    expect(afterPlanPlusProducts.history).toHaveLength(3);
    expect(afterPlanPlusProducts.upcomingMemberships).toHaveLength(2);

    // 7. New member + membership plan + product.
    const brandNew = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Fresh Sign Up Member', mobile: '+91 9822233344' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };

    const freshReceipt = await issueReceipt(
      [
        { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
        { catalogueItemId: cap.id, quantity: 1 },
      ],
      {
        memberId: brandNew.id,
        memberCode: brandNew.memberCode,
        memberName: brandNew.name,
        membershipPlanId: monthly.id,
        membershipType: monthly.name,
      },
    );
    expect(freshReceipt.status).toBe(201);
    expect(Number(freshReceipt.body.total)).toBe(4399);
    expect(freshReceipt.body.items).toHaveLength(2);

    const afterFresh = (
      await admin.get(`/api/v1/members/${brandNew.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      history: Array<unknown>;
    };
    expect(afterFresh.membershipPlanId).toBe(monthly.id);
    expect(afterFresh.history).toHaveLength(1);
  });

  it('schedules multiple memberships sequentially, auto-activates expired transitions, and handles all 9 edge cases', async () => {
    const today = istDate(new Date());
    const y1 = addDurationYmd(today, 1, 'YEARS');
    const y2 = addDurationYmd(y1, 1, 'YEARS');
    const y3 = addDurationYmd(y2, 1, 'YEARS');
    const y4 = addDurationYmd(y3, 1, 'YEARS');

    const plansRes = await admin.get('/api/v1/plans').expect(200);
    const allPlans = plansRes.body as Array<{
      id: string;
      planCode: string;
      name: string;
      catalogueItemId: string;
    }>;
    const annual = allPlans.find((p) => p.planCode === 'ANNUAL')!;
    const monthly = allPlans.find((p) => p.planCode === 'MONTHLY')!;

    const cap = (
      await admin
        .get('/api/v1/catalogue')
        .expect(200)
    ).body.find((i: { name: string }) => i.name === 'Cap Duplicate Guard E2E') as {
      id: string;
    };
    const bottle = (
      await admin
        .get('/api/v1/catalogue')
        .expect(200)
    ).body.find((i: { name: string }) => i.name === 'Bottle Duplicate Guard E2E') as {
      id: string;
    };

    const issueReceipt = async (
      items: Array<{ catalogueItemId: string; quantity: number }>,
      extra: Record<string, unknown> = {},
    ) => {
      const q = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items })
        .expect(200);
      return admin
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', key())
        .send({
          items,
          paymentMethod: 'CASH',
          quoteHash: q.body.quoteHash,
          ...extra,
        });
    };

    // Edge case 1: New member purchases one Annual plan -> ACTIVE today..+1y.
    const m1 = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Seq One Plan Member', mobile: '+91 9833300001' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    const r1 = await issueReceipt(
      [{ catalogueItemId: annual.catalogueItemId, quantity: 1 }],
      { memberId: m1.id, memberCode: m1.memberCode, memberName: m1.name },
    );
    expect(r1.status).toBe(201);
    expect(Number(r1.body.total)).toBe(20000);
    expect(r1.body.membershipStart.slice(0, 10)).toBe(today);
    expect(r1.body.membershipEnd.slice(0, 10)).toBe(y1);

    // Edge case 2: Existing member purchases one additional Annual plan -> UPCOMING +1y..+2y.
    const r2 = await issueReceipt(
      [{ catalogueItemId: annual.catalogueItemId, quantity: 1 }],
      { memberId: m1.id, memberCode: m1.memberCode, memberName: m1.name },
    );
    expect(r2.status).toBe(201);
    expect(r2.body.membershipStart.slice(0, 10)).toBe(y1);
    expect(r2.body.membershipEnd.slice(0, 10)).toBe(y2);

    // Edge case 3: Existing member purchases two Annual plans together -> 2 separate items, +2y..+3y & +3y..+4y.
    const r3 = await issueReceipt(
      [
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
      ],
      { memberId: m1.id, memberCode: m1.memberCode, memberName: m1.name },
    );
    expect(r3.status).toBe(201);
    expect(Number(r3.body.total)).toBe(40000);
    expect(r3.body.items).toHaveLength(2);
    expect(r3.body.membershipStart.slice(0, 10)).toBe(y2);
    expect(r3.body.membershipEnd.slice(0, 10)).toBe(y4);

    // Edge case 8: Member has multiple upcoming memberships, visible on admin detail and billing search.
    const m1Detail = (
      await admin.get(`/api/v1/members/${m1.id}`).expect(200)
    ).body as {
      membershipPlanId: string | null;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      status: string;
      history: Array<{ startDate: string; expiryDate: string; status: string; priceCharged: string }>;
      upcomingMemberships: Array<{ startDate: string; expiryDate: string; status: string }>;
    };
    expect(m1Detail.status).toBe('ACTIVE');
    expect(m1Detail.membershipStartDate?.slice(0, 10)).toBe(today);
    expect(m1Detail.membershipExpiryDate?.slice(0, 10)).toBe(y1);
    expect(m1Detail.history).toHaveLength(4);
    expect(m1Detail.upcomingMemberships.map((u) => [u.startDate.slice(0, 10), u.expiryDate.slice(0, 10), u.status])).toEqual([
      [y1, y2, 'UPCOMING'],
      [y2, y3, 'UPCOMING'],
      [y3, y4, 'UPCOMING'],
    ]);

    const billingFound = (
      await admin.get(`/api/v1/billing/members?q=${encodeURIComponent(m1.memberCode)}`).expect(200)
    ).body as Array<{ id: string; upcomingMemberships: Array<{ status: string }> }>;
    expect(billingFound.find((m) => m.id === m1.id)?.upcomingMemberships).toHaveLength(3);

    // Edge case 5: Existing member purchases product without purchasing a plan -> schedule unchanged.
    const rProd = await issueReceipt(
      [{ catalogueItemId: cap.id, quantity: 1 }],
      { memberId: m1.id, memberCode: m1.memberCode, memberName: m1.name },
    );
    expect(rProd.status).toBe(201);
    expect(Number(rProd.body.total)).toBe(399);
    const m1AfterProd = (await admin.get(`/api/v1/members/${m1.id}`).expect(200)).body as {
      history: Array<unknown>;
      membershipExpiryDate: string | null;
    };
    expect(m1AfterProd.history).toHaveLength(4);
    expect(m1AfterProd.membershipExpiryDate?.slice(0, 10)).toBe(y1);

    // Edge case 6: Existing member purchases a plan + multiple products.
    const rCombo = await issueReceipt(
      [
        { catalogueItemId: monthly.catalogueItemId, quantity: 1 },
        { catalogueItemId: cap.id, quantity: 1 },
        { catalogueItemId: bottle.id, quantity: 2 },
      ],
      { memberId: m1.id, memberCode: m1.memberCode, memberName: m1.name },
    );
    expect(rCombo.status).toBe(201);
    expect(Number(rCombo.body.total)).toBe(4000 + 399 + 500);
    expect(rCombo.body.items).toHaveLength(3);
    expect(rCombo.body.membershipStart.slice(0, 10)).toBe(y4);
    expect(rCombo.body.membershipEnd.slice(0, 10)).toBe(addDurationYmd(y4, 1, 'MONTHS'));

    // Edge case 4: New member purchases three Annual plans together in one receipt (₹60,000).
    const m3 = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Triple Annual Member', mobile: '+91 9833300003' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    const rTriple = await issueReceipt(
      [
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
        { catalogueItemId: annual.catalogueItemId, quantity: 1 },
      ],
      { memberId: m3.id, memberCode: m3.memberCode, memberName: m3.name },
    );
    expect(rTriple.status).toBe(201);
    expect(Number(rTriple.body.total)).toBe(60000);
    expect(rTriple.body.items).toHaveLength(3);
    expect(rTriple.body.membershipStart.slice(0, 10)).toBe(today);
    expect(rTriple.body.membershipEnd.slice(0, 10)).toBe(y3);

    const m3Detail = (
      await admin.get(`/api/v1/members/${m3.id}`).expect(200)
    ).body as {
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      history: Array<{ startDate: string; expiryDate: string; status: string; priceCharged: string }>;
      upcomingMemberships: Array<{ startDate: string; expiryDate: string; status: string }>;
    };
    expect(m3Detail.membershipStartDate?.slice(0, 10)).toBe(today);
    expect(m3Detail.membershipExpiryDate?.slice(0, 10)).toBe(y1);
    const m3Chrono = [...m3Detail.history].sort((a, b) =>
      a.startDate < b.startDate ? -1 : 1,
    );
    expect(
      m3Chrono.map((h) => [
        h.startDate.slice(0, 10),
        h.expiryDate.slice(0, 10),
        h.status,
        Number(h.priceCharged),
      ]),
    ).toEqual([
      [today, y1, 'ACTIVE', 20000],
      [y1, y2, 'UPCOMING', 20000],
      [y2, y3, 'UPCOMING', 20000],
    ]);

    // Edge case 7: Existing membership expires and the next UPCOMING plan activates automatically.
    // Simulate clock moving forward by shifting the three periods back by 1 year.
    const prevYearStart = addDurationYmd(today, -1, 'YEARS');
    await prisma.membershipHistory.update({
      where: { id: (await prisma.membershipHistory.findMany({ where: { memberId: m3.id }, orderBy: { startDate: 'asc' } }))[0].id },
      data: { startDate: new Date(prevYearStart), expiryDate: new Date(today) },
    });
    const m3HistoryRows = await prisma.membershipHistory.findMany({
      where: { memberId: m3.id },
      orderBy: { startDate: 'asc' },
    });
    await prisma.membershipHistory.update({
      where: { id: m3HistoryRows[1].id },
      data: { startDate: new Date(today), expiryDate: new Date(y1) },
    });
    await prisma.membershipHistory.update({
      where: { id: m3HistoryRows[2].id },
      data: { startDate: new Date(y1), expiryDate: new Date(y2) },
    });

    const m3AfterRoll = (
      await admin.get(`/api/v1/members/${m3.id}`).expect(200)
    ).body as {
      status: string;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      history: Array<{ startDate: string; expiryDate: string; status: string }>;
      upcomingMemberships: Array<{ startDate: string; expiryDate: string; status: string }>;
    };
    expect(m3AfterRoll.status).toBe('ACTIVE');
    expect(m3AfterRoll.membershipStartDate?.slice(0, 10)).toBe(today);
    expect(m3AfterRoll.membershipExpiryDate?.slice(0, 10)).toBe(y1);
    const rolledChrono = [...m3AfterRoll.history].sort((a, b) =>
      a.startDate < b.startDate ? -1 : 1,
    );
    expect(rolledChrono.map((h) => h.status)).toEqual([
      'EXPIRED',
      'ACTIVE',
      'UPCOMING',
    ]);
    expect(m3AfterRoll.upcomingMemberships).toHaveLength(1);
    expect(m3AfterRoll.upcomingMemberships[0].startDate.slice(0, 10)).toBe(y1);

    // Edge case 9: Expired member purchases a new plan -> starts today IST, ACTIVE, history preserved.
    const oldStart = addDurationYmd(today, -2, 'YEARS');
    const oldEnd = addDurationYmd(today, -1, 'YEARS');
    const expiredMember = (
      await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({
          name: 'Expired Return Member',
          mobile: '+91 9833300009',
          membershipPlanId: annual.id,
          membershipStartDate: oldStart,
          membershipExpiryDate: oldEnd,
        })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };

    // Verify list auto-marks expired member as EXPIRED even with no prior login/action on expiry day.
    resetMembershipSyncCache(prisma);
    const expListCheck = (
      await admin.get(`/api/v1/members?q=${encodeURIComponent(expiredMember.memberCode)}`).expect(200)
    ).body as { data: Array<{ id: string; status: string }> };
    expect(expListCheck.data.find((m) => m.id === expiredMember.id)?.status).toBe('EXPIRED');

    const rRenew = await issueReceipt(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: expiredMember.id,
        memberCode: expiredMember.memberCode,
        memberName: expiredMember.name,
      },
    );
    expect(rRenew.status).toBe(201);
    const expDetail = (
      await admin.get(`/api/v1/members/${expiredMember.id}`).expect(200)
    ).body as {
      status: string;
      membershipPlanId: string | null;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      history: Array<{ startDate: string; status: string }>;
    };
    expect(expDetail.status).toBe('ACTIVE');
    expect(expDetail.membershipPlanId).toBe(monthly.id);
    expect(expDetail.membershipStartDate?.slice(0, 10)).toBe(today);
    expect(expDetail.membershipExpiryDate?.slice(0, 10)).toBe(addDurationYmd(today, 1, 'MONTHS'));
    expect(expDetail.history).toHaveLength(2);
    const expChrono = [...expDetail.history].sort((a, b) => (a.startDate < b.startDate ? -1 : 1));
    expect(expChrono.map((h) => h.status)).toEqual(['EXPIRED', 'ACTIVE']);
  });

  it('enforces unique normalized WhatsApp numbers across create, edit, country codes, search, and concurrency', async () => {
    const dupMsg = 'This WhatsApp number is already registered with another member.';

    // 1. Create member A with a new WhatsApp number.
    const memberA = (
      await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({ name: 'WA Member A', mobile: '+91 7994336233' })
        .expect(201)
    ).body as { id: string; memberCode: string; mobile: string };
    expect(memberA.mobile).toBe('+91 7994336233');

    // 2. Different formatting variants & different member name are ALL rejected with 409.
    for (const variant of [
      '+91 7994336233',
      '+91-7994336233',
      '+917994336233',
      '7994336233',
      '917994336233',
      '07994336233',
    ]) {
      const res = await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({ name: 'WA Duplicate Member', mobile: variant })
        .expect(409);
      expect(String(res.body.message)).toBe(dupMsg);

      const billingRes = await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'WA Billing Dup', mobile: variant })
        .expect(409);
      expect(String(billingRes.body.message)).toBe(dupMsg);
    }

    // 3. Edit member A without changing their number (including alternate formatting).
    const selfEdited = (
      await admin
        .patch(`/api/v1/members/${memberA.id}`)
        .set(CSRF)
        .send({ name: 'WA Member A Updated', mobile: '+91-7994336233' })
        .expect(200)
    ).body as { name: string; mobile: string };
    expect(selfEdited.name).toBe('WA Member A Updated');
    expect(selfEdited.mobile).toBe('+91 7994336233');

    // 4. Different country code with the same national digits is distinguishable and allowed.
    const memberUae = (
      await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({ name: 'WA UAE Member', mobile: '+971 7994336233' })
        .expect(201)
    ).body as { id: string; mobile: string };
    expect(memberUae.mobile).toBe('+971 7994336233');

    // 5. Change member B's number to an unused number -> allowed.
    const memberB = (
      await admin
        .patch(`/api/v1/members/${memberUae.id}`)
        .set(CSRF)
        .send({ mobile: '+91 7994336244' })
        .expect(200)
    ).body as { id: string; mobile: string };
    expect(memberB.mobile).toBe('+91 7994336244');

    // 6. Try changing member B's number to member A's number -> rejected with 409.
    const conflictEdit = await admin
      .patch(`/api/v1/members/${memberB.id}`)
      .set(CSRF)
      .send({ mobile: '+91-7994336233' })
      .expect(409);
    expect(String(conflictEdit.body.message)).toBe(dupMsg);

    // 7. Concurrent duplicate registration attempts across formats: exactly 1 succeeds, 4 fail with 409.
    const concurrentVariants = [
      '+91 7994336255',
      '+91-7994336255',
      '+917994336255',
      '7994336255',
      '917994336255',
    ];
    const concurrentResults = await Promise.all(
      concurrentVariants.map((variant, idx) =>
        admin
          .post('/api/v1/billing/members')
          .set(CSRF)
          .send({ name: `Concurrent WA ${idx}`, mobile: variant }),
      ),
    );
    const createdCount = concurrentResults.filter((r) => r.status === 201).length;
    const conflictResults = concurrentResults.filter((r) => r.status === 409);
    expect(createdCount).toBe(1);
    expect(conflictResults).toHaveLength(4);
    expect(
      conflictResults.every((r) => String(r.body.message) === dupMsg),
    ).toBe(true);

    // 8. Search works across spaced, hyphenated, compact, and national formats.
    for (const term of ['+91 7994336233', '+91-7994336233', '+917994336233', '7994336233']) {
      const found = (
        await admin
          .get(`/api/v1/billing/members?q=${encodeURIComponent(term)}`)
          .expect(200)
      ).body as Array<{ id: string }>;
      expect(found.map((m) => m.id)).toContain(memberA.id);
    }

    // 9. Database-level unique expression index rejects direct duplicate inserts even bypassing app checks.
    await expect(
      prisma.member.create({
        data: {
          memberCode: 'RAW-DUP-WA-1',
          name: 'Direct DB Dup',
          mobile: '+91-7994336233',
          status: 'ACTIVE',
        },
      }),
    ).rejects.toThrow();
  });

  it('supports required/backdated Membership Start Date while preserving IST receipt date, half-open intervals, sequential scheduling, reissue, and non-plan guards', async () => {
    const today = istDate(new Date());
    const tomorrow = addDurationYmd(today, 1, 'DAYS');
    const tenDaysAgo = addDurationYmd(today, -10, 'DAYS');
    const fiveDaysAgo = addDurationYmd(today, -5, 'DAYS');
    const twoMonthsAgo = addDurationYmd(today, -2, 'MONTHS');

    const plansRes = await admin.get('/api/v1/plans').expect(200);
    const allPlans = plansRes.body as Array<{
      id: string;
      planCode: string;
      name: string;
      catalogueItemId: string;
    }>;
    const monthly = allPlans.find((p) => p.planCode === 'MONTHLY')!;
    const quarterly = allPlans.find((p) => p.planCode === 'QUARTERLY')!;
    const cap = (
      await admin.get('/api/v1/catalogue').expect(200)
    ).body.find((i: { name: string }) => i.name === 'Cap Duplicate Guard E2E') as {
      id: string;
    };

    const issueWithQuote = async (
      items: Array<Record<string, unknown>>,
      extra: Record<string, unknown> = {},
      idempotencyKey = key(),
    ) => {
      const q = await admin
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items })
        .expect(200);
      return admin
        .post('/api/v1/receipts')
        .set(CSRF)
        .set('Idempotency-Key', idempotencyKey)
        .send({
          items,
          paymentMethod: 'CASH',
          quoteHash: q.body.quoteHash,
          ...extra,
        });
    };

    // 1. Backdated ACTIVE membership: ignores spoofed membershipEnd, keeps issuedAt = today IST,
    //    and preserves half-open interval (start + 1 month).
    const mBack = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Backdated Active Member', mobile: '+91 9866600001' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };

    const backRes = await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mBack.id,
        memberCode: mBack.memberCode,
        memberName: mBack.name,
        membershipPlanId: monthly.id,
        membershipType: monthly.name,
        membershipStart: tenDaysAgo,
        membershipEnd: tomorrow, // spoofed: server must ignore and compute from duration
      },
    );
    expect(backRes.status).toBe(201);
    const expectedBackEnd = addDurationYmd(tenDaysAgo, 1, 'MONTHS');
    expect(istDate(new Date(backRes.body.issuedAt as string))).toBe(today);
    expect(backRes.body.membershipStart.slice(0, 10)).toBe(tenDaysAgo);
    expect(backRes.body.membershipEnd.slice(0, 10)).toBe(expectedBackEnd);

    // Thermal PDF export succeeds for backdated receipt.
    const backPdf = await admin
      .get(`/api/v1/receipts/${backRes.body.id}/pdf?format=thermal`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect((backPdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const mBackDetail = (await admin.get(`/api/v1/members/${mBack.id}`).expect(200)).body as {
      status: string;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      history: Array<{ startDate: string; expiryDate: string; status: string }>;
    };
    expect(mBackDetail.status).toBe('ACTIVE');
    expect(mBackDetail.membershipStartDate?.slice(0, 10)).toBe(tenDaysAgo);
    expect(mBackDetail.membershipExpiryDate?.slice(0, 10)).toBe(expectedBackEnd);
    expect(mBackDetail.history).toHaveLength(1);
    expect(mBackDetail.history[0].status).toBe('ACTIVE');

    // 2. Future date, invalid calendar date, and empty string are rejected with 400.
    for (const badDate of [tomorrow, '2026-02-30', '01-01-2027', '']) {
      const bad = await issueWithQuote(
        [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
        {
          memberId: mBack.id,
          memberCode: mBack.memberCode,
          memberName: mBack.name,
          membershipStart: badDate,
        },
      );
      expect(bad.status).toBe(400);
    }

    // 3. Reusing an Idempotency-Key with a different membershipStart returns 422.
    const idemKey = key();
    const mIdem = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Idem Date Member', mobile: '+91 9866600002' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mIdem.id,
        memberCode: mIdem.memberCode,
        memberName: mIdem.name,
        membershipStart: tenDaysAgo,
      },
      idemKey,
    ).then((r) => expect(r.status).toBe(201));
    await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mIdem.id,
        memberCode: mIdem.memberCode,
        memberName: mIdem.name,
        membershipStart: fiveDaysAgo,
      },
      idemKey,
    ).then((r) => expect(r.status).toBe(422));

    // 4. Existing ACTIVE membership:
    //    - Passing a stale expectedMembershipStart returns 409 MEMBERSHIP_SCHEDULE_CHANGED instead of silently substituting.
    //    - Omitting expectedMembershipStart remains backward compatible and anchors at existing expiry (expectedBackEnd).
    const staleScheduleRes = await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mBack.id,
        memberCode: mBack.memberCode,
        memberName: mBack.name,
        membershipStart: twoMonthsAgo,
        expectedMembershipStart: twoMonthsAgo,
      },
    );
    expect(staleScheduleRes.status).toBe(409);
    expect(staleScheduleRes.body.code).toBe('MEMBERSHIP_SCHEDULE_CHANGED');
    expect(staleScheduleRes.body.scheduledStart).toBe(expectedBackEnd);
    expect(staleScheduleRes.body.scheduledEnd).toBe(
      addDurationYmd(expectedBackEnd, 1, 'MONTHS'),
    );

    const queuedRes = await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mBack.id,
        memberCode: mBack.memberCode,
        memberName: mBack.name,
        membershipStart: twoMonthsAgo,
        expectedMembershipStart: expectedBackEnd,
      },
    );
    expect(queuedRes.status).toBe(201);
    expect(queuedRes.body.membershipStart.slice(0, 10)).toBe(expectedBackEnd);
    expect(queuedRes.body.membershipEnd.slice(0, 10)).toBe(
      addDurationYmd(expectedBackEnd, 1, 'MONTHS'),
    );
    const mBackAfterQueue = (await admin.get(`/api/v1/members/${mBack.id}`).expect(200)).body as {
      membershipExpiryDate: string | null;
      upcomingMemberships: Array<{ startDate: string; expiryDate: string; status: string }>;
    };
    expect(mBackAfterQueue.membershipExpiryDate?.slice(0, 10)).toBe(expectedBackEnd);
    expect(mBackAfterQueue.upcomingMemberships).toHaveLength(1);
    expect(mBackAfterQueue.upcomingMemberships[0].startDate.slice(0, 10)).toBe(expectedBackEnd);

    // 5. Multiple FIXED plans (including quantity > 1) chain sequentially from the single backdated start date.
    const mMulti = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Multi Plan Backdate Member', mobile: '+91 9866600003' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    const p1End = addDurationYmd(tenDaysAgo, 1, 'MONTHS');
    const p2End = addDurationYmd(p1End, 1, 'MONTHS');
    const p3End = addDurationYmd(p2End, 3, 'MONTHS');
    const multiRes = await issueWithQuote(
      [
        { catalogueItemId: monthly.catalogueItemId, quantity: 2 },
        { catalogueItemId: quarterly.catalogueItemId, quantity: 1 },
      ],
      {
        memberId: mMulti.id,
        memberCode: mMulti.memberCode,
        memberName: mMulti.name,
        membershipStart: tenDaysAgo,
      },
    );
    expect(multiRes.status).toBe(201);
    expect(multiRes.body.membershipStart.slice(0, 10)).toBe(tenDaysAgo);
    expect(multiRes.body.membershipEnd.slice(0, 10)).toBe(p3End);
    const mMultiHist = (
      await prisma.membershipHistory.findMany({
        where: { memberId: mMulti.id },
        orderBy: { startDate: 'asc' },
      })
    ).map((h) => [
      h.startDate?.toISOString().slice(0, 10),
      h.expiryDate?.toISOString().slice(0, 10),
      h.status,
    ]);
    expect(mMultiHist).toEqual([
      [tenDaysAgo, p1End, 'ACTIVE'],
      [p1End, p2End, 'UPCOMING'],
      [p2End, p3End, 'UPCOMING'],
    ]);

    // 6. Backdated already-EXPIRED membership on a new member: history row is EXPIRED,
    //    member snapshot shows EXPIRED with that plan and dates.
    const mExp = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Backdated Expired Member', mobile: '+91 9866600004' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    const expEnd = addDurationYmd(twoMonthsAgo, 1, 'MONTHS');
    const expRes = await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mExp.id,
        memberCode: mExp.memberCode,
        memberName: mExp.name,
        membershipStart: twoMonthsAgo,
      },
    );
    expect(expRes.status).toBe(201);
    expect(istDate(new Date(expRes.body.issuedAt as string))).toBe(today);
    expect(expRes.body.membershipStart.slice(0, 10)).toBe(twoMonthsAgo);
    expect(expRes.body.membershipEnd.slice(0, 10)).toBe(expEnd);
    const mExpDetail = (await admin.get(`/api/v1/members/${mExp.id}`).expect(200)).body as {
      status: string;
      membershipPlanId: string | null;
      membershipStartDate: string | null;
      membershipExpiryDate: string | null;
      history: Array<{ status: string }>;
    };
    expect(mExpDetail.status).toBe('EXPIRED');
    expect(mExpDetail.membershipPlanId).toBe(monthly.id);
    expect(mExpDetail.membershipStartDate?.slice(0, 10)).toBe(twoMonthsAgo);
    expect(mExpDetail.membershipExpiryDate?.slice(0, 10)).toBe(expEnd);
    expect(mExpDetail.history.map((h) => h.status)).toEqual(['EXPIRED']);

    // 7. Overlapping an existing EXPIRED period returns 409; exact half-open boundary succeeds.
    const overlapAttempt = await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mExp.id,
        memberCode: mExp.memberCode,
        memberName: mExp.name,
        membershipStart: addDurationYmd(twoMonthsAgo, 10, 'DAYS'),
      },
    );
    expect(overlapAttempt.status).toBe(409);

    // 8. Reissue of already-EXPIRED backdated receipt marks old EXPIRED row CANCELLED
    //    (zero duplicate EXPIRED rows) and applies the corrected start date with fresh issuedAt.
    const qReissue = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }] })
      .expect(200);
    const reissuedExp = await admin
      .post(`/api/v1/receipts/${expRes.body.id}/reissue`)
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: mExp.id,
        memberCode: mExp.memberCode,
        memberName: mExp.name,
        membershipPlanId: monthly.id,
        membershipType: monthly.name,
        membershipStart: tenDaysAgo,
        items: [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: qReissue.body.quoteHash,
        reason: 'Corrected joining date',
      })
      .expect(201);
    expect(istDate(new Date(reissuedExp.body.issuedAt as string))).toBe(today);
    expect(reissuedExp.body.membershipStart.slice(0, 10)).toBe(tenDaysAgo);
    expect(reissuedExp.body.membershipEnd.slice(0, 10)).toBe(
      addDurationYmd(tenDaysAgo, 1, 'MONTHS'),
    );
    const expHistAfterReissue = await prisma.membershipHistory.findMany({
      where: { memberId: mExp.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(expHistAfterReissue).toHaveLength(2);
    expect(expHistAfterReissue.map((h) => h.status)).toEqual(['CANCELLED', 'ACTIVE']);

    // Exact half-open boundary touching an EXPIRED period succeeds (zero overlap).
    const mBoundary = (
      await admin
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Half Open Boundary Member', mobile: '+91 9866600005' })
        .expect(201)
    ).body as { id: string; memberCode: string; name: string };
    await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mBoundary.id,
        memberCode: mBoundary.memberCode,
        memberName: mBoundary.name,
        membershipStart: twoMonthsAgo,
      },
    ).then((r) => expect(r.status).toBe(201));
    await issueWithQuote(
      [{ catalogueItemId: monthly.catalogueItemId, quantity: 1 }],
      {
        memberId: mBoundary.id,
        memberCode: mBoundary.memberCode,
        memberName: mBoundary.name,
        membershipStart: expEnd,
      },
    ).then((r) => expect(r.status).toBe(201));

    // 9. Product-only and custom-only receipts with membership dates MUST NOT store dates or create history.
    const beforeNonPlanHist = await prisma.membershipHistory.count({
      where: { memberId: mExp.id },
    });
    const prodWithDates = await issueWithQuote(
      [{ catalogueItemId: cap.id, quantity: 1 }],
      {
        memberId: mExp.id,
        memberCode: mExp.memberCode,
        memberName: mExp.name,
        membershipStart: tenDaysAgo,
        membershipEnd: addDurationYmd(tenDaysAgo, 1, 'MONTHS'),
      },
    );
    expect(prodWithDates.status).toBe(201);
    expect(prodWithDates.body.membershipStart).toBeNull();
    expect(prodWithDates.body.membershipEnd).toBeNull();

    const customWithDates = await issueWithQuote(
      [{ customName: 'Locker Rental', unitPrice: '300', quantity: 1 }],
      {
        memberId: mExp.id,
        memberCode: mExp.memberCode,
        memberName: mExp.name,
        membershipStart: tenDaysAgo,
        membershipEnd: addDurationYmd(tenDaysAgo, 1, 'MONTHS'),
      },
    );
    expect(customWithDates.status).toBe(201);
    expect(customWithDates.body.membershipStart).toBeNull();
    expect(customWithDates.body.membershipEnd).toBeNull();
    expect(
      await prisma.membershipHistory.count({ where: { memberId: mExp.id } }),
    ).toBe(beforeNonPlanHist);
  });
});
