import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { z } from "zod";
import { PairRequest, StepType } from "@auto-pilot/protocol";
import { Relay } from "./relay.js";
import { Store, publicStep } from "./store.js";

export interface ServerOptions {
  /** Token for the web UI and API. Phase 1 replaces it with real login. */
  adminToken: string;
  /** Base URL agents use to reach this server, e.g. https://autopilot.example.com */
  publicUrl: string;
  heartbeatSec?: number;
  logger?: boolean;
}

const DispatchBody = z.object({
  agentId: z.string().min(1),
  projectId: z.string().min(1).default("spike"),
  type: StepType,
  input: z.record(z.string(), z.string().max(20_000)).default({}),
});

const AnswerBody = z.object({
  askId: z.string().min(1),
  answers: z.record(z.string(), z.string().max(5_000)).default({}),
  allow: z.boolean().optional(),
});

function sameToken(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function buildServer(opts: ServerOptions) {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 256 * 1024 });
  const store = new Store();
  const uiClients = new Set<WebSocket>();
  const broadcast = (msg: { type: string; data: unknown }) => {
    const text = JSON.stringify(msg);
    for (const c of uiClients) c.send(text);
  };
  const relay = new Relay(store, broadcast, opts.heartbeatSec);

  const authorized = (req: FastifyRequest) => {
    const header = req.headers.authorization ?? "";
    const query = (req.query as Record<string, string> | undefined)?.token ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : query;
    return token.length > 0 && sameToken(token, opts.adminToken);
  };

  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL("../public", import.meta.url)) });

  app.addHook("onRequest", async (req, reply) => {
    const open = req.url.startsWith("/api/agents/pair") || req.url.startsWith("/v1/agent") || !req.url.startsWith("/api");
    if (!open && !authorized(req)) return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/healthz", async () => ({ ok: true }));

  // ---- pairing ----
  app.post("/api/pairing-codes", async () => store.createPairingCode());

  app.post("/api/agents/pair", async (req, reply) => {
    const body = PairRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid request" });
    if (!store.consumePairingCode(body.data.code)) return reply.code(403).send({ error: "invalid or expired code" });
    const agent = store.addAgent(body.data.publicKey, body.data.hostname);
    const wsUrl = opts.publicUrl.replace(/^http/, "ws") + "/v1/agent";
    return { agentId: agent.agentId, wsUrl };
  });

  app.get("/api/agents", async () => [...store.agents.values()].map(({ publicKey: _k, ...a }) => a));

  // ---- steps ----
  app.post("/api/steps", async (req, reply) => {
    const body = DispatchBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues.map((i) => i.message).join("; ") });
    if (!store.agents.has(body.data.agentId)) return reply.code(404).send({ error: "unknown agent" });
    const step = store.createStep(body.data.agentId, {
      projectId: body.data.projectId,
      type: body.data.type,
      input: body.data.input,
      limits: { maxTurns: 30, timeoutSec: 1800 },
    });
    relay.dispatch(step);
    broadcast({ type: "step", data: publicStep(step) });
    return reply.code(201).send(publicStep(step));
  });

  app.get("/api/steps", async () => [...store.steps.values()].map(publicStep));

  app.get<{ Params: { id: string } }>("/api/steps/:id", async (req, reply) => {
    const s = store.steps.get(req.params.id);
    return s ? publicStep(s) : reply.code(404).send({ error: "not found" });
  });

  app.post<{ Params: { id: string } }>("/api/steps/:id/answers", async (req, reply) => {
    const s = store.steps.get(req.params.id);
    if (!s) return reply.code(404).send({ error: "not found" });
    const body = AnswerBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid request" });
    if (!relay.answer(s, body.data.askId, body.data.answers, body.data.allow)) {
      return reply.code(409).send({ error: "question already answered, unknown, or agent offline" });
    }
    return publicStep(s);
  });

  app.post<{ Params: { id: string } }>("/api/steps/:id/cancel", async (req, reply) => {
    const s = store.steps.get(req.params.id);
    if (!s) return reply.code(404).send({ error: "not found" });
    relay.cancel(s);
    return { ok: true };
  });

  // ---- websockets ----
  app.get("/v1/agent", { websocket: true }, (socket) => relay.handleConnection(socket));

  app.get("/v1/ui", { websocket: true }, (socket, req) => {
    if (!authorized(req)) {
      socket.close(4001, "unauthorized");
      return;
    }
    uiClients.add(socket);
    socket.on("close", () => uiClients.delete(socket));
  });

  app.addHook("onClose", async () => relay.close());

  return { app, store, relay };
}
