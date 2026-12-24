import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env itself; Node's built-in loader does (no dotenv needed).
// Variables already set in the environment win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');

// Migrations use the direct (unpooled) Neon endpoint; the app uses the pooled one.
// The `gym_billing` schema keeps this app's tables and its _prisma_migrations
// history apart from anything else in the database (must match DB_SCHEMA in src/database).
const raw = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
const url = raw ? new URL(raw) : undefined;
url?.searchParams.set('schema', 'gym_billing');
// Neon direct computes can take >5s to wake from idle; Prisma CLI defaults to 5s.
if (url && !url.searchParams.has('connect_timeout')) {
  url.searchParams.set('connect_timeout', '30');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  ...(url && { datasource: { url: url.toString() } }),
});
