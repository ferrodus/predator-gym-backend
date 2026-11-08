import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Pokreće fn u transakciji; greška = ROLLBACK. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const here = dirname(fileURLToPath(import.meta.url));

/**
 * DATABASE_URL zadan  -> pravi PostgreSQL (produkcija).
 * DATABASE_URL prazan -> PGlite (Postgres u procesu), podaci u PGLITE_DIR ili u memoriji.
 */
export async function openDb(opts: { url?: string; pgliteDir?: string } = {}): Promise<Db> {
  let db: Db;
  if (opts.url) {
    const pg = await import('pg');
    const pool = new pg.default.Pool({ connectionString: opts.url });
    db = {
      async query(sql, params = []) { return (await pool.query(sql, params as any[])).rows; },
      async tx(fn) {
        const client = await pool.connect();
        const inner: Db = {
          async query(sql, params = []) { return (await client.query(sql, params as any[])).rows; },
          tx: (f) => f(inner),
          close: async () => {},
        };
        try {
          await client.query('BEGIN');
          const out = await fn(inner);
          await client.query('COMMIT');
          return out;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = opts.pgliteDir ? new PGlite(opts.pgliteDir) : new PGlite();
    db = {
      async query(sql, params = []) { return (await lite.query(sql, params as any[])).rows as any[]; },
      async tx(fn) {
        return lite.transaction(async (t) => {
          const inner: Db = {
            async query(sql, params = []) { return (await t.query(sql, params as any[])).rows as any[]; },
            tx: (f) => f(inner),
            close: async () => {},
          };
          return fn(inner);
        }) as any;
      },
      close: () => lite.close(),
    };
  }
  await migrate(db);
  return db;
}

async function migrate(db: Db) {
  const sql = readFileSync(join(here, 'schema.sql'), 'utf8');
  // izvrši naredbu po naredbu (PGlite.query prima jednu naredbu)
  for (const stmt of sql.split(/;\s*\n/).map((s) => s.replace(/--.*$/gm, '').trim()).filter(Boolean)) {
    await db.query(stmt);
  }
}

export async function one<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await db.query<T>(sql, params))[0];
}
