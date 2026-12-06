import { resolve } from 'node:path';
import { config } from './config.js';
import { db, closeDb } from './infra/db/pool.js';
import { migrate } from './infra/db/migrate.js';
import { seed } from './seed.js';

const dir = resolve(process.env.MIGRATIONS_DIR ?? 'migrations');
try {
  const applied = await migrate(db(), dir, (m) => console.log(m));
  console.log(applied.length ? `done (${applied.length} applied)` : 'already up to date');
  if (config().SEED_DEMO_DATA) await seed();
} finally {
  await closeDb();
}
