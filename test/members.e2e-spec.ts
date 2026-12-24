import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaService } from '../src/database/prisma.service.js';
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
        name: { in: ['Water Bottle E2E', 'Gym Cap E2E', 'Gym T-shirt E2E'] },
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

    const filtered = await admin
      .get(`/api/v1/members?membershipPlanId=${monthly.id}&status=ACTIVE&q=998877`)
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

    // Admin configures PT price per section = ₹650
    await admin
      .patch(`/api/v1/plans/${pt.id}`)
      .set(CSRF)
      .send({ price: '650', active: true })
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
        .patch(`/api/v1/plans/${pt.id}`)
        .set(CSRF)
        .send({ price: '800' })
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
      await prisma.catalogueItem.update({
        where: { id: pt.catalogueItemId },
        data: { price: pt.price },
      });
      await prisma.membershipPlan.update({
        where: { id: pt.id },
        data: { price: pt.price },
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

    // Admin configures PT price per section = ₹650 for section-based billing tests.
    await admin
      .patch(`/api/v1/plans/${pt.id}`)
      .set(CSRF)
      .send({ price: '650', active: true })
      .expect(200);

    // Staff cannot configure or modify the PT rate.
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

    // Legacy Indian number saved without "+" normalizes to "+91 9876543210"
    const legacyIn = (
      await staff
        .post('/api/v1/billing/members')
        .set(CSRF)
        .send({ name: 'Intl Indian Member', mobile: '9876543210' })
        .expect(201)
    ).body as { id: string; mobile: string };
    expect(legacyIn.mobile).toBe('+91 9876543210');

    // Duplicate check matches "+91 9876543210" and compact "+919876543210"
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Intl Indian Member', mobile: '+91 9876543210' })
      .expect(409);
    await staff
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Intl Indian Member', mobile: '+919876543210' })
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
});
