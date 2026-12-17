import type { Db } from "./db/db.js";

/** Most steps (Claude Code runs) the server accepts at once; also the most tasks a project may run together. */
export const MAX_PARALLEL_LIMIT = 32;

/** Settings of the whole server that administrators change from the interface. */
export class ServerSettings {
  private parallel: number;

  constructor(
    private readonly db: Db,
    /** The value when no administrator chose one (AUTOPILOT_MAX_STEPS, default 4). */
    readonly defaultParallel: number,
    private readonly applyParallel: (n: number) => void,
  ) {
    this.parallel = defaultParallel;
  }

  /** Reads the stored values and applies them. */
  async load() {
    const r = await this.db.one<{ value: unknown }>("SELECT value FROM server_settings WHERE key = 'max_parallel'");
    const n = Number(r?.value);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_PARALLEL_LIMIT) this.setLocal(n);
  }

  get maxParallel() {
    return this.parallel;
  }

  async setMaxParallel(n: number) {
    await this.db.pool.query(
      `INSERT INTO server_settings(key, value) VALUES ('max_parallel', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
      [JSON.stringify(n)],
    );
    this.setLocal(n);
  }

  private setLocal(n: number) {
    this.parallel = n;
    this.applyParallel(n);
  }
}
