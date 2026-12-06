import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { PGlite, types as pgliteTypes } from '@electric-sql/pglite';

/**
 * Tiny database interface. Production uses PostgreSQL (Supabase) through `pg`.
 * Tests use PGlite, a real PostgreSQL engine compiled to WASM that runs in-process, so
 * tests need no server and cost nothing, yet still exercise real Postgres SQL and constraints.
 */
export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Database extends Queryable {
  /** Run fn inside one transaction. Commits on success, rolls back if fn throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

function migrationSql(): string {
  return readFileSync(join(MIGRATIONS_DIR, '001_init.sql'), 'utf8');
}

// ---------------------------------------------------------------- PostgreSQL (pg)

// bigint columns come back as strings by default; all of ours are safely inside Number range.
pg.types.setTypeParser(20, (v: string) => Number(v));

export class PgDatabase implements Database {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
    this.pool = new pg.Pool({
      connectionString,
      max: 5,
      // Supabase requires TLS. Its pooler certificate chain is not in Node's default store.
      ssl: local ? false : { rejectUnauthorized: false },
    });
  }

  async query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query(sql, params)).rows as T[];
  }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        query: async <R = Row>(sql: string, params: unknown[] = []) =>
          (await client.query(sql, params)).rows as R[],
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

// ---------------------------------------------------------------- PGlite (tests / zero-setup demo)

export class PgliteDatabase implements Database {
  private db: PGlite;

  constructor() {
    this.db = new PGlite({
      parsers: { [pgliteTypes.INT8]: (v: string) => Number(v) },
    });
  }

  async query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).rows;
  }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.transaction((t) =>
      fn({ query: async <R = Row>(sql: string, params: unknown[] = []) => (await t.query<R>(sql, params)).rows }),
    );
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

/** Create the schema and seed data. Idempotent. */
export async function migrate(db: Database): Promise<void> {
  const sql = migrationSql();
  if (db instanceof PgliteDatabase) {
    await db.exec(sql);
  } else {
    // Multi-statement script: one simple-protocol query, atomic as a single implicit transaction.
    await db.query(sql);
  }
}

export const SEED_CALLER_PHONE = '+910000000001';
export const SEED_LISTENER_PHONE = '+910000000002';

/** Constraint name of a unique violation (Postgres code 23505), or null. */
export function uniqueViolation(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' ? (e.constraint ?? '') : null;
}
