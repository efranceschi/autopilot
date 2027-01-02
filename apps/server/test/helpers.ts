import { randomBytes } from "node:crypto";
import pg from "pg";
import { buildServer, type ServerOptions } from "../src/app.js";
import { Db, migrate } from "../src/db/db.js";
import { withPayer } from "../src/payer.js";
import { startMockIdp } from "./oidc-mock.js";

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

/** A running server on a random port, with its own mock OIDC provider, plus a tiny cookie-aware HTTP client per user. */
export async function startServer(db: Db, { holdReleases = false, ...extra }: Partial<ServerOptions> & { holdReleases?: boolean } = {}) {
  const idp = await startMockIdp();
  const opts: ServerOptions = { db, publicUrl: "http://127.0.0.1:0", heartbeatSec: 1, signup: "open", oidc: idp.options, signInPort: null, requirements: false, ...extra };
  const server = await buildServer(opts);
  server.app.addHook("onClose", () => idp.close());
  // Hooks only register before listening; the loop starts after it.
  let stopStarting = async () => {};
  server.app.addHook("onClose", () => stopStarting());
  await server.app.listen({ port: Number(new URL(opts.publicUrl).port), host: "127.0.0.1" });
  const addr = server.app.server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  opts.publicUrl = base;
  if (!holdReleases) stopStarting = startReleases(db, server);
  return { ...server, base, idp, client: () => new Client(base) };
}

/**
 * Releases wait for a person to start them. Tests about something else get a person who starts each one as soon
 * as it waits; tests about the planning itself ask for `holdReleases`.
 */
function startReleases(db: Db, server: Awaited<ReturnType<typeof buildServer>>) {
  let closed = false;
  const loop = (async () => {
    while (!closed) {
      const rows = await db.pool
        .query("SELECT a.project_id, u.id AS user_id FROM users u, LATERAL user_awaiting_releases(u.id) a JOIN user_projects(u.id) p ON p.id = a.project_id AND p.owner")
        .then((r) => r.rows, () => []);
      for (const r of rows) await withPayer(r.user_id, () => server.engine.startPlanned(r.project_id, r.user_id)).catch(() => {});
      await new Promise((r) => setTimeout(r, 40));
    }
  })();
  return async () => { closed = true; await loop; };
}

export class Client {
  readonly cookies = new Map<string, string>();
  constructor(readonly base: string) {}

  get cookie() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  /** Sends a request to the server (or, with an absolute URL, elsewhere without cookies). Never follows redirects. */
  async raw(method: string, path: string, body?: unknown) {
    const ours = !/^https?:/.test(path) || path.startsWith(this.base);
    const res = await fetch(ours && !path.startsWith("http") ? this.base + path : path, {
      method,
      redirect: "manual",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(ours && this.cookies.size ? { cookie: this.cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (ours) {
      for (const set of res.headers.getSetCookie()) {
        const [pair, ...attrs] = set.split(";");
        const [k, v] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
        const expired = !v || attrs.some((a) => /^\s*(max-age=0|expires=thu, 01 jan 1970)/i.test(a));
        if (expired) this.cookies.delete(k.trim());
        else this.cookies.set(k.trim(), v);
      }
    }
    return res;
  }

  async req(method: string, path: string, body?: unknown) {
    const res = await this.raw(method, path, body);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}) => this.req("POST", p, b);
  put = (p: string, b: unknown) => this.req("PUT", p, b);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);
  del = (p: string) => this.req("DELETE", p);

  /**
   * Logs in through the OIDC provider as `email`, following every redirect.
   * Returns where the browser ends up on our server (e.g. "/" or "/?login_error=...").
   */
  async oidcLogin(email: string, extra: { inviteToken?: string } = {}) {
    const q = new URLSearchParams({ login_hint: email });
    if (extra.inviteToken) q.set("invite", extra.inviteToken);
    let next = `/api/auth/oidc/start?${q}`;
    for (let i = 0; i < 5; i++) {
      const res = await this.raw("GET", next);
      await res.arrayBuffer();
      const loc = res.headers.get("location");
      if (res.status !== 302 || !loc) throw new Error(`oidc login: ${res.status} at ${next}`);
      if (loc.startsWith("/")) return loc;
      next = loc;
    }
    throw new Error("oidc login: too many redirects");
  }

  /** A new account through OIDC; fails unless it ends logged in. */
  async signup(email: string, extra: { inviteToken?: string } = {}) {
    const end = await this.oidcLogin(email, extra);
    if (end !== "/") throw new Error(`signup refused: ${decodeURIComponent(end)}`);
    const me = await this.get("/api/me");
    return { userId: me.body.user.id as string, isAdmin: me.body.user.isAdmin as boolean };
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

/** Makes a user a server administrator straight in the database (as the first account would be). */
export async function makeAdmin(db: Db, userId: string) {
  await db.one("UPDATE users SET is_admin = true WHERE id = $1", [userId]);
}

/**
 * The whole project as one object, for tests: the lifecycle (which carries only the
 * current release's tasks) plus every release's tasks, every issue, reviews and gates.
 */
export async function projectView(c: Client, base: string): Promise<any> {
  // The parts come from several calls: read until two reads agree, so a test never mixes states.
  let last = JSON.stringify(await readView(c, base));
  for (let i = 0; i < 20; i++) {
    const now = JSON.stringify(await readView(c, base));
    if (now === last) return JSON.parse(now);
    last = now;
  }
  return JSON.parse(last);
}

async function readView(c: Client, base: string): Promise<any> {
  const issues: any[] = [];
  for (const status of ["open", "scheduled", "done", "rejected"]) {
    const r = await c.get(`${base}/issues?status=${status}&limit=200`);
    if (r.status !== 200) return (await c.get(`${base}/lifecycle`)).body;
    issues.push(...r.body.items);
  }
  issues.sort((a, b) => b.key.localeCompare(a.key));
  // Quality shows the last round of each review and gate; every round is read back here.
  const quality = (await c.get(`${base}/quality`)).body;
  const reviews: any[] = [];
  for (const r of quality.reviews) reviews.push(...(await c.get(`${base}/quality/rounds?target=${encodeURIComponent(r.target)}`)).body.rounds);
  const gates: any[] = [];
  for (let offset = 0; offset < quality.gates.total; offset += quality.gates.limit) {
    const page = offset ? (await c.get(`${base}/quality?offset=${offset}`)).body.gates : quality.gates;
    for (const g of page.items) gates.push(...(await c.get(`${base}/quality/rounds?milestone=${g.milestoneId}`)).body.rounds);
  }
  const byTime = (a: any, b: any) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : String(a.label ?? a.target).localeCompare(String(b.label ?? b.target)) || a.round - b.round;
  reviews.sort(byTime);
  gates.sort(byTime);
  const backlog = (await c.get(`${base}/backlog`)).body;
  const plan: any[] = [];
  for (const r of backlog.releases) {
    const rel = (await c.get(`${base}/backlog/releases/${r.seq}`)).body;
    for (const m of rel.milestones) {
      const items = m.items ?? (await c.get(`${base}/backlog/releases/${r.seq}?milestone=${m.seq}`)).body.tasks;
      // The Quality milestone moved to the end of the release between the two calls: the next read gets it whole.
      if (!items) continue;
      plan.push(...items);
    }
  }
  const l: any = (await c.get(`${base}/lifecycle`)).body;
  return { ...l, plan, issues, reviews, gates };
}
