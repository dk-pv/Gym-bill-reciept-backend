import type { NestExpressApplication } from '@nestjs/platform-express';
import { AuthService } from '../src/auth/auth.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { AdminsService } from '../src/staff/admins.controller.js';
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
  let testMemberId: string;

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
    const member = await admin
      .post('/api/v1/members')
      .set(CSRF)
      .send({
        memberCode: 'RBM-0001',
        name: 'RBAC Test Member',
        mobile: '+91 9876500099',
      })
      .expect(201);
    testMemberId = member.body.id;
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
        memberId: testMemberId,
        memberName,
        items: [{ catalogueItemId: productId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: q.body.quoteHash,
      })
      .expect(201);
  };

  it('enforces staff creation, privilege escalation blocks, RBAC matrix, and creator scoping', async () => {
    // 1. Admin cannot create staff with a role/username field or mismatched passwords.
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Hack Staff',
        email: 'hackstaff@test.local',
        password: 'StaffPassword123!',
        confirmPassword: 'StaffPassword123!',
        role: 'ADMIN',
      })
      .expect(400);
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Old Username Staff',
        email: 'olduser@test.local',
        username: 'olduser',
        password: 'StaffPassword123!',
        confirmPassword: 'StaffPassword123!',
      })
      .expect(400);

    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Mismatch Staff',
        email: 'mismatch@test.local',
        password: 'StaffPassword123!',
        confirmPassword: 'OtherPassword123!',
      })
      .expect(400);

    // Weak staff passwords must be rejected with the shared password rule.
    for (const weak of ['12345678', 'alllowercase1', 'ALLUPPERCASE1', 'NoDigitsHere!']) {
      await admin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'Weak Staff',
          email: 'weakstaff@test.local',
          password: weak,
          confirmPassword: weak,
        })
        .expect(400);
    }

    // 2. Admin creates two STAFF accounts with email + password (no passwordHash or username leaked).
    const s1Res = await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Arjun Desk',
        email: 'Arjun.Staff@test.local',
        mobile: '+91 9876500001',
        password: 'ArjunPassword123!',
        confirmPassword: 'ArjunPassword123!',
        active: true,
      })
      .expect(201);
    expect(s1Res.body.role).toBe('STAFF');
    expect(s1Res.body.fullName).toBe('Arjun Desk');
    expect(s1Res.body.email).toBe('arjun.staff@test.local');
    expect(s1Res.body.mobile).toBe('+91 9876500001');
    expect('passwordHash' in s1Res.body).toBe(false);
    expect('username' in s1Res.body).toBe(false);

    // Duplicate email rejected case-insensitively (including admin emails).
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Duplicate Arjun',
        email: 'ARJUN.STAFF@test.local',
        password: 'ArjunPassword123!',
        confirmPassword: 'ArjunPassword123!',
      })
      .expect(409);
    await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Admin Email Reuse',
        email: TEST_ADMIN.email,
        password: 'ArjunPassword123!',
        confirmPassword: 'ArjunPassword123!',
      })
      .expect(409);

    const s2Res = await admin
      .post('/api/v1/admin/staff')
      .set(CSRF)
      .send({
        fullName: 'Priya Desk',
        email: 'priya.staff@test.local',
        mobile: '+971 501234567',
        password: 'PriyaPassword123!',
        confirmPassword: 'PriyaPassword123!',
        active: true,
      })
      .expect(201);

    // 3. Invalid login never reveals email existence.
    const anon = client(app);
    const wrongPass = await anon
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: 'arjun.staff@test.local', password: 'WrongPassword!' })
      .expect(401);
    const unknownUser = await anon
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: 'nobody.here@test.local', password: 'WrongPassword!' })
      .expect(401);
    expect(wrongPass.body.message).toBe('Invalid email or password.');
    expect(unknownUser.body.message).toBe('Invalid email or password.');

    // 4. Both staff log in using email + password and verify /auth/me.
    const staff1 = client(app);
    const login1 = await staff1
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: 'arjun.staff@test.local', password: 'ArjunPassword123!' })
      .expect(200);
    expect(login1.body.role).toBe('STAFF');
    expect(login1.body.email).toBe('arjun.staff@test.local');
    expect(login1.body.lastLoginAt).toBeTruthy();
    expect('passwordHash' in login1.body).toBe(false);
    expect('username' in login1.body).toBe(false);

    const staff2 = client(app);
    await staff2
      .post('/api/v1/auth/login')
      .set(CSRF)
      .send({ email: 'priya.staff@test.local', password: 'PriyaPassword123!' })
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
      .send({ name: 'Staff Registered Member', mobile: '+91 9876500999' })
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
    expect(rAdmin.body.createdByName).toBe(TEST_ADMIN.fullName);

    const rStaff1 = await issueFor(staff1, 'Arjun Customer');
    expect(rStaff1.body.createdByAdminId).toBe(s1Res.body.id);
    expect(rStaff1.body.createdByName).toBe('Arjun Desk');
    expect(rStaff1.body.createdByRole).toBe('STAFF');

    const rStaff2 = await issueFor(staff2, 'Priya Customer');
    expect(rStaff2.body.createdByAdminId).toBe(s2Res.body.id);

    // Cross-staff Idempotency-Key replay must be rejected with 403 (never leak another user's receipt).
    const sharedKey = key();
    const sharedQ = await staff1
      .post('/api/v1/receipts/quote')
      .set(CSRF)
      .send({ items: [{ catalogueItemId: productId, quantity: 1 }] })
      .expect(200);
    const sharedPayload = {
      memberId: testMemberId,
      memberName: 'Idem Isolation Customer',
      items: [{ catalogueItemId: productId, quantity: 1 }],
      paymentMethod: 'CASH',
      quoteHash: sharedQ.body.quoteHash,
    };
    await staff1
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', sharedKey)
      .send(sharedPayload)
      .expect(201);
    await staff2
      .post('/api/v1/receipts')
      .set(CSRF)
      .set('Idempotency-Key', sharedKey)
      .send(sharedPayload)
      .expect(403);

    // Staff1 sees ONLY own receipt in list & staff dashboard; blocked from Staff2/Admin receipt.
    const s1List = await staff1.get('/api/v1/receipts').expect(200);
    expect(s1List.body.data.map((r: { id: string }) => r.id)).toEqual(
      expect.arrayContaining([rStaff1.body.id]),
    );
    expect(s1List.body.data).toHaveLength(2);

    const s1Dash = await staff1.get('/api/v1/staff/dashboard').expect(200);
    expect(s1Dash.body.today.receiptCount).toBe(2);
    expect(s1Dash.body.recentReceipts.map((r: { id: string }) => r.id)).toEqual(
      expect.arrayContaining([rStaff1.body.id]),
    );
    expect(s1Dash.body.recentReceipts).toHaveLength(2);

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
    await staff1
      .delete(`/api/v1/receipts/${rStaff1.body.id}`)
      .set(CSRF)
      .send({ reason: 'Staff cannot hard delete' })
      .expect(403);
    await anon
      .delete(`/api/v1/receipts/${rStaff1.body.id}`)
      .set(CSRF)
      .send({ reason: 'Anon cannot hard delete' })
      .expect(401);

    // Edit & Reissue ownership: STAFF can reissue own receipt, blocked from others; ADMIN can reissue any.
    const reissueBody = async (agent: ReturnType<typeof client>, reason: string, memberName: string) => {
      const q = await agent
        .post('/api/v1/receipts/quote')
        .set(CSRF)
        .send({ items: [{ catalogueItemId: productId, quantity: 1 }] })
        .expect(200);
      return {
        memberId: testMemberId,
        memberName,
        items: [{ catalogueItemId: productId, quantity: 1 }],
        paymentMethod: 'CASH',
        quoteHash: q.body.quoteHash,
        reason,
      };
    };
    await staff1
      .post(`/api/v1/receipts/${rStaff2.body.id}/reissue`)
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send(await reissueBody(staff1, 'Cross-staff edit attempt', 'Nope'))
      .expect(403);
    await staff1
      .post(`/api/v1/receipts/${rAdmin.body.id}/reissue`)
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send(await reissueBody(staff1, 'Admin receipt edit attempt', 'Nope'))
      .expect(403);
    const staffOwnReissue = await staff1
      .post(`/api/v1/receipts/${rStaff1.body.id}/reissue`)
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send(await reissueBody(staff1, 'Fix spelling', 'Arjun Customer Fixed'))
      .expect(201);
    expect(staffOwnReissue.body.createdByAdminId).toBe(s1Res.body.id);
    expect(staffOwnReissue.body.createdByName).toBe('Arjun Desk');
    expect(staffOwnReissue.body.createdByRole).toBe('STAFF');
    expect(staffOwnReissue.body.reissuedFrom.id).toBe(rStaff1.body.id);
    const adminStaffReissue = await admin
      .post(`/api/v1/receipts/${rStaff2.body.id}/reissue`)
      .set(CSRF)
      .set('Idempotency-Key', key())
      .send(await reissueBody(admin, 'Admin correction', 'Priya Customer Fixed'))
      .expect(201);
    expect(adminStaffReissue.body.createdByRole).toBe('ADMIN');
    expect(adminStaffReissue.body.reissuedFrom.id).toBe(rStaff2.body.id);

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
    expect(detail.body.receiptCount).toBe(3);
    expect(detail.body.receipts).toHaveLength(3);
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
        .data as Array<{ id: string; email: string }>;
      const arjun = staff.find((u) => u.email === 'arjun.staff@test.local')!;

      const anon = client(fresh);
      // Deactivated staff with right password returns 403; wrong password returns generic 401.
      const deactivatedLogin = await anon
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'arjun.staff@test.local', password: 'ArjunPassword123!' })
        .expect(403);
      expect(deactivatedLogin.body.message).toBe('Your account has been deactivated.');
      await anon
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'arjun.staff@test.local', password: 'WrongPassword!' })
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
        .send({ email: 'arjun.staff@test.local', password: 'ArjunPassword123!' })
        .expect(200);
      // Weak password rejected on staff reset too.
      await freshAdmin
        .post(`/api/v1/admin/staff/${arjun.id}/reset-password`)
        .set(CSRF)
        .send({
          password: 'password123',
          confirmPassword: 'password123',
        })
        .expect(400);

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
          .send({ email: 'arjun.staff@test.local', password: 'ArjunPassword123!' })
          .expect(401);
        await sThird
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ email: 'arjun.staff@test.local', password: 'NewArjunPassword456!' })
          .expect(200);
        await sThird.post('/api/v1/auth/logout').set(CSRF).expect(200);
        await sThird.get('/api/v1/auth/me').expect(401);
      } finally {
        await third.close();
      }

      // Legacy weaker password already stored in DB must still be accepted by LoginDto.
      const auth = third.get(AuthService);
      const legacyHash = await auth.hashPassword('legacyweak');
      const legacy = await prisma.adminUser.create({
        data: {
          fullName: 'Legacy Staff',
          email: 'legacy.staff@test.local',
          passwordHash: legacyHash,
          role: 'STAFF',
          active: true,
        },
        select: { id: true },
      });
      try {
        await client(third)
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({ email: 'legacy.staff@test.local', password: 'legacyweak' })
          .expect(200);
      } finally {
        await prisma.auditLog.deleteMany({ where: { actorId: legacy.id } });
        await prisma.adminSession.deleteMany({ where: { adminId: legacy.id } });
        await prisma.adminUser.delete({ where: { id: legacy.id } });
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

  it('manages admin accounts securely with RBAC, duplicate email checks, last-admin protection, and audit logs', async () => {
    const fresh = await createApp();
    try {
      const freshAdmin = await adminClient(fresh);
      const anon = client(fresh);

      // 1. Unauthenticated access rejected on all Admin Management endpoints.
      await anon.get('/api/v1/admin/admins').expect(401);
      await anon
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({})
        .expect(401);

      // 2. STAFF access rejected (403) on all Admin Management endpoints.
      const staff = client(fresh);
      await staff
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'arjun.staff@test.local', password: 'NewArjunPassword456!' })
        .expect(200);
      await staff.get('/api/v1/admin/admins').expect(403);
      await staff
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Unauthorized Admin',
          email: 'unauth@barnbox.com',
          mobile: '+91 9876543200',
          password: 'StrongPassword1!',
          confirmPassword: 'StrongPassword1!',
        })
        .expect(403);

      // 3. Existing admin listed without passwordHash; self-deactivation blocked.
      const initialList = await freshAdmin.get('/api/v1/admin/admins').expect(200);
      expect(initialList.body.activeCount).toBe(1);
      expect(
        (initialList.body.data as Array<Record<string, unknown>>).every(
          (a) => !('passwordHash' in a) && a.role === 'ADMIN',
        ),
      ).toBe(true);
      const primaryAdminId = (
        initialList.body.data as Array<{ id: string; email: string }>
      ).find((a) => a.email === TEST_ADMIN.email)!.id;

      await freshAdmin
        .post(`/api/v1/admin/admins/${primaryAdminId}/deactivate`)
        .set(CSRF)
        .expect(400);
      await freshAdmin
        .patch(`/api/v1/admin/admins/${primaryAdminId}`)
        .set(CSRF)
        .send({ active: false })
        .expect(400);

      // Last active admin protection holds even if invoked with a different actor ID.
      const adminsSvc = fresh.get(AdminsService);
      await expect(
        adminsSvc.setActive(primaryAdminId, false, {
          id: '00000000-0000-4000-8000-000000000099',
          fullName: 'Other Admin',
          email: 'other@test.local',
          mobile: null,
          role: 'ADMIN',
          active: true,
          ptEnabled: false,
          lastLoginAt: null,
          sessionId: '00000000-0000-4000-8000-000000000088',
        }),
      ).rejects.toThrow('Cannot deactivate the last active admin account.');

      // 4. Validation: reject weak password, mismatched password, invalid email, missing phone, and role field.
      await freshAdmin
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Weak Admin',
          email: 'weak@barnbox.com',
          mobile: '+91 9876543211',
          password: 'password',
          confirmPassword: 'password',
        })
        .expect(400);
      await freshAdmin
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Bad Confirm',
          email: 'badconfirm@barnbox.com',
          mobile: '+91 9876543211',
          password: 'StrongPassword1!',
          confirmPassword: 'DifferentPassword1!',
        })
        .expect(400);
      await freshAdmin
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Role Escalation',
          email: 'escalate@barnbox.com',
          mobile: '+91 9876543211',
          password: 'StrongPassword1!',
          confirmPassword: 'StrongPassword1!',
          role: 'STAFF',
        })
        .expect(400);

      // 5. Create a second ADMIN account and verify login by email.
      const created = await freshAdmin
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Karthik Owner',
          email: 'Karthik@BarNBox.com',
          mobile: '+91 9876500111',
          password: 'KarthikPassword1!',
          confirmPassword: 'KarthikPassword1!',
        })
        .expect(201);
      expect(created.body).toMatchObject({
        fullName: 'Karthik Owner',
        email: 'karthik@barnbox.com',
        mobile: '+91 9876500111',
        role: 'ADMIN',
        active: true,
      });
      expect('passwordHash' in created.body).toBe(false);

      // Duplicate email rejected case-insensitively on create and edit.
      await freshAdmin
        .post('/api/v1/admin/admins')
        .set(CSRF)
        .send({
          fullName: 'Duplicate Email',
          email: 'KARTHIK@barnbox.com',
          mobile: '+91 9876500222',
          password: 'KarthikPassword1!',
          confirmPassword: 'KarthikPassword1!',
        })
        .expect(409);

      const secondAdmin = client(fresh);
      await secondAdmin
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'karthik@barnbox.com', password: 'KarthikPassword1!' })
        .expect(200);
      await secondAdmin.get('/api/v1/admin/admins').expect(200);

      // 6. Edit admin profile (name, email, phone) + verify duplicate email rejection on edit.
      await freshAdmin
        .patch(`/api/v1/admin/admins/${created.body.id}`)
        .set(CSRF)
        .send({ email: TEST_ADMIN.email })
        .expect(409);
      const updated = await freshAdmin
        .patch(`/api/v1/admin/admins/${created.body.id}`)
        .set(CSRF)
        .send({
          fullName: 'Karthik R.',
          email: 'karthik.owner@barnbox.com',
          mobile: '+971 501234999',
        })
        .expect(200);
      expect(updated.body).toMatchObject({
        fullName: 'Karthik R.',
        email: 'karthik.owner@barnbox.com',
        mobile: '+971 501234999',
      });

      // Staff blocked from editing / resetting / deactivating admin accounts.
      await staff
        .patch(`/api/v1/admin/admins/${created.body.id}`)
        .set(CSRF)
        .send({ fullName: 'Hacked' })
        .expect(403);
      await staff
        .post(`/api/v1/admin/admins/${created.body.id}/reset-password`)
        .set(CSRF)
        .send({ password: 'StrongPassword2!', confirmPassword: 'StrongPassword2!' })
        .expect(403);
      await staff
        .post(`/api/v1/admin/admins/${created.body.id}/deactivate`)
        .set(CSRF)
        .expect(403);

      // 7. Separate password reset revokes active session.
      await freshAdmin
        .post(`/api/v1/admin/admins/${created.body.id}/reset-password`)
        .set(CSRF)
        .send({
          password: 'NewKarthikPassword2!',
          confirmPassword: 'NewKarthikPassword2!',
        })
        .expect(200);
      await secondAdmin.get('/api/v1/auth/me').expect(401);

      // 8. Deactivate & activate second admin (with fresh app instance so login throttle is clean).
      await freshAdmin
        .post(`/api/v1/admin/admins/${created.body.id}/deactivate`)
        .set(CSRF)
        .expect(200);
      await freshAdmin
        .post(`/api/v1/admin/admins/${created.body.id}/activate`)
        .set(CSRF)
        .expect(200);

      // Confirm login works with new password on updated email, then deactivate to keep test state clean.
      const loginApp = await createApp();
      try {
        const verifyClient = client(loginApp);
        await verifyClient
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({
            email: 'karthik.owner@barnbox.com',
            password: 'KarthikPassword1!',
          })
          .expect(401);
        await verifyClient
          .post('/api/v1/auth/login')
          .set(CSRF)
          .send({
            email: 'karthik.owner@barnbox.com',
            password: 'NewKarthikPassword2!',
          })
          .expect(200);
        await freshAdmin
          .post(`/api/v1/admin/admins/${created.body.id}/deactivate`)
          .set(CSRF)
          .expect(200);
        await verifyClient.get('/api/v1/auth/me').expect(401);
      } finally {
        await loginApp.close();
      }

      // 9. Audit logs record every Admin Management action without leaking secrets.
      const audit = await freshAdmin.get('/api/v1/admin/audit?pageSize=100').expect(200);
      const actions = new Set<string>(
        (audit.body.data as Array<{ action: string }>).map((l) => l.action),
      );
      for (const expectedAction of [
        'ADMIN_CREATED',
        'ADMIN_UPDATED',
        'ADMIN_PASSWORD_RESET',
        'ADMIN_DEACTIVATED',
        'ADMIN_ACTIVATED',
      ]) {
        expect(actions.has(expectedAction)).toBe(true);
      }
      const serialized = JSON.stringify(audit.body);
      expect(serialized).not.toContain('KarthikPassword1!');
      expect(serialized).not.toContain('NewKarthikPassword2!');
      expect(serialized).not.toContain('$argon2id$');
    } finally {
      await fresh.close();
    }
  });

  it('manages per-staff PT settings securely with RBAC, validation, DB constraints, minimal billing endpoint, and audit logs', async () => {
    const fresh = await createApp();
    try {
      const freshAdmin = await adminClient(fresh);
      const anon = client(fresh);

      // 1. Unauthenticated callers blocked from billing PT staff endpoint.
      await anon.get('/api/v1/billing/pt-staff').expect(401);

      // 2. Reject invalid PT configuration on create.
      await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'PT Missing Rate',
          email: 'pt.missing@test.local',
          password: 'PtPassword123!',
          confirmPassword: 'PtPassword123!',
          ptEnabled: true,
        })
        .expect(400);
      await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'PT Zero Rate',
          email: 'pt.zero@test.local',
          password: 'PtPassword123!',
          confirmPassword: 'PtPassword123!',
          ptEnabled: true,
          ptRatePerSession: '0',
        })
        .expect(400);
      await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'PT Negative Rate',
          email: 'pt.neg@test.local',
          password: 'PtPassword123!',
          confirmPassword: 'PtPassword123!',
          ptEnabled: true,
          ptRatePerSession: '-500',
        })
        .expect(400);
      await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'PT Bad Char 🏋️',
          email: 'pt.emoji@test.local',
          password: 'PtPassword123!',
          confirmPassword: 'PtPassword123!',
          ptEnabled: true,
          ptRatePerSession: '500',
        })
        .expect(400);

      // 3. Create non-PT staff and PT-enabled staff.
      const regularRes = await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'Front Desk Regular',
          email: 'regular.desk@test.local',
          password: 'RegularPassword123!',
          confirmPassword: 'RegularPassword123!',
          active: true,
        })
        .expect(201);
      expect(regularRes.body.ptEnabled).toBe(false);
      expect(Number(regularRes.body.ptRatePerSession)).toBe(0);

      const trainerRes = await freshAdmin
        .post('/api/v1/admin/staff')
        .set(CSRF)
        .send({
          fullName: 'Rahul PT',
          email: 'rahul.pt@test.local',
          mobile: '+91 9876500123',
          password: 'RahulPassword123!',
          confirmPassword: 'RahulPassword123!',
          active: true,
          ptEnabled: true,
          ptRatePerSession: '800',
        })
        .expect(201);
      expect(trainerRes.body.ptEnabled).toBe(true);
      expect(Number(trainerRes.body.ptRatePerSession)).toBe(800);

      // 4. ADMIN accounts cannot be enabled for PT (API forbids extra fields; DB constraint enforces role = 'STAFF').
      const adminRow = await prisma.adminUser.findFirstOrThrow({
        where: { email: TEST_ADMIN.email },
      });
      await freshAdmin
        .patch(`/api/v1/admin/admins/${adminRow.id}`)
        .set(CSRF)
        .send({ ptEnabled: true, ptRatePerSession: '500' })
        .expect(400);
      await expect(
        prisma.adminUser.update({
          where: { id: adminRow.id },
          data: { ptEnabled: true, ptRatePerSession: '500' },
        }),
      ).rejects.toThrow();

      // 5. STAFF can read minimal PT dropdown list (zero PII) but cannot modify PT settings.
      const staffClient = client(fresh);
      await staffClient
        .post('/api/v1/auth/login')
        .set(CSRF)
        .send({ email: 'regular.desk@test.local', password: 'RegularPassword123!' })
        .expect(200);

      await staffClient
        .patch(`/api/v1/admin/staff/${trainerRes.body.id}`)
        .set(CSRF)
        .send({ ptRatePerSession: '100' })
        .expect(403);
      await staffClient
        .patch(`/api/v1/admin/staff/${regularRes.body.id}`)
        .set(CSRF)
        .send({ ptEnabled: true, ptRatePerSession: '999' })
        .expect(403);

      const billingList = await staffClient.get('/api/v1/billing/pt-staff').expect(200);
      expect(billingList.body).toHaveLength(1);
      expect(billingList.body[0]).toMatchObject({
        id: trainerRes.body.id,
        fullName: 'Rahul PT',
      });
      expect(Number(billingList.body[0].ptRatePerSession)).toBe(800);
      expect(Object.keys(billingList.body[0]).sort()).toEqual([
        'fullName',
        'id',
        'ptRatePerSession',
      ]);

      // 6. Admin updates rate, rejects bad rename while PT enabled, then disables PT without deactivating staff.
      await freshAdmin
        .patch(`/api/v1/admin/staff/${trainerRes.body.id}`)
        .set(CSRF)
        .send({ fullName: 'Rahul 🏋️' })
        .expect(400);
      await freshAdmin
        .patch(`/api/v1/admin/staff/${trainerRes.body.id}`)
        .set(CSRF)
        .send({ ptRatePerSession: '950' })
        .expect(200);
      const afterRate = await staffClient.get('/api/v1/billing/pt-staff').expect(200);
      expect(Number(afterRate.body[0].ptRatePerSession)).toBe(950);

      const disabledPt = await freshAdmin
        .patch(`/api/v1/admin/staff/${trainerRes.body.id}`)
        .set(CSRF)
        .send({ ptEnabled: false })
        .expect(200);
      expect(disabledPt.body.ptEnabled).toBe(false);
      expect(disabledPt.body.active).toBe(true);
      expect(Number(disabledPt.body.ptRatePerSession)).toBe(950);

      const afterDisable = await staffClient.get('/api/v1/billing/pt-staff').expect(200);
      expect(afterDisable.body).toEqual([]);

      // Re-enable PT then deactivate account -> hidden from dropdown immediately; reactivate restores it.
      await freshAdmin
        .patch(`/api/v1/admin/staff/${trainerRes.body.id}`)
        .set(CSRF)
        .send({ ptEnabled: true })
        .expect(200);
      await freshAdmin
        .post(`/api/v1/admin/staff/${trainerRes.body.id}/deactivate`)
        .set(CSRF)
        .expect(200);
      expect((await staffClient.get('/api/v1/billing/pt-staff').expect(200)).body).toEqual([]);
      await freshAdmin
        .post(`/api/v1/admin/staff/${trainerRes.body.id}/activate`)
        .set(CSRF)
        .expect(200);
      expect((await staffClient.get('/api/v1/billing/pt-staff').expect(200)).body).toHaveLength(1);

      // 7. Audit logs capture STAFF_PT_UPDATED without leaking passwords.
      const audit = await freshAdmin.get('/api/v1/admin/audit?action=STAFF_PT_UPDATED&pageSize=20').expect(200);
      expect(audit.body.data.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(audit.body)).not.toContain('RahulPassword123!');
    } finally {
      await fresh.close();
    }
  });
});
