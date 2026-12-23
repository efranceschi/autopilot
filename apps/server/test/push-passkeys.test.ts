/**
 * The installed app: notices on the phone when something starts needing a person (once per item,
 * in the device's language, gone subscriptions forgotten), and signing in with a passkey made by a
 * software authenticator (registration, sign-in, a wrong signature, a disabled account, removal).
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PushSubscriptionJson } from "../src/push.js";
import { deviceName } from "../src/routes/passkeys.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

// ---- a tiny CBOR encoder (maps, byte strings, text, integers): enough for an attestation ----
function cborHead(major: number, n: number) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
function cbor(v: unknown): Buffer {
  if (typeof v === "number") return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([cborHead(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: unsupported");
}
const b64u = (b: Buffer) => b.toString("base64url");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

/** A passkey that lives in the test: makes the browser's answers to the server's challenges. */
class SoftAuthenticator {
  readonly credId = randomBytes(32);
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject };
  private counter = 0;
  constructor(
    private readonly rpID: string,
    private readonly origin: string,
  ) {
    this.key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  }
  get id() {
    return b64u(this.credId);
  }
  private clientData(type: string, challenge: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }
  register(options: { challenge: string }) {
    const jwk = this.key.publicKey.export({ format: "jwk" });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    // flags: user present (0x01), user verified (0x04), attested credential data (0x40)
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, this.credId, cose]);
    const attestationObject = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64u(this.clientData("webauthn.create", options.challenge)), attestationObject: b64u(attestationObject), transports: ["internal"] },
    };
  }
  authenticate(options: { challenge: string }, { forge = false } = {}) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++this.counter);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x05]), count]);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge);
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), forge ? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey : this.key.privateKey);
    return {
      id: this.id, rawId: this.id, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) },
    };
  }
}

describe.skipIf(!pgUp)("installed app: notices and passkeys", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let adminId: string;
  let projectId: string;
  let machineId: string;
  const sent: { endpoint: string; message: Record<string, unknown> }[] = [];
  const gone = new Set<string>();

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      pushDebounceMs: 20,
      pushSweepMs: 0,
      pushSend: async (sub: PushSubscriptionJson, payload: string) => {
        if (gone.has(sub.endpoint)) throw Object.assign(new Error("gone"), { statusCode: 410 });
        sent.push({ endpoint: sub.endpoint, message: JSON.parse(payload) });
        return 201;
      },
    });
    admin = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    projectId = (await admin.post("/api/projects", { key: "push-app", name: "Avisos" })).body.id;
    machineId = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('m', 'x') RETURNING id")).rows[0].id;
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  const sub = (n: number) => ({ endpoint: `https://push.example.com/${n}`, keys: { p256dh: "p".repeat(20), auth: "a".repeat(16) } });

  it("serves the service worker and a manifest that makes the app installable", async () => {
    const sw = await fetch(`${srv.base}/sw.js`);
    expect(sw.status).toBe(200);
    expect(await sw.text()).toContain('addEventListener("push"');
    const m = await (await fetch(`${srv.base}/site.webmanifest`)).json();
    expect(m.display).toBe("standalone");
    expect(m.icons.some((i: { sizes: string }) => i.sizes === "512x512")).toBe(true);
  });

  it("turns notices on with a confirmation, and refuses what is not a push service", async () => {
    const key = await admin.get("/api/push/key");
    expect(key.body.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect((await srv.client().get("/api/push/key")).status).toBe(401);
    expect((await admin.post("/api/push/subscribe", { subscription: { ...sub(1), endpoint: "http://evil.example.com" } })).status).toBe(400);
    const r = await admin.post("/api/push/subscribe", { subscription: sub(1), lang: "pt-BR" });
    expect(r.body.sent).toBe(true);
    expect(sent.at(-1)).toMatchObject({ endpoint: sub(1).endpoint, message: { title: "Avisos ligados", tag: "hello" } });
  });

  it("sends a notice once when something starts needing the person, in the device's language", async () => {
    await admin.post("/api/push/subscribe", { subscription: sub(2), lang: "en" });
    sent.length = 0;
    let stepId = "";
    await env.db.tx(projectId, async (c) => {
      stepId = (await c.query("INSERT INTO steps(project_id, machine_id, type) VALUES ($1, $2, 'interview') RETURNING id", [projectId, machineId])).rows[0].id;
      await c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1, $2, 'q1', 'question', '{}')", [projectId, stepId]);
    });
    // Any change the server tells the pages about makes it look.
    const { forgetNotifications } = await import("../src/notifications.js");
    forgetNotifications();
    // The queued step with no agent online also needs the administrator.
    await until(() => sent.length >= 4);
    const of = (n: number, title: string) => sent.find((s) => s.endpoint === sub(n).endpoint && s.message.title === title)?.message;
    expect(of(2, "No agent online")).toMatchObject({ url: "/#/machines" });
    const pt = of(1, "Responder perguntas")!;
    const en = of(2, "Answer questions")!;
    expect(pt).toMatchObject({ title: "Responder perguntas", body: "Avisos", url: `/#/inbox/${projectId}/question/${stepId}` });
    expect(en).toMatchObject({ title: "Answer questions", body: "Avisos" });
    expect(en.count).toBeGreaterThanOrEqual(1);

    // Looking again sends nothing new.
    forgetNotifications();
    await new Promise((r) => setTimeout(r, 200));
    expect(sent.length).toBe(4);
  });

  it("tells again what still waits after 30 min, 2 h and 8 h, and then stops", async () => {
    const { forgetNotifications } = await import("../src/notifications.js");
    const look = async () => {
      sent.length = 0;
      forgetNotifications();
      await new Promise((r) => setTimeout(r, 250));
      return sent.filter((s) => s.endpoint === sub(1).endpoint).map((s) => [s.message.title, s.message.body]);
    };
    // The first notice as if it had gone out this many minutes ago.
    const age = (min: number) => env.db.pool.query("UPDATE push_sent SET sent_at = now() - make_interval(mins => $1) WHERE key NOT LIKE '%|lembrete%'", [min]);
    await age(29);
    expect(await look()).toEqual([]);
    await age(31);
    // Only what a person answers comes back: not the agent that is offline.
    expect(await look()).toEqual([["Ainda espera: Responder perguntas", "Avisos · um passo está parado"]]);
    expect(await look()).toEqual([]);
    // The server was off at 2 h: at 9 h it sends one reminder, not two.
    await age(540);
    expect(await look()).toHaveLength(1);
    expect(sent.find((s) => s.endpoint === sub(2).endpoint)?.message).toMatchObject({ title: "Still waiting: Answer questions", body: "Avisos · a step is stopped" });
    await age(3000);
    expect(await look()).toEqual([]);
    // Answered: nothing more to say.
    await env.db.pool.query("DELETE FROM push_sent WHERE key LIKE '%|lembrete%'");
    await env.db.tx(projectId, (c) => c.query("UPDATE step_asks SET answered_at = now() WHERE ask_id = 'q1'"));
    expect(await look()).toEqual([]);
  });

  it("forgets a device whose push service says the subscription is gone", async () => {
    gone.add(sub(2).endpoint);
    await env.db.tx(projectId, async (c) => {
      const s = (await c.query("INSERT INTO steps(project_id, machine_id, type) VALUES ($1, $2, 'interview') RETURNING id", [projectId, machineId])).rows[0].id;
      await c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1, $2, 'q2', 'permission', '{}')", [projectId, s]);
    });
    const { forgetNotifications } = await import("../src/notifications.js");
    forgetNotifications();
    await until(async () => !(await env.db.one("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [sub(2).endpoint])));
    expect(sent.at(-1)!.message.title).toBe("Autorizar um comando");
    // Turning off on a device removes only that device.
    await admin.post("/api/push/unsubscribe", { endpoint: sub(1).endpoint });
    expect(await env.db.one("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [sub(1).endpoint])).toBeUndefined();
  });

  it("registers a passkey and signs in with it; a forged signature or a disabled account does not", async () => {
    const u = new URL(srv.base);
    const auth = new SoftAuthenticator(u.hostname, u.origin);
    expect((await srv.client().get("/api/auth/config")).body.passkeys).toBe(true);

    const opts = await admin.post("/api/me/passkeys/options");
    expect(opts.status).toBe(200);
    expect(opts.body.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const reg = await admin.post("/api/me/passkeys", { response: auth.register(opts.body) });
    expect(reg.status).toBe(200);
    // A challenge is used once.
    expect((await admin.post("/api/me/passkeys", { response: auth.register(opts.body) })).status).toBe(400);
    expect((await admin.get("/api/me")).body.passkeys).toBe(1);

    // A new browser signs in with it.
    const phone = srv.client();
    const o = await phone.post("/api/auth/passkey/options");
    expect(o.body.userVerification).toBe("required");
    expect((await phone.post("/api/auth/passkey", { response: auth.authenticate(o.body) })).status).toBe(200);
    expect((await phone.get("/api/me")).body.user.id).toBe(adminId);
    expect((await env.db.one("SELECT last_used_at FROM passkeys WHERE id = $1", [auth.id])).last_used_at).toBeTruthy();

    const thief = srv.client();
    const o2 = await thief.post("/api/auth/passkey/options");
    expect((await thief.post("/api/auth/passkey", { response: auth.authenticate(o2.body, { forge: true }) })).status).toBe(401);
    expect((await thief.get("/api/me")).status).toBe(401);
    // Without a challenge of its own, an answer is refused.
    expect((await srv.client().post("/api/auth/passkey", { response: auth.authenticate(o2.body) })).status).toBe(400);

    await env.db.one("UPDATE users SET disabled_at = now() WHERE id = $1", [adminId]);
    const later = srv.client();
    const o3 = await later.post("/api/auth/passkey/options");
    expect((await later.post("/api/auth/passkey", { response: auth.authenticate(o3.body) })).status).toBe(401);
    await env.db.one("UPDATE users SET disabled_at = NULL WHERE id = $1", [adminId]);

    const list = await admin.get("/api/me/passkeys");
    expect(list.body.passkeys).toHaveLength(1);
    expect((await admin.del(`/api/me/passkeys/${encodeURIComponent(auth.id)}`)).status).toBe(200);
    const o4 = await later.post("/api/auth/passkey/options");
    expect((await later.post("/api/auth/passkey", { response: auth.authenticate(o4.body) })).status).toBe(401);
  });

  it("names a passkey after the device", () => {
    expect(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("iPhone");
    expect(deviceName("Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBe("Android");
    expect(deviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)")).toBe("Mac");
    expect(deviceName("")).toBe("Passkey");
  });
});
