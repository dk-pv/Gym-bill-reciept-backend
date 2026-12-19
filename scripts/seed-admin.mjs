// Creates an initial ADMIN user with an Argon2id password hash.
// Reads ADMIN_USERNAME, ADMIN_EMAIL (optional), and ADMIN_PASSWORD from env,
// or prompts interactively with masked password input when run in a terminal.
// Never overwrites an existing admin password unless --force / ADMIN_FORCE_RESET=true is passed.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { hash } from '@node-rs/argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/generated/prisma/client.js';

if (existsSync('.env')) process.loadEnvFile('.env');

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
    { connectionString: dbUrl, connectionTimeoutMillis: 10_000 },
    { schema: 'gym_billing' },
  ),
});

try {
  const existingCount = await prisma.adminUser.count();
  const username = (
    process.env.ADMIN_USERNAME || (await promptLine('Admin username: '))
  )
    .trim()
    .toLowerCase();

  if (!username || username.length < 3) {
    console.error('Username must be at least 3 characters.');
    process.exit(1);
  }

  const existingUser = await prisma.adminUser.findUnique({
    where: { username },
    select: { id: true, username: true, role: true },
  });

  if (existingCount > 0 && !forceReset) {
    console.log(
      existingUser
        ? `Admin "${existingUser.username}" (${existingUser.role}) already exists. Skipping without overwriting password (pass --force to reset).`
        : `An admin account already exists (${existingCount} total). Skipping without creating another (pass --force to override).`,
    );
    process.exit(0);
  }

  const emailRaw =
    process.env.ADMIN_EMAIL ??
    (process.env.ADMIN_PASSWORD
      ? ''
      : await promptLine('Admin email (optional, press Enter to skip): '));
  const email = emailRaw.trim().toLowerCase() || null;
  const password =
    process.env.ADMIN_PASSWORD || (await promptLine('Admin password: ', true));

  if (!password || password.length < 8) {
    console.error('Password must be at least 8 characters.');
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
        where: { username },
        data: { email, passwordHash, role: 'ADMIN', active: true },
        select: { id: true, username: true, email: true, role: true },
      })
    : await prisma.adminUser.create({
        data: { username, email, passwordHash, role: 'ADMIN', active: true },
        select: { id: true, username: true, email: true, role: true },
      });
  console.log(`Admin ready: ${admin.username} (${admin.role})`);
} finally {
  await prisma.$disconnect();
}
