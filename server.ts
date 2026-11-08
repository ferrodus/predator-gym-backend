import { openDb } from './db.js';
import { buildApp } from './app.js';
import { anthropicCoach, httpRelayDoor, mockPayments, ruleBasedCoach } from './services.js';
import { seedDemo } from './seed.js';

const env = process.env;
const port = Number(env.PORT ?? 3000);

if (env.NODE_ENV === 'production' && (!env.JWT_SECRET || !env.PLATFORM_ADMIN_KEY || !env.DATABASE_URL)) {
  console.error('U produkciji su obavezni JWT_SECRET, PLATFORM_ADMIN_KEY i DATABASE_URL.');
  process.exit(1);
}

const db = await openDb({ url: env.DATABASE_URL, pgliteDir: env.DATABASE_URL ? undefined : (env.PGLITE_DIR ?? './data') });
if (env.SEED_DEMO === '1') console.log(await seedDemo(db));

const app = buildApp({
  db,
  jwtSecret: env.JWT_SECRET ?? 'dev-secret-promijeni-me',
  platformAdminKey: env.PLATFORM_ADMIN_KEY ?? 'dev-platform-key',
  door: httpRelayDoor,
  payments: mockPayments(env.PUBLIC_URL ?? `http://localhost:${port}`),
  coach: env.ANTHROPIC_API_KEY ? anthropicCoach(env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5') : ruleBasedCoach,
  logger: true,
});

await app.listen({ port, host: '0.0.0.0' });
