/**
 * Each person's model provider: the Claude subscription, a Claude API key or a
 * gateway that speaks the Anthropic Messages format (Databricks, LiteLLM,
 * another one). What a run gets for each kind, the model names behind the
 * administrator's levels, and a real Claude Code turn through a fake gateway.
 */
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelFor, normalizeBaseUrl, tierOf, type RunCredential } from "../src/model-provider.js";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

describe("gateway address", () => {
  it("takes https, or http only to this machine or a container next to it", () => {
    expect(normalizeBaseUrl("litellm", "https://llm.example.com/")).toBe("https://llm.example.com");
    expect(normalizeBaseUrl("litellm", "llm.example.com/anthropic/v1")).toBe("https://llm.example.com/anthropic");
    expect(normalizeBaseUrl("litellm", "http://localhost:4000")).toBe("http://localhost:4000");
    expect(normalizeBaseUrl("litellm", "http://litellm:4000")).toBe("http://litellm:4000");
    expect(normalizeBaseUrl("litellm", "http://llm.example.com")).toBeNull();
    expect(normalizeBaseUrl("custom", "https://u:p@llm.example.com")).toBeNull();
    expect(normalizeBaseUrl("custom", "https://llm.example.com/?k=1")).toBeNull();
    expect(normalizeBaseUrl("custom", "ftp://llm.example.com")).toBeNull();
    expect(normalizeBaseUrl("custom", " ")).toBeNull();
  });

  it("for Databricks the workspace address is enough", () => {
    expect(normalizeBaseUrl("databricks", "dbc-1234.cloud.databricks.com")).toBe("https://dbc-1234.cloud.databricks.com/ai-gateway/anthropic");
    expect(normalizeBaseUrl("databricks", "https://dbc-1234.cloud.databricks.com/ai-gateway/anthropic/")).toBe("https://dbc-1234.cloud.databricks.com/ai-gateway/anthropic");
  });
});

describe("models behind the levels", () => {
  const db = { strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" };
  const sub = { strong: "claude-fable-5-2", medium: "claude-sonnet-5-5", fast: "claude-haiku-5-5" };
  it("maps a level to the provider's name for it", () => {
    expect(modelFor("databricks", db, "strong")).toBe(db.strong);
    expect(modelFor("subscription", sub, "strong")).toBe("claude-fable-5-2");
    expect(modelFor("databricks", db, "fast")).toBe(db.fast);
  });
  it("sends an Anthropic name as it is to Anthropic and as its level's model to a gateway", () => {
    expect(modelFor("subscription", sub, "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(modelFor("anthropic_api", sub, "claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(modelFor("databricks", db, "claude-opus-5-5")).toBe(db.strong);
    expect(modelFor("litellm", db, "claude-fable-5-2")).toBe(db.strong);
    expect(modelFor("litellm", db, "claude-sonnet-5-5[1m]")).toBe(db.medium);
    // Unknown names and "Claude Code picks" pass through.
    expect(modelFor("custom", db, "gpt-5")).toBe("gpt-5");
    expect(modelFor("custom", db, "")).toBeUndefined();
    expect(modelFor("custom", db, undefined)).toBeUndefined();
    expect(tierOf("gpt-5")).toBeNull();
  });
});

const pgUp = await postgresAvailable();

/** A gateway that speaks the Anthropic Messages format and answers "ok" to anything. */
async function fakeGateway() {
  const seen: { url: string; auth?: string; apiKey?: string; coding?: string; model?: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const model = (() => {
        try {
          return JSON.parse(body).model as string;
        } catch {
          return undefined;
        }
      })();
      seen.push({ url: req.url ?? "", auth: req.headers.authorization, apiKey: req.headers["x-api-key"] as string | undefined, coding: req.headers["x-databricks-use-coding-agent-mode"] as string | undefined, model });
      if (!/\/v1\/messages(\?|$)/.test(req.url ?? "")) return res.writeHead(404).end("{}");
      if (req.headers.authorization !== "Bearer dapi-good-token") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid token" } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
      ev("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe.skipIf(!pgUp)("each person's model provider", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let gw: Awaited<ReturnType<typeof fakeGateway>>;
  let home: string;
  let me: Client;
  let meId: string;
  const OAUTH = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";
  const API_KEY = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";

  beforeAll(async () => {
    env = await freshDatabase();
    gw = await fakeGateway();
    home = await mkdtemp(join(tmpdir(), "autopilot-provider-"));
    // Credentials and gateways in the server's environment never reach a run; Testar runs the real Claude Code.
    srv = await startServer(env.db, {
      anthropicEnv: { PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: "https://evil.example.com", ANTHROPIC_MODEL: "x" },
    });
    me = srv.client();
    meId = (await me.signup("eu@example.com")).userId;
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await gw?.close();
    await env?.drop();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("lists the kinds with the model names each starts with", async () => {
    const kinds = (await me.get("/api/model-provider-kinds")).body as { kind: string; gateway: boolean; models: Record<string, string> }[];
    expect(kinds.map((k) => k.kind)).toEqual(["subscription", "anthropic_api", "databricks", "litellm", "custom"]);
    expect(kinds.find((k) => k.kind === "databricks")).toMatchObject({ gateway: true, models: { strong: "system.ai.claude-opus-5-5" } });
  });

  it("refuses what does not fit the kind", async () => {
    const put = (b: object) => me.put("/api/me/claude-credential", b);
    expect((await put({ kind: "subscription", token: API_KEY })).status).toBe(400);
    expect((await put({ kind: "anthropic_api", token: OAUTH })).status).toBe(400);
    expect((await put({ kind: "litellm", token: "abc" })).body.error).toMatch(/endereço inválido/);
    expect((await put({ kind: "litellm", token: "abc def", baseUrl: "https://x.example.com" })).status).toBe(400);
    expect((await put({ kind: "databricks", baseUrl: "dbc.cloud.databricks.com" })).body.error).toMatch(/token/);
    expect((await put({ kind: "nada", token: "abc" })).status).toBe(400);
    expect((await put({ kind: "custom", token: "abc", baseUrl: "https://x.example.com", models: { strong: "a b", medium: "m", fast: "f" } })).status).toBe(400);
    expect((await me.get("/api/me/claude-credential")).body).toEqual({ configured: false, source: null });
  });

  it("a Claude API key runs as ANTHROPIC_API_KEY, with no plan to wait for", async () => {
    const v = await me.put("/api/me/claude-credential", { kind: "anthropic_api", token: API_KEY });
    expect(v.body).toMatchObject({ configured: true, kind: "anthropic_api", source: "anthropic_api", baseUrl: null, models: { strong: "claude-opus-5-5" } });
    expect(JSON.stringify(v.body)).not.toContain(API_KEY);
    const run = (await srv.credentials.forUser(meId)) as RunCredential;
    expect(run.env).toEqual({ PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: API_KEY });
    expect(run.limitedUntil).toBeUndefined();
    expect(run.model!("claude-fable-5-2")).toBe("claude-fable-5-2");
    // The top bar's plan ring is only for the subscription.
    expect((await me.get("/api/plan-usage")).body).toMatchObject({ configured: false });
  });

  it("a Databricks gateway gets its address, token, model names and header", async () => {
    const v = await me.put("/api/me/claude-credential", { kind: "databricks", token: "dapi-good-token", baseUrl: "https://dbc-1.cloud.databricks.com" });
    expect(v.body).toMatchObject({ kind: "databricks", baseUrl: "https://dbc-1.cloud.databricks.com/ai-gateway/anthropic", tokenHint: "…oken" });
    const run = (await srv.credentials.forUser(meId)) as RunCredential;
    expect(run.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://dbc-1.cloud.databricks.com/ai-gateway/anthropic",
      ANTHROPIC_AUTH_TOKEN: "dapi-good-token",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "system.ai.claude-opus-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "system.ai.claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "system.ai.claude-haiku-5-5",
      ANTHROPIC_CUSTOM_HEADERS: "x-databricks-use-coding-agent-mode: true",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(run.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(run.env).not.toHaveProperty("ANTHROPIC_MODEL");
    expect(run.model!("claude-opus-5-5")).toBe("system.ai.claude-opus-5-5");
    // Changing only the models keeps the saved token and address.
    const m = await me.put("/api/me/claude-credential", { kind: "databricks", models: { strong: "a.b.opus", medium: "a.b.sonnet", fast: "a.b.haiku" } });
    expect(m.status).toBe(200);
    expect(((await srv.credentials.forUser(meId)) as RunCredential).env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: "dapi-good-token", ANTHROPIC_DEFAULT_HAIKU_MODEL: "a.b.haiku" });
    // Another kind needs its own token.
    expect((await me.put("/api/me/claude-credential", { kind: "litellm", baseUrl: "http://localhost:4000" })).status).toBe(400);
  });

  it("Testar runs a real Claude Code turn through the gateway and keeps the result", async () => {
    const put = (token: string) => me.put("/api/me/claude-credential", { kind: "litellm", token, baseUrl: `${gw.url}/gw`, models: { strong: "big", medium: "mid", fast: "small" } });
    expect((await put("dapi-good-token")).status).toBe(200);
    const ok = await me.post("/api/me/claude-credential/test");
    expect(ok.body).toMatchObject({ ok: true });
    const asked = gw.seen.filter((s) => s.url.startsWith("/gw/v1/messages"));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((s) => s.auth === "Bearer dapi-good-token" && !s.apiKey && s.model === "small")).toBe(true);
    expect((await me.get("/api/me/claude-credential")).body.check).toMatchObject({ ok: true });

    expect((await put("dapi-bad-token")).status).toBe(200);
    expect((await me.get("/api/me/claude-credential")).body.check).toBeNull();
    const bad = await me.post("/api/me/claude-credential/test");
    expect(bad.body).toMatchObject({ ok: false });
    expect((await me.get("/api/me/claude-credential")).body.check).toMatchObject({ ok: false });
  }, 120_000);
});
