import EmbeddedPostgres from 'embedded-postgres';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Starts a private PostgreSQL for the e2e run and applies the real migrations to it.
// The test environment variables are set before anything else runs, and they take
// precedence over backend/.env, so the Neon database is never touched.
export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'gym-billing-pg-'));
  const port = 55432;
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    // UTF-8 like Neon; Windows would otherwise default to WIN1252 and reject Tamil names.
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('gym_billing_test');

  const url = `postgresql://postgres:postgres@localhost:${port}/gym_billing_test`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: url,
    DATABASE_URL_UNPOOLED: url,
    CORS_ORIGINS: 'http://localhost:3000',
  });
  if (
    !new URL(process.env.DATABASE_URL_UNPOOLED!).hostname.startsWith(
      'localhost',
    )
  ) {
    throw new Error('Refusing to migrate a non-local database from tests');
  }
  // The same path as `npm run db:migrate:deploy`: the dedicated-database guard, then Prisma.
  execFileSync(process.execPath, ['scripts/check-dedicated-db.mjs'], {
    env: process.env,
    stdio: 'pipe',
  });
  execFileSync(
    process.execPath,
    ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
    {
      env: process.env,
      stdio: 'pipe',
    },
  );

  return async () => {
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
  };
}
