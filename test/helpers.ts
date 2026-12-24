import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { AppModule } from '../src/app.module.js';
import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { AuthService } from '../src/auth/auth.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

export const ORIGIN = 'http://localhost:3000';
/** Headers a browser on the allowed origin sends with state-changing requests. */
export const CSRF = { 'x-csrf-protection': '1', origin: ORIGIN };

export async function createApp() {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    ...APP_OPTIONS,
    logger: false,
  });
  configureApp(app);
  await app.init();
  return app;
}

/** An HTTP client for the app. */
export const client = (app: NestExpressApplication) =>
  request.agent(app.getHttpServer());

export const TEST_ADMIN = {
  email: 'admin@test.local',
  fullName: 'Test Admin',
  password: 'TestAdminPassword123!',
};

/** Ensures the test admin exists and returns an authenticated supertest agent. */
export async function adminClient(app: NestExpressApplication) {
  const prisma = app.get(PrismaService);
  const auth = app.get(AuthService);
  const passwordHash = await auth.hashPassword(TEST_ADMIN.password);
  await prisma.adminUser.upsert({
    where: { email: TEST_ADMIN.email },
    create: {
      fullName: TEST_ADMIN.fullName,
      email: TEST_ADMIN.email,
      passwordHash,
      role: 'ADMIN',
      active: true,
    },
    update: { fullName: TEST_ADMIN.fullName, passwordHash, role: 'ADMIN', active: true },
  });
  const agent = request.agent(app.getHttpServer());
  const res = await agent
    .post('/api/v1/auth/login')
    .set(CSRF)
    .send({ email: TEST_ADMIN.email, password: TEST_ADMIN.password });
  if (res.status !== 200) {
    throw new Error(`Test admin login failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return agent;
}

/** Ensures a STAFF account exists and returns an authenticated supertest agent. */
export async function staffClient(
  app: NestExpressApplication,
  emailOrHandle = 'teststaff@test.local',
  password = 'TestStaffPassword123!',
  fullName = 'Test Staff',
) {
  const email = (emailOrHandle.includes('@') ? emailOrHandle : `${emailOrHandle}@test.local`)
    .trim()
    .toLowerCase();
  const prisma = app.get(PrismaService);
  const auth = app.get(AuthService);
  const passwordHash = await auth.hashPassword(password);
  const user = await prisma.adminUser.upsert({
    where: { email },
    create: {
      email,
      fullName,
      passwordHash,
      role: 'STAFF',
      active: true,
    },
    update: { fullName, passwordHash, role: 'STAFF', active: true },
  });
  const agent = request.agent(app.getHttpServer());
  const res = await agent
    .post('/api/v1/auth/login')
    .set(CSRF)
    .send({ email, password });
  if (res.status !== 200) {
    throw new Error(`Test staff login failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return Object.assign(agent, { user });
}

/** Supertest parser that collects a binary body (PDFs, images) as a Buffer. */
export const binary = (
  res: request.Response,
  done: (err: Error | null, body: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

export const key = () => randomUUID();

/** A valid RGB PNG, built in code so the tests need no fixture files. */
export function png(width = 2, height = 1, rgb = [200, 30, 30]) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // colour type: RGB
  const row = [0, ...Array.from({ length: width }, () => rgb).flat()]; // filter byte + pixels
  const pixels = Buffer.from(Array.from({ length: height }, () => row).flat());
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
