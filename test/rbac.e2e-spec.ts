import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaService } from '../src/database/prisma.service.js';
import {
  adminClient,
  binary,
  client,
  createApp,
  CSRF,
  key,
  TEST_ADMIN,
} from './helpers.js';

describe('Admin & Staff RBAC, Staff Management, Creator Tracking & Audit (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let originalSettings: Record<string, unknown> | null = null;
  let admin: Awaited<ReturnType<typeof adminClient>>;
  let productId: string;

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
        address: '506, Meyyanur',
        phone: '+91 96457 84580',
        receiptPrefix: 'RB',
        gstEnabled: false,
        pricesIncludeGst: true,
      })
      .expect(200);
    await admin
      .put('/api/v1/settings/member-id')
      .set(CSRF)
      .send({
        memberIdPrefix: 'RBM',
        memberIdSeparator: '-',
        memberIdDigits: 4,
        memberIdStartNumber: 1,
        memberIdYearMode: 'NONE',
      })
      .expect(200);
    const product = await admin
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ name: 'RBAC Bottle', price: '250', sacCode: '999723' })
      .expect(201);
    productId = product.body.id;
  });

  afterAll(async () => {
    // Restore settings & deactivate test item so sibling E2E suites stay order-independent.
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
    if (productId) {
      await prisma.catalogueItem
        .update({ where: { id: productId }, data: { active: false } })
        .catch(() => undefined);
    }
    await app.close();
  });

  const issueFor = async (agent: ReturnType<typeof client>, memberName: string) => {
    const q = await agent
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: productId, quantity: 1 }] })
      .expect(200);
    return agent
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberName,
        items: [{ catalogueItemId: productId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: q.body.quoteHash,
      })
      .expect(201);
  };

  it('enforces staff creation, privilege escalation blocks, RBAC matrix, and creator scoping', async () => {
    // 1. Admin cannot create staff with a role field or mismatched passwords.
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Hack Staff',
        username: 'hackstaff',
        password: 'StaffPassword123!',
        confirmPassword: 'StaffPassword123!',
        role: 'ADMIN',
      })
      .expect(400);

    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Mismatch Staff',
        username: 'mismatch',
        password: 'StaffPassword123!',
        confirmPassword: 'OtherPassword123!',
      })
      .expect(400);

    // 2. Admin creates two STAFF accounts (no passwordHash leaked).
    const s1Res = await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Arjun Desk',
        username: 'arjun.staff',
        mobile: '+91 9876500001',
        password: 'ArjunPassword123!',
        confirmPassword: 'ArjunPassword123!',
        active: true,
      })
      .expect(201);
    expect(s1Res.body.role).toBe('STAFF');
    expect(s1Res.body.fullName).toBe('Arjun Desk');
    expect(s1Res.body.mobile).toBe('+91 9876500001');
    expect('passwordHash' in s1Res.body).toBe(false);

    // Duplicate username rejected.
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Duplicate Arjun',
        username: 'arjun.staff',
        password: 'ArjunPassword123!',
        confirmPassword: 'ArjunPassword123!',
      })
      .expect(409);

    const s2Res = await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Priya Desk',
        username: 'priya.staff',
        mobile: '+971 501234567',
        password: 'PriyaPassword123!',
        confirmPassword: 'PriyaPassword123!',
        active: true,
      })
      .expect(201);

    // 3. Invalid login never reveals username existence.
    const anon = client(app);
    const wrongPass = await anon
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ identifier: 'arjun.staff', password: 'WrongPassword!' })
      .expect(401);
    const unknownUser = await anon
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ identifier: 'nobody.here', password: 'WrongPassword!' })
      .expect(401);
    expect(wrongPass.body.message).toBe('Invalid username or password.');
    expect(unknownUser.body.message).toBe('Invalid username or password.');

    // 4. Both staff log in and verify /auth/me.
    const staff1 = client(app);
    const login1 = await staff1
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ identifier: 'arjun.staff', password: 'ArjunPassword123!' })
      .expect(200);
    expect(login1.body.role).toBe('STAFF');
    expect(login1.body.lastLoginAt).toBeTruthy();
    expect('passwordHash' in login1.body).toBe(false);

    const staff2 = client(app);
    await staff2
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ identifier: 'priya.staff', password: 'PriyaPassword123!' })
      .expect(200);

    expect((await staff1.get('/api/v1/auth/me').expect(200)).body.role).toBe('STAFF');

    // 5. STAFF allowed billing endpoints & blocked (403) from ALL admin endpoints.
    await staff1.get('/api/v1/settings').expect(200);
    await staff1.get('/api/v1/catalogue').expect(200);
    await staff1.get('/api/v1/plans').expect(200);
    await staff1.get('/api/v1/staff/dashboard').expect(200);
    await staff1.get('/api/v1/billing/members?q=ab').expect(200);
    await staff1
      .post('/api/v1/billing/members')
      .set(CSRF)
      .send({ name: 'Staff Registered Member', mobile: '+91 9876543210' })
      .expect(201);

    await staff1.get('/api/v1/admin/dashboard').expect(403);
    await staff1.get('/api/v1/admin/receipts').expect(403);
    await staff1.get('/api/v1/admin/staff').expect(403);
    await staff1.get('/api/v1/admin/audit').expect(403);
    await staff1.get('/api/v1/members').expect(403);
    await staff1.get('/api/v1/catalogue?includeInactive=true').expect(403);
    await staff1.get('/api/v1/plans?includeInactive=true').expect(403);
    await staff1
      .post('/api/v1/catalogue')
      .set(CSRF)
      .send({ name: 'Nope', price: '1' })
      .expect(403);
    await staff1
      .patch(`/api/v1/catalogue/${productId}`)
      .set(CSRF)
      .send({ price: '1' })
      .expect(403);
    await staff1
      .put('/api/v1/settings/paper')
      .set(CSRF)
      .send({ paperWidthMm: 80 })
      .expect(403);
    await staff1
      .patch(`/api/v1/admin/staff/${s1Res.body.id}`)
      .set(CSRF)
      .send({ role: 'ADMIN' })
      .expect(403);

    // 6. Reject spoofed creator ID/role on receipt creation.
    const spoofQ = await staff1
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: productId, quantity: 1 }] })
      .expect(200);
    await staff1
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send({
        memberName: 'Spoof Attempt',
        items: [{ catalogueItemId: productId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: spoofQ.body.quoteHash,
        createdByAdminId: s2Res.body.id,
        createdByRole: 'ADMIN',
      })
      .expect(400);

    // 7. Creator tracking & per-staff receipt isolation.
    const rAdmin = await issueFor(admin, 'Admin Customer');
    expect(rAdmin.body.createdByRole).toBe('ADMIN');
    expect(rAdmin.body.createdByUsername).toBe(TEST_ADMIN.username);

    const rStaff1 = await issueFor(staff1, 'Arjun Customer');
    expect(rStaff1.body.createdByAdminId).toBe(s1Res.body.id);
    expect(rStaff1.body.createdByUsername).toBe('arjun.staff');
    expect(rStaff1.body.createdByName).toBe('Arjun Desk');
    expect(rStaff1.body.createdByRole).toBe('STAFF');

    const rStaff2 = await issueFor(staff2, 'Priya Customer');
    expect(rStaff2.body.createdByAdminId).toBe(s2Res.body.id);

    // Staff1 sees ONLY own receipt in list & staff dashboard; blocked from Staff2/Admin receipt.
    const s1List = await staff1.get('/api/v1/receipts').expect(200);
    expect(s1List.body.data.map((r: { id: string }) => r.id)).toEqual([rStaff1.body.id]);

    const s1Dash = await staff1.get('/api/v1/staff/dashboard').expect(200);
    expect(s1Dash.body.today.receiptCount).toBe(1);
    expect(s1Dash.body.recentReceipts.map((r: { id: string }) => r.id)).toEqual([
      rStaff1.body.id,
    ]);

    await staff1.get(`/api/v1/receipts/${rStaff2.body.id}`).expect(403);
    await staff1.get(`/api/v1/receipts/${rStaff2.body.id}/pdf`).expect(403);
    await staff1.get(`/api/v1/receipts/${rAdmin.body.id}`).expect(403);
    await staff1
      .post('/api/v1/audit/receipt-action')
      .set(CSRF)
      .send({ receiptId: rStaff2.body.id, action: 'RECEIPT_PRINTED' })
      .expect(403);
    await staff1
      .post(`/api/v1/receipts/${rStaff1.body.id}/void`)
      .set(CSRF)
      .send({ reason: 'Not allowed' })
      .expect(403);

    // Staff1 CAN fetch own PDF & log print/download activity.
    await staff1
      .get(`/api/v1/receipts/${rStaff1.body.id}/pdf`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    await staff1
      .post('/api/v1/audit/receipt-action')
      .set(CSRF)
      .send({ receiptId: rStaff1.body.id, action: 'RECEIPT_PRINTED' })
      .expect(200);

    // Admin sees ALL receipts (including admin + both staff) + staff detail with receipts & activity.
    const allReceipts = await admin.get('/api/v1/admin/receipts?pageSize=20').expect(200);
    const allIds = (allReceipts.body.data as Array<{ id: string }>).map((r) => r.id);
    expect(allReceipts.body.total).toBeGreaterThanOrEqual(3);
    expect(allIds).toEqual(
      expect.arrayContaining([rAdmin.body.id, rStaff1.body.id, rStaff2.body.id]),
    );

    const detail = await admin.get(`/api/v1/admin/staff/${s1Res.body.id}`).expect(200);
    expect(detail.body.receiptCount).toBe(1);
    expect(detail.body.receipts).toHaveLength(1);
    expect(detail.body.activity.length).toBeGreaterThanOrEqual(3);

    // 8. Admin cannot escalate staff via PATCH.
    await admin
      .patch(`/api/v1/admin/staff/${s1Res.body.id}`)
      .set(CSRF)
      .send({ role: 'ADMIN' })
      .expect(400);

    // 9. Deactivating staff immediately revokes active session.
    await admin
      .post(`/api/v1/admin/staff/${s1Res.body.id}/deactivate`)
      .set(CSRF)
      .expect(200);
    await staff1.get('/api/v1/auth/me').expect(401);
  });

  it('revokes sessions on password reset, blocks deactivated login cleanly, and records audit logs', async () => {
    // Fresh app instance resets the per-IP 5/min login throttle for this second test phase.
    const fresh = await createApp();
    try {
      const freshAdmin = await adminClient(fresh);
      const staff = (await freshAdmin.get('/api/v1/admin/staff').expect(200)).body
        .data as Array<{ id: string; username: string }>;
      const arjun = staff.find((u) => u.username === 'arjun.staff')!;

      const anon = client(fresh);
      // Deactivated staff with right password returns 403; wrong password returns generic 401.
      const deactivatedLogin = await anon
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ identifier: 'arjun.staff', password: 'ArjunPassword123!' })
        .expect(403);
      expect(deactivatedLogin.body.message).toBe('Your account has been deactivated.');
      await anon
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ identifier: 'arjun.staff', password: 'WrongPassword!' })
        .expect(401);

      // Activate, sign in, reset password -> active session immediately revoked & old password fails.
      await freshAdmin
        .post(`/api/v1/admin/staff/${arjun.id}/activate`)
        .set(CSRF)
        .expect(200);
      const sClient = client(fresh);
      await sClient
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ identifier: 'arjun.staff', password: 'ArjunPassword123!' })
        .expect(200);
      await freshAdmin
        .post(`/api/v1/admin/staff/${arjun.id}/reset-password`)
        .set(CSRF)
        .send({
          password: 'NewArjunPassword456!',
          confirmPassword: 'NewArjunPassword456!',
        })
        .expect(200);
      await sClient.get('/api/v1/auth/me').expect(401);

      // New test app ensures login throttle doesn't interfere with verifying new password + logout.
      const third = await createApp();
      try {
        const sThird = client(third);
        await sThird
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ identifier: 'arjun.staff', password: 'ArjunPassword123!' })
          .expect(401);
        await sThird
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ identifier: 'arjun.staff', password: 'NewArjunPassword456!' })
          .expect(200);
        await sThird.post('/api/v1/auth/logout').set(CSRF).expect(200);
        await sThird.get('/api/v1/auth/me').expect(401);
      } finally {
        await third.close();
      }

      // Verify audit logs capture all key events without exposing sensitive secrets.
      const audit = await freshAdmin.get('/api/v1/admin/audit?pageSize=100').expect(200);
      const actions = new Set<string>(
        (audit.body.data as Array<{ action: string }>).map((l) => l.action),
      );
      for (const required of [
        'LOGIN',
        'LOGOUT',
        'STAFF_CREATED',
        'STAFF_DEACTIVATED',
        'STAFF_ACTIVATED',
        'STAFF_PASSWORD_RESET',
        'MEMBER_CREATED',
        'RECEIPT_CREATED',
        'RECEIPT_PRINTED',
      ]) {
        expect(actions.has(required)).toBe(true);
      }
      const serialized = JSON.stringify(audit.body);
      expect(serialized).not.toContain('ArjunPassword123!');
      expect(serialized).not.toContain('NewArjunPassword456!');
      expect(serialized).not.toContain('$argon2id$');
    } finally {
      await fresh.close();
    }
  });
});
