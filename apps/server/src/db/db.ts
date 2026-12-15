import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Client = pg.PoolClient;

/**
 * Database access. `tx(projectId, fn)` runs fn in a transaction with
 * app.project_id set, so RLS only shows rows of that project; with a null
 * project only global tables (users, sessions, machines, audit) and the
 * SECURITY DEFINER functions are usable.
 */
export class Db {
  constructor(readonly pool: pg.Pool) {}

  static connect(url: string, max = 10) {
    return new Db(new pg.Pool({ connectionString: url, max }));
  }

  async tx<T>(projectId: string | null, fn: (c: Client) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      if (projectId) await c.query("SELECT set_config('app.project_id', $1, true)", [projectId]);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** One statement outside any project (global tables and definer functions only). */
  async one<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const r = await this.pool.query(sql, params);
    return r.rows[0] as T | undefined;
  }

  async close() {
    await this.pool.end();
  }
}

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations", import.meta.url));

/** Applies pending migrations in file-name order. Must run as the schema owner role. */
export async function migrate(ownerUrl: string) {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(`${MIGRATIONS_DIR}/${file}`, "utf8"));
        await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
}
