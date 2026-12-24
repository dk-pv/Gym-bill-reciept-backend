// Runs before every `npm run db:migrate:deploy`: refuses to migrate a database that already
// holds tables outside the "gym_billing" schema (for example the shared CRM database).
// Read-only: one SELECT. Prints no connection details.
import { existsSync } from 'node:fs';
import pg from 'pg';

if (existsSync('.env')) process.loadEnvFile('.env'); // real environment variables win

const url = process.env.DATABASE_URL_UNPOOLED;
if (!url) {
  console.error(
    'Set DATABASE_URL_UNPOOLED (the direct, non-pooled endpoint of the dedicated BAR N BOX database) before migrating.',
  );
  process.exit(1);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 30_000 });
await client.connect();
try {
  const encoding = (await client.query('SHOW server_encoding')).rows[0].server_encoding;
  if (encoding !== 'UTF8') {
    console.error(
      `Refusing to migrate: database "${client.database}" uses ${encoding}; receipts need UTF8 for Tamil, Malayalam and ₹.`,
    );
    process.exit(1);
  }
  const { rows } = await client.query(`
    SELECT table_schema AS schema, count(*)::int AS tables
    FROM information_schema.tables
    WHERE table_schema <> 'gym_billing'
      AND table_schema <> 'information_schema'
      AND table_schema NOT LIKE 'pg\\_%'
    GROUP BY table_schema
    ORDER BY table_schema`);
  if (rows.length) {
    console.error(
      `Refusing to migrate: database "${client.database}" already holds other tables ` +
        `(${rows.map((r) => `${r.schema}: ${r.tables}`).join(', ')}). ` +
        'Point DATABASE_URL and DATABASE_URL_UNPOOLED at the dedicated BAR N BOX database (docs/DEPLOYMENT.md).',
    );
    process.exitCode = 1;
  } else {
    console.log(`Database "${client.database}" holds only this app's tables: OK to migrate.`);
  }
} finally {
  await client.end();
}
