// Creates an initial ADMIN user with an Argon2id password hash using email-based auth.
// Reads ADMIN_EMAIL, ADMIN_FULL_NAME (optional), and ADMIN_PASSWORD from env,
// or prompts interactively with masked password input when run in a terminal.
// Never overwrites an existing admin password unless --force / ADMIN_FORCE_RESET=true is passed.
// Never prints passwords or hashes.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { hash } from '@node-rs/argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/generated/prisma/client.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STRONG_PASSWORD_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,200}$/;

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  console.error('Missing DATABASE_URL in environment or .env');
  process.exit(1);
}

const forceReset =
  process.argv.includes('--force') || process.env.ADMIN_FORCE_RESET === 'true';

function promptLine(question, hidden = false) {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk, encoding, cb) {
        if (!muted) process.stdout.write(chunk, encoding);
        cb();
      },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    process.stdout.write(question);
    muted = hidden;
    rl.question('', (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const prisma = new PrismaClient({
  adapter: new PrismaPg(
    { connectionString: dbUrl, connectionTimeoutMillis: 15_000 },
    { schema: 'gym_billing' },
  ),
});

try {
  const rawEmail =
    process.env.ADMIN_EMAIL ??
    (process.stdin.isTTY ? await promptLine('Admin email: ') : '');
  const email = rawEmail.trim().toLowerCase();

  if (!email || email.length > 160 || !EMAIL_PATTERN.test(email)) {
    console.error('ADMIN_EMAIL is required and must be a valid email address.');
    process.exit(1);
  }

  const existingCount = await prisma.adminUser.count({ where: { role: 'ADMIN' } });
  const existingUser = await prisma.adminUser.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true, email: true, role: true },
  });

  if (existingUser && existingUser.role !== 'ADMIN') {
    console.error(`Account "${email}" already exists with role ${existingUser.role}. Aborting.`);
    process.exit(1);
  }

  if (existingCount > 0 && !forceReset) {
    console.log(
      existingUser
        ? `Admin "${existingUser.email}" already exists. Skipping without overwriting credentials (pass --force to reset).`
        : `An admin account already exists (${existingCount} total). Skipping without creating another (pass --force to override).`,
    );
    process.exit(0);
  }

  const fullNameRaw = process.env.ADMIN_FULL_NAME?.trim();
  const fullName = fullNameRaw && fullNameRaw.length <= 120 ? fullNameRaw : 'Admin';
  const password =
    process.env.ADMIN_PASSWORD ??
    (process.stdin.isTTY ? await promptLine('Admin password: ', true) : '');

  if (!STRONG_PASSWORD_PATTERN.test(password)) {
    console.error(
      'Password must be at least 8 characters and include uppercase, lowercase, and a number.',
    );
    process.exit(1);
  }

  const passwordHash = await hash(password, {
    algorithm: 2, // Algorithm.Argon2id
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });

  const admin = existingUser
    ? await prisma.adminUser.update({
        where: { id: existingUser.id },
        data: { email, passwordHash, role: 'ADMIN', active: true },
        select: { id: true, email: true, role: true },
      })
    : await prisma.adminUser.create({
        data: { fullName, email, passwordHash, role: 'ADMIN', active: true },
        select: { id: true, email: true, role: true },
      });

  console.log(`Admin ready: ${admin.email} (${admin.role})`);
} finally {
  await prisma.$disconnect();
}
