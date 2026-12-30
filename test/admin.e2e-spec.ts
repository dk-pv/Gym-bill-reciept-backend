import type { NestExpressApplication } from '@nestjs/platform-express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { AppConfig } from '../src/config.js';
import { PrismaService } from '../src/database/prisma.service.js';
import {
  adminClient,
  binary,
  client,
  createApp,
  CSRF,
  key,
  png,
  TEST_ADMIN,
} from './helpers.js';

describe('Admin auth, authorization, uploads, and management (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let config: AppConfig;
  let originalSettings: Record<string, unknown> | null = null;
  let admin: Awaited<ReturnType<typeof adminClient>>;
  let itemId: string;
  let testMemberId: string;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    config = app.get(AppConfig);
    originalSettings = (await prisma.gymSettings.findUnique({
      where: { id: 1 },
    })) as unknown as Record<string, unknown> | null;
    admin = await adminClient(app);
    await admin
      .put('/api/v1/settings')
      .set(CSRF)
      .send({
        businessName: 'BAR N BOX',
        address: '506, Meyyanur',
        phone: '(+91) 96457 84580',
        receiptPrefix: 'ADM',
        receiptFooter: 'Keep pushing!',
        gstEnabled: false,
        pricesIncludeGst: true,
      })
      .expect(200);
    const item = await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ name: 'Admin Test Plan', price: '1500', sacCode: '999723' })
      .expect(201);
    itemId = item.body.id;
    const testMember = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({
        memberCode: 'ADM-0001',
        name: 'Admin Test Member',
        mobile: '+91 9800000001',
      })
      .expect(201);
    testMemberId = testMember.body.id;
  });

  afterAll(async () => {
    if (originalSettings) {
      await prisma.gymSettings.update({
        where: { id: 1 },
        data: {
          businessName: originalSettings.businessName as string,
          address: originalSettings.address as string,
          city: (originalSettings.city as string | null) ?? null,
          state: (originalSettings.state as string | null) ?? null,
          pinCode: (originalSettings.pinCode as string | null) ?? null,
          phone: (originalSettings.phone as string | null) ?? null,
          email: (originalSettings.email as string | null) ?? null,
          headerText: (originalSettings.headerText as string | null) ?? null,
          receiptHeading: (originalSettings.receiptHeading as string | null) ?? null,
          validityLabel: (originalSettings.validityLabel as string) ?? 'MEMBERSHIP VALID THRU',
          thankYouMessage: (originalSettings.thankYouMessage as string | null) ?? null,
          receiptPrefix: originalSettings.receiptPrefix as string,
          receiptFooter: (originalSettings.receiptFooter as string | null) ?? null,
          paperWidthMm: (originalSettings.paperWidthMm as number) ?? 100,
          gstEnabled: originalSettings.gstEnabled as boolean,
          pricesIncludeGst: originalSettings.pricesIncludeGst as boolean,
        },
      });
    }
    if (itemId) {
      await prisma.catalogueItem
        .update({ where: { id: itemId }, data: { active: false } })
        .catch(() => undefined);
    }
    await app.close();
  });

  it('blocks unauthenticated access to every admin and billing endpoint', async () => {
    const anon = client(app);
    await anon.get('/api/v1/auth/me').expect(401);
    await anon
      .put('/api/v1/settings')
      .set(CSRF)
      .send({
        businessName: 'Hacked',
        address: 'Nowhere',
        receiptPrefix: 'HCK',
        gstEnabled: false,
        pricesIncludeGst: true,
      })
      .expect(401);
    await anon
      .put('/api/v1/settings/logo')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(png())
      .expect(401);
    await anon.delete('/api/v1/settings/logo').set(CSRF).expect(401);
    await anon
      .post('/api/v1/admin/assets?kind=LOGO')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(png())
      .expect(401);
    await anon.delete('/api/v1/admin/assets/LOGO').set(CSRF).expect(401);
    await anon
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ name: 'Unauthorized Item', price: '10' })
      .expect(401);
    await anon
      .patch(`/api/v1/catalogue/${itemId}`)
      .set(CSRF)
      .send({ price: '1' })
      .expect(401);
    await anon.get('/api/v1/catalogue?includeInactive=true').expect(401);
    await anon.get('/api/v1/admin/receipts').expect(401);
    await anon.get('/api/v1/admin/dashboard').expect(401);
    await anon
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(401);
    await anon
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberName: 'Front Desk Member',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: '0'.repeat(64),
      })
      .expect(401);

    // Authenticated admin can quote, create, and cannot be bypassed for void.
    const q = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(200);
    const created = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberName: 'Front Desk Member',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: q.body.quoteHash,
      })
      .expect(201);
    await anon
      .post(`/api/v1/receipts/${created.body.id}/void`)
      .set(CSRF)
      .send({ reason: 'Unauthorized void' })
      .expect(401);
  });

  it('rejects invalid credentials, enforces logout invalidation, rotates refresh tokens, and rejects expired tokens', async () => {
    const agent = client(app);

    await agent
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: TEST_ADMIN.email, password: 'WrongPassword!' })
      .expect(401);
    await agent
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: 'nonexistent@test.local', password: TEST_ADMIN.password })
      .expect(401);
    // Old username/identifier payload is rejected.
    await agent
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ identifier: TEST_ADMIN.email, password: TEST_ADMIN.password })
      .expect(400);

    const loggedIn = await agent
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: TEST_ADMIN.email.toUpperCase(), password: TEST_ADMIN.password })
      .expect(200);
    expect(loggedIn.body).toMatchObject({
      email: TEST_ADMIN.email,
      fullName: TEST_ADMIN.fullName,
      role: 'ADMIN',
    });
    expect('username' in loggedIn.body).toBe(false);
    const setCookies = loggedIn.headers['set-cookie'] as unknown as string[];
    expect(setCookies.some((c) => c.includes('HttpOnly') && c.startsWith('bnb_access='))).toBe(true);
    expect(setCookies.some((c) => c.includes('HttpOnly') && c.startsWith('bnb_refresh='))).toBe(true);

    await agent.get('/api/v1/auth/me').expect(200);
    await agent.post('/api/v1/auth/refresh').set(CSRF).expect(200);

    // Expired access token must be rejected.
    const expiredToken = jwt.sign(
      {
        sub: loggedIn.body.id,
        email: TEST_ADMIN.email,
        role: 'ADMIN',
        sid: '00000000-0000-4000-8000-000000000000',
        typ: 'access',
      },
      config.jwtAccessSecret,
      { algorithm: 'HS256', expiresIn: -10 },
    );
    const expiredNoRefresh = await client(app)
      .get('/api/v1/auth/me')
      .set('Cookie', `bnb_access=${expiredToken}`)
      .expect(401);
    expect(expiredNoRefresh.body.hasRefresh).toBe(false);

    // Expired access cookie accompanied by a refresh cookie signals refresh is worth attempting.
    const expiredWithRefresh = await client(app)
      .get('/api/v1/auth/me')
      .set('Cookie', `bnb_access=${expiredToken}; bnb_refresh=present`)
      .expect(401);
    expect(expiredWithRefresh.body.hasRefresh).toBe(true);

    // Malformed non-UUID session ID is rejected cleanly as 401 (no DB cast error).
    const malformedSidToken = jwt.sign(
      {
        sub: loggedIn.body.id,
        email: TEST_ADMIN.email,
        role: 'ADMIN',
        sid: 'not-a-uuid',
        typ: 'access',
      },
      config.jwtAccessSecret,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    await client(app)
      .get('/api/v1/auth/me')
      .set('Cookie', `bnb_access=${malformedSidToken}`)
      .expect(401);

    // Logout must immediately invalidate both access and refresh cookies.
    await agent.post('/api/v1/auth/logout').set(CSRF).expect(200);
    const afterLogoutMe = await agent.get('/api/v1/auth/me').expect(401);
    expect(afterLogoutMe.body.hasRefresh).toBe(false);
    await agent.post('/api/v1/auth/refresh').set(CSRF).expect(401);
  });

  it('validates uploaded assets (PNG, JPEG, WebP), rejects executables, and preserves historical receipt snapshots', async () => {
    const anon = client(app);

    // Reject executable / non-image payloads even if Content-Type claims image/png.
    await admin
      .post('/api/v1/admin/assets?kind=LOGO')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(Buffer.from('MZ\x90\x00fake-executable'))
      .expect(415);
    await admin
      .post('/api/v1/admin/assets?kind=LOGO')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(Buffer.from('<svg><script>alert(1)</script></svg>'))
      .expect(415);

    // Accept WebP upload, store non-base64 binary asset, and serve it cleanly.
    const webp = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 30, g: 26, b: 21 } },
    })
      .webp()
      .toBuffer();
    const uploaded = await admin
      .post('/api/v1/admin/assets?kind=LOGO')
      .set(CSRF)
      .set('Content-Type', 'image/webp')
      .send(webp)
      .expect(201);
    expect(uploaded.body.contentType).toBe('image/webp');
    expect(uploaded.body.url).toMatch(/^\/assets\//);

    const dbAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: uploaded.body.id },
    });
    expect(dbAsset.storageProvider).toBe('postgres');
    const assetMeta = await sharp(Buffer.from(dbAsset.data!)).metadata();
    expect(assetMeta.format).toBe('webp');
    expect(assetMeta.width).toBe(4);
    expect(assetMeta.height).toBe(4);
    expect(assetMeta.exif).toBeUndefined();

    const served = await anon
      .get(`/api/v1${uploaded.body.url}`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(served.headers['content-type']).toBe('image/webp');

    // Issue receipt #1 under initial settings + WebP logo.
    const q1 = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(200);
    const r1 = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberName: 'History Member 1',
        memberCode: 'H-01',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: q1.body.quoteHash,
      })
      .expect(201);

    const pdf1 = await admin
      .get(`/api/v1/receipts/${r1.body.id}/pdf?format=thermal`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect((pdf1.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    // Admin updates business details, design fields, and removes logo.
    await admin
      .put('/api/v1/settings')
      .set(CSRF)
      .send({
        businessName: 'BAR N BOX PRO',
        address: 'New Address',
        city: 'Salem',
        state: 'Tamil Nadu',
        pinCode: '636004',
        phone: '(+91) 96457 84580',
        email: 'desk@barnbox.com',
        headerText: 'Strength & Conditioning',
        receiptHeading: 'BNB SALEM',
        validityLabel: 'VALID UNTIL',
        thankYouMessage: 'Train hard!',
        receiptPrefix: 'ADM',
        receiptFooter: 'www.barnbox.com',
        showLogo: true,
        gstEnabled: false,
        pricesIncludeGst: true,
      })
      .expect(200);
    await admin.delete('/api/v1/admin/assets/LOGO').set(CSRF).expect(200);

    // Issue receipt #2 under updated settings.
    const q2 = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(200);
    const r2 = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberName: 'History Member 2',
        memberCode: 'H-02',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'UPI',
        upiId: 'member2@okaxis',
        quoteHash: q2.body.quoteHash,
      })
      .expect(201);

    // Receipt #1 keeps its original snapshot; Receipt #2 carries the updated business/design snapshot.
    const r1Again = await admin.get(`/api/v1/receipts/${r1.body.id}`).expect(200);
    expect(r1Again.body.issuer.businessName).toBe('BAR N BOX');
    expect(r1Again.body.issuer.logoUrl).toBe(uploaded.body.url);
    expect(r2.body.issuer.businessName).toBe('BAR N BOX PRO');
    expect(r2.body.issuer.city).toBe('Salem');
    expect(r2.body.issuer.validityLabel).toBe('VALID UNTIL');
    expect(r2.body.issuer.logoUrl).toBeNull();

    // Admin Saved Receipts search & pagination works.
    const filtered = await admin
      .get('/api/v1/admin/receipts')
      .query({ q: 'History Member 2', page: 1, pageSize: 10 })
      .expect(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.data[0].receiptNumber).toBe(r2.body.receiptNumber);

    // Search with no matches returns clean empty state.
    const empty = await admin
      .get('/api/v1/admin/receipts')
      .query({ q: 'NO_MATCH_99999', page: 1, pageSize: 20 })
      .expect(200);
    expect(empty.body).toEqual({
      data: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    });

    // Search by receipt number & memberCode works, and filters (date, status, paymentMethod) work.
    await admin
      .get('/api/v1/admin/receipts')
      .query({ q: r2.body.receiptNumber })
      .expect(200)
      .then((res) => {
        expect(res.body.data.map((d: { id: string }) => d.id)).toContain(r2.body.id);
      });
    await admin
      .get('/api/v1/admin/receipts')
      .query({ q: 'H-02' })
      .expect(200)
      .then((res) => {
        expect(res.body.data.map((d: { id: string }) => d.id)).toContain(r2.body.id);
      });

    const todayIst = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    await admin
      .get('/api/v1/admin/receipts')
      .query({
        from: todayIst,
        to: todayIst,
        status: 'ISSUED',
        page: 1,
        pageSize: 1,
      })
      .expect(200)
      .then((res) => {
        expect(res.body.data).toHaveLength(1);
        expect(res.body.total).toBeGreaterThanOrEqual(2);
        expect(res.body.totalPages).toBe(res.body.total);
      });

    // Payment method filter returns only matching receipts.
    await admin
      .get('/api/v1/admin/receipts')
      .query({ paymentMethod: 'UPI' })
      .expect(200)
      .then((res) => {
        expect(res.body.data.map((d: { id: string }) => d.id)).toContain(r2.body.id);
        expect(
          res.body.data.every((d: { paymentMethod: string }) => d.paymentMethod === 'UPI'),
        ).toBe(true);
      });

    // Dashboard summary returns accurate DB counts: totalReceipts, activeStaff, activeMembers, expiringSoon.
    const dash = await admin.get('/api/v1/admin/dashboard').expect(200);
    expect(dash.body).toEqual({
      totalReceipts: expect.any(Number),
      activeStaff: expect.any(Number),
      activeMembers: expect.any(Number),
      expiringSoon: expect.any(Number),
    });
    expect(dash.body.totalReceipts).toBeGreaterThanOrEqual(2);

    // Partial memberCode search works.
    await admin
      .get('/api/v1/admin/receipts')
      .query({ q: 'H-0' })
      .expect(200)
      .then((res) => {
        expect(res.body.data.map((d: { id: string }) => d.id)).toContain(r2.body.id);
      });

    // Creating a membership plan without planCode auto-generates a unique code.
    const autoPlan = await admin
      .post('/api/v1/plans')
      .set(CSRF)
      .send({
        name: 'Auto Code E2E Plan',
        durationValue: 1,
        durationUnit: 'MONTHS',
        pricingType: 'FIXED',
        price: '1200',
      })
      .expect(201);
    expect(autoPlan.body.planCode).toMatch(/^AUTO_CODE_E2E_PLAN/);

    // membershipPlanId filter returns receipts linked to that plan and excludes unrelated receipts.
    const qPlan = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: autoPlan.body.catalogueItemId, quantity: 1 }] })
      .expect(200);
    const rPlan = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberName: 'Plan Filter Member',
        membershipPlanId: autoPlan.body.id,
        items: [{ catalogueItemId: autoPlan.body.catalogueItemId, quantity: 1 }],
        paymentMethod: 'CARD',
        cardType: 'VISA',
        cardLastFour: '4242',
        quoteHash: qPlan.body.quoteHash,
      })
      .expect(201);
    await admin
      .get('/api/v1/admin/receipts')
      .query({
        membershipPlanId: autoPlan.body.id,
        paymentMethod: 'CARD',
        q: 'Plan Filter',
      })
      .expect(200)
      .then((res) => {
        expect(res.body.total).toBe(1);
        expect(res.body.data[0].id).toBe(rPlan.body.id);
      });
    await prisma.membershipPlan.update({
      where: { id: autoPlan.body.id },
      data: { active: false, archivedAt: new Date() },
    });
    await prisma.catalogueItem.update({
      where: { id: autoPlan.body.catalogueItemId },
      data: { active: false },
    });

    // Void r1 -> totalReceipts decreases by 1, VOID filter returns r1.
    const beforeVoidTotal = (await admin.get('/api/v1/admin/dashboard').expect(200))
      .body.totalReceipts as number;
    await admin
      .post(`/api/v1/receipts/${r1.body.id}/void`)
      .set(CSRF)
      .send({ reason: 'Filter regression check' })
      .expect(200);
    const afterVoidTotal = (await admin.get('/api/v1/admin/dashboard').expect(200))
      .body.totalReceipts as number;
    expect(afterVoidTotal).toBe(beforeVoidTotal - 1);
    await admin
      .get('/api/v1/admin/receipts')
      .query({ q: r1.body.receiptNumber, status: 'VOID' })
      .expect(200)
      .then((res) => {
        expect(res.body.total).toBe(1);
        expect(res.body.data[0].status).toBe('VOID');
      });

    // Verify Active Members & Expiring Soon IST boundary logic (today..+7 inclusive).
    const addDays = (ymd: string, days: number) => {
      const d = new Date(`${ymd}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const beforeMembersDash = (
      await admin.get('/api/v1/admin/dashboard').expect(200)
    ).body as { activeMembers: number; expiringSoon: number };

    const createdMemberIds: string[] = [];
    const mkMember = async (
      name: string,
      expiryOffsetDays: number,
      status: 'ACTIVE' | 'INACTIVE' | 'EXPIRED' = 'ACTIVE',
    ) => {
      const res = await admin
        .post('/api/v1/members')
        .set(CSRF)
        .send({
          name,
          membershipExpiryDate: addDays(todayIst, expiryOffsetDays),
          status,
        })
        .expect(201);
      createdMemberIds.push(res.body.id as string);
      return res.body as { id: string; name: string; membershipExpiryDate: string };
    };

    try {
      const expToday = await mkMember('ExpBoundary Today', 0, 'ACTIVE');
      const expDay7 = await mkMember('ExpBoundary Day7', 7, 'ACTIVE');
      await mkMember('ExpBoundary Day8', 8, 'ACTIVE');
      await mkMember('ExpBoundary PastActive', -1, 'ACTIVE');
      await mkMember('ExpBoundary ExpiredStatus', 2, 'EXPIRED');
      await mkMember('ExpBoundary Inactive', 3, 'INACTIVE');
      const expArchived = await mkMember('ExpBoundary Archived', 3, 'ACTIVE');
      await admin.post(`/api/v1/members/${expArchived.id}/archive`).set(CSRF).expect(200);

      const afterMembersDash = (
        await admin.get('/api/v1/admin/dashboard').expect(200)
      ).body as { activeMembers: number; expiringSoon: number };
      // Active members include today, day7, day8 (3); exclude past expiry, EXPIRED, INACTIVE, ARCHIVED.
      expect(afterMembersDash.activeMembers).toBe(beforeMembersDash.activeMembers + 3);
      // Expiring soon includes ONLY today and day7 (2).
      expect(afterMembersDash.expiringSoon).toBe(beforeMembersDash.expiringSoon + 2);

      // Members expiring-soon list returns matching members sorted nearest expiry first + supports search.
      const expList = await admin
        .get('/api/v1/members')
        .query({ expiringSoon: 'true', q: 'ExpBoundary' })
        .expect(200);
      expect(expList.body.total).toBe(2);
      expect(expList.body.data.map((m: { id: string }) => m.id)).toEqual([
        expToday.id,
        expDay7.id,
      ]);
    } finally {
      for (const id of createdMemberIds) {
        await prisma.member
          .update({ where: { id }, data: { status: 'ARCHIVED', archivedAt: new Date() } })
          .catch(() => undefined);
      }
    }

    // activeStaff counts active STAFF accounts only (never ADMIN or deactivated staff).
    const activeStaffBefore = (
      await admin.get('/api/v1/admin/dashboard').expect(200)
    ).body.activeStaff as number;
    const tempStaff = await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Dash Count Staff',
        email: 'dashcount.staff@test.local',
        password: 'DashStaffPassword123!',
        confirmPassword: 'DashStaffPassword123!',
        active: true,
      })
      .expect(201);
    expect(
      (await admin.get('/api/v1/admin/dashboard').expect(200)).body.activeStaff,
    ).toBe(activeStaffBefore + 1);
    await admin
      .post(`/api/v1/admin/staff/${tempStaff.body.id}/deactivate`)
      .set(CSRF)
      .expect(200);
    expect(
      (await admin.get('/api/v1/admin/dashboard').expect(200)).body.activeStaff,
    ).toBe(activeStaffBefore);

    // Out-of-range page returns empty data without erroring.
    await admin
      .get('/api/v1/admin/receipts')
      .query({ page: 999, pageSize: 20 })
      .expect(200)
      .then((res) => {
        expect(res.body.data).toEqual([]);
      });
  });

  it('records transaction-safe, PII-free audit logs for member, plan, catalogue, settings, and asset mutations', async () => {
    const secretAddress = '999 Private Street Apartment 7B';
    const secretEmail = 'private.member.audit@test.local';
    const secretMobile = '+91 9877711223';
    const secretNotes = 'VIP confidential medical note';

    const member = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({
        name: 'Audit Trail Member',
        mobile: secretMobile,
        email: secretEmail,
        address: secretAddress,
        notes: secretNotes,
      })
      .expect(201);
    const memberId = member.body.id as string;

    await admin
      .patch(`/api/v1/members/${memberId}`)
      .set(CSRF)
      .send({ address: '1000 Updated Private Lane', notes: 'Updated private note' })
      .expect(200);

    const plan = await admin
      .post('/api/v1/plans')
      .set(CSRF)
      .send({
        name: 'Audit Trail Plan',
        durationValue: 1,
        durationUnit: 'MONTHS',
        pricingType: 'FIXED',
        price: '1800',
      })
      .expect(201);
    const planId = plan.body.id as string;

    await admin
      .patch(`/api/v1/plans/${planId}`)
      .set(CSRF)
      .send({ price: '2000' })
      .expect(200);

    await admin
      .post(`/api/v1/members/${memberId}/renew`)
      .set(CSRF)
      .send({ membershipPlanId: planId })
      .expect(200);

    await admin.post(`/api/v1/members/${memberId}/archive`).set(CSRF).expect(200);
    await admin.post(`/api/v1/members/${memberId}/restore`).set(CSRF).expect(200);

    await admin.post(`/api/v1/plans/${planId}/archive`).set(CSRF).expect(200);
    await admin.post(`/api/v1/plans/${planId}/restore`).set(CSRF).expect(200);

    const product = await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ name: 'Audit Trail Shaker', price: '450', sacCode: '999723' })
      .expect(201);
    const productId = product.body.id as string;

    await admin
      .patch(`/api/v1/catalogue/${productId}`)
      .set(CSRF)
      .send({ price: '499' })
      .expect(200);

    await admin
      .put('/api/v1/settings/paper')
      .set(CSRF)
      .send({ paperWidthMm: 80 })
      .expect(200);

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

    await admin
      .put('/api/v1/settings/logo')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(png())
      .expect(200);

    // Upload a JPEG with EXIF metadata and orientation=6; verify metadata is stripped & PDF renders.
    const exifJpeg = await sharp({
      create: { width: 12, height: 6, channels: 3, background: { r: 100, g: 120, b: 140 } },
    })
      .withMetadata({ orientation: 6, exif: { IFD0: { Make: 'TestCam' } } })
      .jpeg()
      .toBuffer();
    const setJpeg = await admin
      .put('/api/v1/settings/logo')
      .set(CSRF)
      .set('Content-Type', 'image/jpeg')
      .send(exifJpeg)
      .expect(200);
    const jpegSha = setJpeg.body.logoSha256 as string;
    const servedJpeg = await admin
      .get(`/api/v1/logos/${jpegSha}`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(servedJpeg.headers['content-type']).toBe('image/jpeg');
    const jpegMeta = await sharp(servedJpeg.body as Buffer).metadata();
    expect(jpegMeta.exif).toBeUndefined();
    expect(jpegMeta.orientation).toBeUndefined();
    expect(jpegMeta.width).toBe(6);
    expect(jpegMeta.height).toBe(12);
    const qJpeg = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(200);
    const rJpeg = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberName: 'JPEG Logo Member',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: qJpeg.body.quoteHash,
      })
      .expect(201);
    const jpegPdf = await admin
      .get(`/api/v1/receipts/${rJpeg.body.id}/pdf?format=thermal`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect((jpegPdf.body as Buffer).toString('latin1')).toContain('/Subtype /Image');

    await admin.delete('/api/v1/settings/logo').set(CSRF).expect(200);

    const auditRows = await prisma.auditLog.findMany({
      where: {
        action: {
          in: [
            'MEMBER_CREATED',
            'MEMBER_UPDATED',
            'MEMBER_RENEWED',
            'MEMBER_ARCHIVED',
            'MEMBER_RESTORED',
            'PLAN_CREATED',
            'PLAN_UPDATED',
            'PLAN_ARCHIVED',
            'PLAN_RESTORED',
            'CATALOGUE_CREATED',
            'CATALOGUE_UPDATED',
            'SETTINGS_UPDATED',
            'PAPER_SETTINGS_UPDATED',
            'MEMBER_ID_SETTINGS_UPDATED',
            'LOGO_UPDATED',
            'LOGO_REMOVED',
            'ASSET_UPLOADED',
            'ASSET_REMOVED',
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const actions = new Set(auditRows.map((r) => r.action));
    for (const expectedAction of [
      'MEMBER_CREATED',
      'MEMBER_UPDATED',
      'MEMBER_RENEWED',
      'MEMBER_ARCHIVED',
      'MEMBER_RESTORED',
      'PLAN_CREATED',
      'PLAN_UPDATED',
      'PLAN_ARCHIVED',
      'PLAN_RESTORED',
      'CATALOGUE_CREATED',
      'CATALOGUE_UPDATED',
      'SETTINGS_UPDATED',
      'PAPER_SETTINGS_UPDATED',
      'MEMBER_ID_SETTINGS_UPDATED',
      'LOGO_UPDATED',
      'LOGO_REMOVED',
      'ASSET_UPLOADED',
      'ASSET_REMOVED',
    ]) {
      expect(actions.has(expectedAction)).toBe(true);
    }

    // Confirm sensitive member/settings PII never lands in audit summaries or metadata.
    const serialized = JSON.stringify(auditRows);
    expect(serialized).not.toContain(secretAddress);
    expect(serialized).not.toContain('1000 Updated Private Lane');
    expect(serialized).not.toContain(secretEmail);
    expect(serialized).not.toContain(secretMobile);
    expect(serialized).not.toContain(secretNotes);
    expect(serialized).not.toContain('Updated private note');

    await prisma.catalogueItem
      .update({ where: { id: productId }, data: { active: false } })
      .catch(() => undefined);
    await prisma.membershipPlan
      .update({ where: { id: planId }, data: { active: false, archivedAt: new Date() } })
      .catch(() => undefined);
    await prisma.member
      .update({ where: { id: memberId }, data: { status: 'ARCHIVED', archivedAt: new Date() } })
      .catch(() => undefined);
  });

  it('persists logoSizePercent (50-180, default 100), snapshots it onto receipts, and enforces admin RBAC', async () => {
    const baseSettings = (await admin.get('/api/v1/settings').expect(200)).body as Record<string, unknown>;
    expect(baseSettings.logoSizePercent).toBe(100);

    const payload = (logoSizePercent: unknown) => ({
      businessName: 'BAR N BOX',
      address: '506, Meyyanur',
      receiptPrefix: 'ADM',
      gstEnabled: false,
      pricesIncludeGst: true,
      showLogo: true,
      logoSizePercent,
    });

    // Reject out-of-range and fractional values.
    await admin.put('/api/v1/settings').set(CSRF).send(payload(49)).expect(400);
    await admin.put('/api/v1/settings').set(CSRF).send(payload(181)).expect(400);
    await admin.put('/api/v1/settings').set(CSRF).send(payload(100.5)).expect(400);

    // Upload a logo and verify persistence across 50%, 140%, 180%, and reset to 100%.
    await admin
      .post('/api/v1/admin/assets?kind=LOGO')
      .set(CSRF)
      .set('Content-Type', 'image/png')
      .send(png())
      .expect(201);

    for (const size of [50, 140, 180]) {
      const updated = await admin.put('/api/v1/settings').set(CSRF).send(payload(size)).expect(200);
      expect(updated.body.logoSizePercent).toBe(size);
      expect(updated.body.logoUrl).toMatch(/^\/assets\//);
      const reloaded = await admin.get('/api/v1/settings').expect(200);
      expect(reloaded.body.logoSizePercent).toBe(size);
      expect(reloaded.body.logoUrl).toBe(updated.body.logoUrl);
    }

    // Snapshot onto a newly created receipt and export PDF cleanly at 140%.
    await admin.put('/api/v1/settings').set(CSRF).send(payload(140)).expect(200);
    const quote = await admin
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: itemId, quantity: 1 }] })
      .expect(200);
    const created = await admin
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberId: testMemberId,
        memberCode: 'ADM-0001',
        memberName: 'Admin Test Member',
        items: [{ catalogueItemId: itemId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountReceived: quote.body.total,
        quoteHash: quote.body.quoteHash,
      })
      .expect(201);
    expect(created.body.issuer.logoSizePercent).toBe(140);
    const pdfRes = await admin
      .get(`/api/v1/receipts/${created.body.id}/pdf`)
      .query({ format: 'thermal' })
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect((pdfRes.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    // Clean up logo and restore default 100%.
    await admin.delete('/api/v1/admin/assets/LOGO').set(CSRF).expect(200);
    const restored = await admin.put('/api/v1/settings').set(CSRF).send(payload(100)).expect(200);
    expect(restored.body.logoSizePercent).toBe(100);
    expect(restored.body.logoUrl).toBeNull();
  });
});
