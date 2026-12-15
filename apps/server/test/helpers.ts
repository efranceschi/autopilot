import { randomBytes } from "node:crypto";
import pg from "pg";
import { buildServer, type ServerOptions } from "../src/app.js";
import { Db, migrate } from "../src/db/db.js";

const SUPER = process.env.AUTOPILOT_TEST_PG_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";
const OWNER_PW = "owner-test";
const APP_PW = "app-test";

export async function postgresAvailable() {
  const c = new pg.Client({ connectionString: SUPER, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

function withDb(url: string, db: string, user?: string, password?: string) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
}

/** Fresh database with the two roles and all migrations; dropped by the returned cleanup. */
export async function freshDatabase() {
  const name = `autopilot_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: SUPER });
  await admin.connect();
  // Test files run in parallel: one of them at a time sets up the shared roles.
  await admin.query("SELECT pg_advisory_lock(424242)");
  for (const [role, pw] of [["autopilot_owner", OWNER_PW], ["autopilot_app", APP_PW]] as const) {
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (!exists.rowCount) await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    else await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD '${pw}'`);
  }
  await admin.query("SELECT pg_advisory_unlock(424242)");
  await admin.query(`CREATE DATABASE ${name} OWNER autopilot_owner`);
  await admin.end();
  await migrate(withDb(SUPER, name, "autopilot_owner", OWNER_PW));
  const db = Db.connect(withDb(SUPER, name, "autopilot_app", APP_PW), 5);
  return {
    db,
    async drop() {
      await db.close();
      const a = new pg.Client({ connectionString: SUPER });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** A running server on a random port, plus a tiny cookie-aware HTTP client per user. */
export async function startServer(db: Db, extra: Partial<ServerOptions> = {}) {
  const opts: ServerOptions = { db, publicUrl: "http://127.0.0.1:0", heartbeatSec: 1, signup: "open", ...extra };
  const server = await buildServer(opts);
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.app.server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  opts.publicUrl = base;
  return { ...server, base, client: () => new Client(base) };
}

export class Client {
  cookie = "";
  constructor(readonly base: string) {}

  async req(method: string, path: string, body?: unknown) {
    const res = await fetch(this.base + path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!;
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}) => this.req("POST", p, b);
  put = (p: string, b: unknown) => this.req("PUT", p, b);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);
  del = (p: string) => this.req("DELETE", p);

  async signup(email: string, extra: Record<string, unknown> = {}) {
    const r = await this.post("/api/auth/signup", { email, password: "correct horse battery", name: email.split("@")[0], ...extra });
    if (r.status !== 201) throw new Error(`signup ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { userId: string; orgId: string };
  }
}

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}
