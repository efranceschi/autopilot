/**
 * Databricks sign-in with OAuth (U2M), with Databricks' own public client and
 * PKCE: the person pastes back the localhost address the browser landed on,
 * the server renews the hour-long access token by itself (one renewal at a
 * time, since each refresh token works once), a long step reads the current
 * token through Claude Code's apiKeyHelper, and a step whose session ended
 * waits for a new sign-in and goes on with the same conversation.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CLIENT_ID, readPasted, REDIRECT_URI, startSignIn } from "../src/databricks-oauth.js";
import { MODEL_DENIED, pickModels, type RunCredential } from "../src/model-provider.js";
import { runClaude } from "../src/runner/claude.js";
import type { StepContext } from "../src/runner/executor.js";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

describe("the sign-in's address and the pasted one", () => {
  it("asks Databricks' own client for a code, with PKCE", () => {
    const s = startSignIn("https://dbc-1.cloud.databricks.com");
    const u = new URL(s.url);
    expect(`${u.origin}${u.pathname}`).toBe("https://dbc-1.cloud.databricks.com/oidc/v1/authorize");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: REDIRECT_URI,
      scope: "all-apis offline_access",
      state: s.state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(s.verifier).digest("base64url"),
    });
    expect(startSignIn("https://x").state).not.toBe(s.state);
  });

  it("reads the code from the whole address or its query, and says what is wrong", () => {
    expect(readPasted(" http://localhost:8020/?code=dcod-1&state=abc ")).toEqual({ code: "dcod-1", state: "abc" });
    expect(readPasted("?code=dcod-1&state=abc")).toEqual({ code: "dcod-1", state: "abc" });
    expect(readPasted("code=dcod-1&state=abc")).toEqual({ code: "dcod-1", state: "abc" });
    expect(() => readPasted("http://localhost:8020/?error=access_denied&error_description=Nope")).toThrow(/recusou o login: Nope/);
    expect(() => readPasted("http://localhost:8020/")).toThrow(/não tem o código/);
  });
});

const pgUp = await postgresAvailable();

/** What the fake workspace offers in system.ai. */
const SERVICES = ["system.ai.claude-opus-4-5", "system.ai.llama-4", "system.ai.claude-opus-5-5", "system.ai.claude-sonnet-5-5", "system.ai.claude-haiku-5-5"];

describe("picking a model per level from a gateway's list", () => {
  it("takes the newest of each family, and keeps the current name when none matches", () => {
    const current = { strong: "a", medium: "b", fast: "c" };
    expect(pickModels(SERVICES, current)).toEqual({ strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" });
    expect(pickModels(["claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5"], current)).toEqual({ strong: "claude-fable-5-2", medium: "b", fast: "claude-haiku-5-5" });
    expect(pickModels([], current)).toEqual(current);
  });
});

/**
 * A Databricks workspace: its OAuth token endpoint (codes, single-use refresh
 * tokens) and its AI Gateway in the Anthropic Messages format, which takes
 * only the newest access token.
 */
async function fakeWorkspace() {
  const w = {
    challenges: new Map<string, string>(),
    /** Refresh tokens still good. */
    refresh: new Set<string>(),
    access: "",
    n: 0,
    /** Refreshes made, and gateway requests with the token they carried. */
    refreshes: 0,
    asked: [] as { auth?: string; apiKey?: string }[],
    /** Access tokens revoked on the Databricks side: the gateway refuses them. */
    revoked: new Set<string>(),
    /** Refreshes fail as for a session that ended. */
    sessionOver: false,
    /** The gateway's budget ran out: every request gets a 403. */
    budgetOver: false,
  };
  const issue = () => {
    w.n++;
    w.access = `dbx-access-${w.n}`;
    const refresh = `dbx-refresh-${w.n}`;
    w.refresh.add(refresh);
    return { access_token: w.access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" };
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const url = req.url ?? "";
      const json = (status: number, body: object) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
      if (url === "/oidc/v1/token") {
        const f: Record<string, string> = Object.fromEntries(new URLSearchParams(raw));
        if (f.client_id !== CLIENT_ID) return json(400, { error: "invalid_client" });
        if (f.grant_type === "authorization_code") {
          const challenge = w.challenges.get(f.code ?? "");
          w.challenges.delete(f.code ?? "");
          if (!challenge || f.redirect_uri !== REDIRECT_URI || createHash("sha256").update(f.code_verifier ?? "").digest("base64url") !== challenge)
            return json(400, { error: "invalid_grant", error_description: "bad code" });
          return json(200, issue());
        }
        if (f.grant_type === "refresh_token") {
          w.refreshes++;
          // Slow enough that two renewals at once would both use the same token.
          await new Promise((r) => setTimeout(r, 50));
          if (w.sessionOver || !w.refresh.delete(f.refresh_token ?? "")) return json(400, { error: "invalid_grant", error_description: "refresh token is invalid" });
          return json(200, issue());
        }
        return json(400, { error: "unsupported_grant_type" });
      }
      if (url.startsWith("/api/2.1/unity-catalog/model-services")) {
        if (req.headers.authorization !== `Bearer ${w.access}`) return json(401, { error_code: "UNAUTHENTICATED" });
        const q = new URL(url, "http://x").searchParams;
        if (q.get("parent") !== "schemas/system.ai") return json(400, { error_code: "INVALID_PARAMETER_VALUE" });
        // Two pages, to follow next_page_token.
        if (!q.get("page_token")) return json(200, { model_services: SERVICES.slice(0, 2).map((n) => ({ name: `model-services/${n}` })), next_page_token: "p2" });
        return json(200, { model_services: SERVICES.slice(2).map((n) => ({ name: `model-services/${n}` })) });
      }
      if (url.startsWith("/ai-gateway/anthropic/v1/messages")) {
        w.asked.push({ auth: req.headers.authorization, apiKey: req.headers["x-api-key"] as string | undefined });
        if (w.revoked.has(w.access) || req.headers.authorization !== `Bearer ${w.access}`) {
          return json(401, { type: "error", error: { type: "authentication_error", message: "Invalid access token" } });
        }
        if (w.budgetOver) {
          return json(403, { type: "error", error: { type: "permission_error", message: BUDGET } });
        }
        let body: any = {};
        try {
          body = JSON.parse(raw);
        } catch {}
        const last = body.messages?.at(-1);
        const answered = Array.isArray(last?.content) && last.content.some((b: any) => b.type === "tool_result");
        const wantsTool = !answered && (body.tools ?? []).some((t: any) => t.name === "StructuredOutput");
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        if (wantsTool) {
          ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${w.asked.length}`, name: "StructuredOutput", input: {} } });
          ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"ok": true}' } });
        } else {
          ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
        }
        ev("content_block_stop", { index: 0 });
        ev("message_delta", { delta: { stop_reason: wantsTool ? "tool_use" : "end_turn" }, usage: { output_tokens: 2 } });
        ev("message_stop", {});
        return res.end();
      }
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return Object.assign(w, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  });
}

const BUDGET = 'Budget "ai-devtools-prod-runaway (daily)" (0650a9b3) has reached its limit of $1000. To continue, contact an admin to increase the budget or use a different budget.';

describe.skipIf(!pgUp)("Databricks with OAuth", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let ws: Awaited<ReturnType<typeof fakeWorkspace>>;
  let home: string;
  let me: Client;
  let meId: string;
  const models = { strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" };

  beforeAll(async () => {
    env = await freshDatabase();
    ws = await fakeWorkspace();
    home = await mkdtemp(join(tmpdir(), "autopilot-oauth-"));
    srv = await startServer(env.db, { anthropicEnv: { PATH: process.env.PATH, HOME: home } });
    me = srv.client();
    meId = (await me.signup("eu@example.com")).userId;
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await ws?.close();
    await env?.drop();
    if (home) await rm(home, { recursive: true, force: true });
  });

  /** The person's whole sign-in: open the page, sign in at Databricks, paste the address back. */
  async function signIn() {
    const start = await me.post("/api/me/claude-credential/oauth/start", { baseUrl: ws.url, models });
    expect(start.status).toBe(200);
    const u = new URL(start.body.url);
    expect(u.origin).toBe(ws.url);
    const code = `dcod-${Math.random().toString(36).slice(2)}`;
    ws.challenges.set(code, u.searchParams.get("code_challenge")!);
    return me.post("/api/me/claude-credential/oauth/finish", { address: `${REDIRECT_URI}/?code=${code}&state=${u.searchParams.get("state")}` });
  }

  it("refuses an address from another sign-in, or with no sign-in started", async () => {
    expect((await me.post("/api/me/claude-credential/oauth/finish", { address: `${REDIRECT_URI}/?code=x&state=y` })).body.error).toMatch(/não foi iniciado/);
    await me.post("/api/me/claude-credential/oauth/start", { baseUrl: ws.url, models });
    expect((await me.post("/api/me/claude-credential/oauth/finish", { address: `${REDIRECT_URI}/?code=x&state=other` })).body.error).toMatch(/outro login/);
    expect((await me.post("/api/me/claude-credential/oauth/start", { baseUrl: "ftp://x", models })).status).toBe(400);
  });

  it("signs in, keeps the tokens hidden and runs with the access token", async () => {
    const r = await signIn();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ configured: true, kind: "databricks", auth: "oauth", expired: false, baseUrl: `${ws.url}/ai-gateway/anthropic`, tokenHint: "OAuth" });
    expect(JSON.stringify(r.body)).not.toContain("dbx-");
    const run = (await srv.credentials.forUser(meId)) as RunCredential;
    expect(run.env).toMatchObject({ ANTHROPIC_BASE_URL: `${ws.url}/ai-gateway/anthropic`, ANTHROPIC_AUTH_TOKEN: ws.access, ANTHROPIC_DEFAULT_OPUS_MODEL: models.strong });
    expect(run.oauth).toBeDefined();
    // A wrong code is refused with the way out.
    const start = await me.post("/api/me/claude-credential/oauth/start", { baseUrl: ws.url, models });
    const bad = await me.post("/api/me/claude-credential/oauth/finish", { address: `${REDIRECT_URI}/?code=nope&state=${new URL(start.body.url).searchParams.get("state")}` });
    expect(bad.body.error).toMatch(/recusou o código.*Entrar com Databricks de novo/);
    // Changing the models keeps the sign-in.
    expect((await me.put("/api/me/claude-credential", { kind: "databricks", models: { ...models, fast: "a.b.haiku" } })).body).toMatchObject({ auth: "oauth", models: { fast: "a.b.haiku" } });
    expect((await me.put("/api/me/claude-credential", { kind: "databricks", baseUrl: "https://other.cloud.databricks.com" })).body.error).toMatch(/outro workspace/);
  });

  it("Testar goes through the gateway with the access token", async () => {
    const t = await me.post("/api/me/claude-credential/test");
    expect(t.body).toMatchObject({ ok: true });
    expect(ws.asked.at(-1)).toMatchObject({ auth: `Bearer ${ws.access}` });
  }, 180_000);

  it("renews the access token before it ends, one renewal at a time", async () => {
    const before = ws.access;
    expect(await srv.credentials.accessToken(meId)).toBe(before);
    expect(ws.refreshes).toBe(0);
    await env.db.pool.query("UPDATE model_provider SET oauth_expires_at = now() + interval '1 minute' WHERE user_id = $1", [meId]);
    // Several runs at once: each refresh token works once, and none is wasted.
    const got = await Promise.all(Array.from({ length: 4 }, () => srv.credentials.accessToken(meId)));
    expect(new Set(got)).toEqual(new Set([ws.access]));
    expect(ws.access).not.toBe(before);
    expect(ws.refreshes).toBe(1);
    expect((await me.get("/api/me/claude-credential")).body.expired).toBe(false);
  });

  /** A step's context, enough for runClaude with no tools. */
  function stepContext(onIdle: () => Promise<void> = async () => {}) {
    const statuses: string[] = [];
    const idled: number[] = [];
    const holds: unknown[] = [];
    const ctx = {
      hold: (h: unknown) => holds.push(h),
      step: { limits: { maxTurns: 5 } },
      machine: { call: async () => { throw new Error("no file"); } },
      cwd: "/w",
      path: posix,
      signal: new AbortController().signal,
      emit: (kind: string, text: string) => kind === "status" && statuses.push(text),
      claudeCredential: () => srv.credentials.forUser(meId),
      idle: async (ms: number) => {
        idled.push(ms);
        await onIdle();
      },
    } as unknown as StepContext;
    return { ctx, statuses, idled, holds };
  }

  it("a step reads the token through apiKeyHelper, and a refused token is renewed and the conversation goes on", async () => {
    const from = ws.asked.length;
    ws.revoked.add(ws.access);
    const { ctx, statuses } = stepContext();
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out.output).toEqual({ ok: true });
    expect(statuses.some((s) => /renovando o login/.test(s))).toBe(true);
    const asked = ws.asked.slice(from);
    expect(asked[0]?.auth).toMatch(/^Bearer dbx-access-/);
    expect(asked.at(-1)).toMatchObject({ auth: `Bearer ${ws.access}` });
  }, 180_000);

  it("when the session ends, the person is told, the step waits for a new sign-in and goes on", async () => {
    ws.sessionOver = true;
    ws.revoked.add(ws.access);
    let signedIn = false;
    const { ctx, statuses, idled } = stepContext(async () => {
      // The bell tells the person; they sign in again while the step waits.
      const n = (await me.get("/api/notifications")).body.items as { type: string }[];
      expect(n.map((x) => x.type)).toContain("credential_expired");
      expect((await me.get("/api/me/claude-credential")).body.expired).toBe(true);
      ws.sessionOver = false;
      expect((await signIn()).status).toBe(200);
      signedIn = true;
    });
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out.output).toEqual({ ok: true });
    expect(signedIn).toBe(true);
    expect(idled.length).toBe(1);
    expect(statuses.some((s) => /expirou/.test(s))).toBe(true);
    expect(statuses.some((s) => /renovado: continuando/.test(s))).toBe(true);
    expect((await me.get("/api/notifications")).body.items.map((x: { type: string }) => x.type)).not.toContain("credential_expired");
  }, 240_000);

  it("when the budget runs out, the steps pause without asking again, the person is told and continues", async () => {
    ws.budgetOver = true;
    const t = await me.post("/api/me/claude-credential/test");
    expect(t.body).toMatchObject({ ok: false });
    expect(t.body.message).toMatch(/403/);
    let asked = 0;
    const { ctx, statuses, idled } = stepContext(async () => {
      // Paused: nothing more goes to the gateway while the person has not continued.
      if (!asked) asked = ws.asked.length;
      else expect(ws.asked.length).toBe(asked);
      const c = (await me.get("/api/me/claude-credential")).body;
      expect(c.paused?.note).toMatch(/403/);
      expect((await me.get("/api/notifications")).body.items.map((x: { type: string }) => x.type)).toContain("provider_paused");
      if (idled.length < 2) return;
      // The budget was raised: the person continues.
      ws.budgetOver = false;
      expect((await me.post("/api/me/claude-credential/resume", {})).body.paused).toBeNull();
    });
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out.output).toEqual({ ok: true });
    expect(idled.length).toBe(2);
    expect(statuses.some((s) => /^Pausado: o provedor/.test(s))).toBe(true);
    expect(statuses.some((s) => /Provedor liberado/.test(s))).toBe(true);
    expect((await me.get("/api/notifications")).body.items.map((x: { type: string }) => x.type)).not.toContain("provider_paused");
  }, 240_000);

  it("a paused provider is checked again by itself: a budget that renews lets the step go on without anyone clicking", async () => {
    const opts = (srv.credentials as unknown as { opts: { recheckMs?: number } }).opts;
    opts.recheckMs = 0;
    try {
      ws.budgetOver = true;
      const { ctx, statuses, idled, holds } = stepContext(async () => {
        // The daily guardrail renews while the step waits; nobody continues by hand.
        if (idled.length >= 1) ws.budgetOver = false;
      });
      const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
      expect(out.output).toEqual({ ok: true });
      expect(statuses.some((s) => /Provedor liberado/.test(s))).toBe(true);
      // The pages saw why it waited, and that it went on.
      expect(holds[0]).toMatchObject({ kind: "provider", payer: meId });
      expect(holds.at(-1)).toBeNull();
      expect((await me.get("/api/me/claude-credential")).body.paused).toBeNull();
    } finally {
      opts.recheckMs = undefined;
      ws.budgetOver = false;
    }
  }, 240_000);

  it("a new sign-in or a test that works ends the pause", async () => {
    await srv.credentials.pause(meId, "API Error: 403 budget");
    expect((await signIn()).body.paused).toBeNull();
    await srv.credentials.pause(meId, "API Error: 403 budget");
    expect((await me.post("/api/me/claude-credential/test")).body).toMatchObject({ ok: true });
    expect((await me.get("/api/me/claude-credential")).body.paused).toBeNull();
  }, 180_000);

  it("Sair leaves the sign-in: tokens wiped, models kept, and a new sign-in starts from nothing", async () => {
    const before = await me.get("/api/me/claude-credential");
    // A sign-in left open is dropped too.
    await me.post("/api/me/claude-credential/oauth/start", { baseUrl: ws.url, models });
    const out = await me.post("/api/me/claude-credential/oauth/sign-out", {});
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ auth: "oauth", expired: true, signedOut: true, models: before.body.models, baseUrl: before.body.baseUrl });
    expect((await me.get("/api/me/claude-credential/oauth/status")).body.error).toMatch(/não foi iniciado/);
    expect(await srv.credentials.accessToken(meId)).toBeNull();
    const refreshes = ws.refreshes;
    expect(await srv.credentials.accessToken(meId, true)).toBeNull();
    expect(ws.refreshes).toBe(refreshes);
    const r = await signIn();
    expect(r.body).toMatchObject({ expired: false, signedOut: false });
    expect(await srv.credentials.accessToken(meId)).toBe(ws.access);
  });

  it("a personal token replaces the sign-in", async () => {
    const v = await me.put("/api/me/claude-credential", { kind: "databricks", token: "dapi-abc", baseUrl: ws.url });
    expect(v.body).toMatchObject({ auth: "token", tokenHint: "…-abc" });
    expect(v.body).not.toHaveProperty("expired");
    expect((await me.post("/api/me/claude-credential/oauth/sign-out", {})).status).toBe(409);
    expect(((await srv.credentials.forUser(meId)) as RunCredential).oauth).toBeUndefined();
  });
});

describe.skipIf(!pgUp)("Databricks sign-in caught on this machine, model lists and Testar's steps", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let ws: Awaited<ReturnType<typeof fakeWorkspace>>;
  let me: Client;
  let port: number;
  /** Models Testar refuses, to see it stop at that level. */
  const refuse = new Set<string>();
  const forbid = new Set<string>();

  beforeAll(async () => {
    env = await freshDatabase();
    ws = await fakeWorkspace();
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    srv = await startServer(env.db, {
      signInPort: port,
      credentialProbe: async (_env, _observe, model) =>
        forbid.has(model ?? "")
          ? { ok: false, reason: "refused", message: "O provedor recusou o pedido (403)." }
          : refuse.has(model ?? "") ? { ok: false, message: "modelo recusado" } : { ok: true, message: "ok" },
    });
    me = srv.client();
    await me.signup("eu@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await ws?.close();
    await env?.drop();
  });

  it("finishes the sign-in by itself when the browser comes back to this machine, and picks the models from the workspace", async () => {
    const start = await me.post("/api/me/claude-credential/oauth/start", { baseUrl: ws.url });
    expect(start.body.auto).toBe(true);
    expect((await me.get("/api/me/claude-credential/oauth/status")).body).toEqual({ done: false, error: null });
    const u = new URL(start.body.url);
    // Another sign-in's return is turned away.
    const stray = await fetch(`http://127.0.0.1:${port}/?code=x&state=nope`);
    expect(stray.status).toBe(400);
    await stray.text();
    const code = "dcod-auto";
    ws.challenges.set(code, u.searchParams.get("code_challenge")!);
    const back = await fetch(`http://127.0.0.1:${port}/?code=${code}&state=${u.searchParams.get("state")}`, { headers: { "accept-language": "en-US" } });
    expect(back.status).toBe(200);
    expect(await back.text()).toContain("Signed in");
    expect((await me.get("/api/me/claude-credential/oauth/status")).body).toEqual({ done: true, error: null });
    expect((await me.get("/api/me/claude-credential")).body).toMatchObject({
      auth: "oauth",
      models: { strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" },
    });
  });

  it("lists the workspace's Claude models for the page", async () => {
    expect((await me.get("/api/me/claude-credential/models")).body).toEqual({
      models: ["system.ai.claude-haiku-5-5", "system.ai.claude-opus-4-5", "system.ai.claude-opus-5-5", "system.ai.claude-sonnet-5-5"],
      error: null,
      auto: { strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" },
    });
  });

  /** Testar as the page asks for it: one line per check, then the result. */
  async function testLines() {
    const res = await fetch(`${srv.base}/api/me/claude-credential/test`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson", cookie: me.cookie },
      body: "{}",
    });
    expect(res.headers.get("content-type")).toMatch(/ndjson/);
    return (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  }

  const H = "system.ai.claude-haiku-5-5", S = "system.ai.claude-sonnet-5-5", O = "system.ai.claude-opus-5-5", O4 = "system.ai.claude-opus-4-5";
  const states = (lines: { step?: { id: string; state: string } }[]) =>
    Object.fromEntries(lines.filter((l) => l.step && l.step.state !== "running").map((l) => [l.step!.id, l.step!.state]));

  it("Testar tries every model the provider lists, each as it starts and ends", async () => {
    const lines = await testLines();
    expect(lines.slice(0, 2).map((l) => `${l.step.id}:${l.step.state}`)).toEqual(["access:running", "access:ok"]);
    expect(states(lines)).toEqual({ access: "ok", [H]: "ok", [O4]: "ok", [O]: "ok", [S]: "ok" });
    expect(lines.at(-1).result).toMatchObject({ ok: true, message: "O Claude Code respondeu por este provedor: 4 de 4 modelos disponíveis." });
  });

  it("a model that fails does not stop the others: it is marked unavailable, and a better pick waits for the person", async () => {
    forbid.add(O);
    const lines = await testLines();
    expect(states(lines)).toEqual({ access: "ok", [H]: "ok", [O4]: "ok", [O]: "fail", [S]: "ok" });
    // A 403 while other models answered: the account may not use that model (not a sign-in to redo).
    expect(lines.findLast((l) => l.step?.id === O && l.step.state === "fail").step.note).toBe(MODEL_DENIED);
    const suggest = { models: { strong: O4, medium: S, fast: H }, changed: ["strong"] };
    expect(lines.at(-1).result).toMatchObject({ ok: false, reason: "model", message: `${O}: ${MODEL_DENIED}`, suggest });
    // Nothing changes until the person confirms; the page shows the same pick after a reload.
    let c = (await me.get("/api/me/claude-credential")).body;
    expect(c.models.strong).toBe(O);
    expect(c.suggest).toEqual(suggest);
    expect(c.modelChecks[O]).toEqual({ ok: false, note: MODEL_DENIED });
    expect(c.modelChecks[H]).toEqual({ ok: true, note: null });
    // Confirming keeps what the test saw: the chosen models answered, so the test holds without running again.
    expect((await me.put("/api/me/claude-credential", { kind: "databricks", models: suggest.models })).status).toBe(200);
    c = (await me.get("/api/me/claude-credential")).body;
    expect(c).toMatchObject({ models: suggest.models, suggest: null, check: { ok: true } });
    expect(c.modelChecks[O].ok).toBe(false);
  });

  it("every level on a model that answered: nothing to confirm", async () => {
    const lines = await testLines();
    expect(lines.at(-1).result.ok).toBe(true);
    expect(lines.at(-1).result.suggest).toBeUndefined();
    expect((await me.get("/api/me/claude-credential")).body.suggest).toBeNull();
    forbid.clear();
    await me.put("/api/me/claude-credential", { kind: "databricks", models: { strong: O, medium: S, fast: H } });
  });

  it("the automatic pick takes the best model per level, leaving out the ones the last test saw fail", async () => {
    forbid.add(O);
    await testLines();
    expect((await me.get("/api/me/claude-credential/models")).body.auto).toEqual({ strong: O4, medium: S, fast: H });
    forbid.clear();
    await testLines();
    expect((await me.get("/api/me/claude-credential/models")).body.auto).toEqual({ strong: O, medium: S, fast: H });
  });

  it("a level with nothing to move to fails the test with that model's reason", async () => {
    forbid.clear();
    refuse.add(S);
    const lines = await testLines();
    expect(states(lines)[S]).toBe("fail");
    expect(lines.at(-1).result).toMatchObject({ ok: false, message: `${S}: modelo recusado` });
    // Without asking for the lines, the answer is the result alone.
    expect((await me.post("/api/me/claude-credential/test")).body).toMatchObject({ ok: false });
    // The first model refused alone: nothing says it is only that model.
    refuse.clear();
    forbid.add(H).add(S).add(O).add(O4);
    expect((await me.post("/api/me/claude-credential/test")).body).toMatchObject({ ok: false, reason: "refused" });
    forbid.clear();
  });

  it("a new personal token gets its models from that gateway's list too", async () => {
    refuse.clear();
    await me.del("/api/me/claude-credential");
    const r = await me.put("/api/me/claude-credential", { kind: "databricks", baseUrl: ws.url, token: ws.access });
    expect(r.body).toMatchObject({ auth: "token", models: { strong: "system.ai.claude-opus-5-5" } });
  });
});
