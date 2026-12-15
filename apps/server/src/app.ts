import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { SESSION_COOKIE, hashToken } from "./auth.js";
import type { Db } from "./db/db.js";
import { canProject, type OrgRole, type ProjectRole } from "./permissions.js";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { Relay } from "./relay.js";
import { defaultExecutors, type Executors } from "./runner/index.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerOrgRoutes } from "./routes/orgs.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerLifecycleRoutes } from "./routes/lifecycle.js";
import { Engine } from "./lifecycle/engine.js";
import type { PublicStep } from "./steps-repo.js";

export interface ServerOptions {
  db: Db;
  /** Base URL users and machines reach, e.g. https://autopilot.example.com */
  publicUrl: string;
  /** "first-user" (default): only the very first account may sign up without an invite. */
  signup?: "open" | "first-user" | "closed";
  heartbeatSec?: number;
  logger?: boolean;
  /** PKCS#8 PEM of the Ed25519 key that signs calls to machines. Default: a fresh key (machines paired with another key refuse it). */
  signingKeyPem?: string;
  /** What runs each step type (default: the real executors, which call Claude). */
  executors?: Executors;
  maxConcurrentSteps?: number;
  reconnectGraceMs?: number;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export interface OrgContext {
  orgId: string;
  role: OrgRole;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: SessionUser;
    org?: OrgContext;
  }
}

interface UiClient {
  ws: WebSocket;
  user: SessionUser;
  org: OrgContext;
}

export async function buildServer(opts: ServerOptions) {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 256 * 1024, trustProxy: true });
  const { db } = opts;
  const publicOrigin = new URL(opts.publicUrl).origin;
  const ui = new Set<UiClient>();

  /** Pushes a step to every open page of its org whose user may view its project. */
  const notify = async (orgId: string, step: PublicStep) => {
    const targets = [...ui].filter((u) => u.org.orgId === orgId);
    if (!targets.length) return;
    const roles = await projectRolesOf(db, orgId, step.projectId, targets.map((t) => t.user.id));
    const text = JSON.stringify({ type: "step", data: step });
    for (const t of targets) {
      if (canProject(t.org.role, roles.get(t.user.id) ?? [], "view")) t.ws.send(text);
    }
  };
  /** Tells every open page of the org that may view the project to reload its lifecycle. */
  const notifyProject = async (orgId: string, projectId: string) => {
    const targets = [...ui].filter((u) => u.org.orgId === orgId);
    if (!targets.length) return;
    const roles = await projectRolesOf(db, orgId, projectId, targets.map((t) => t.user.id));
    const text = JSON.stringify({ type: "lifecycle", projectId });
    for (const t of targets) {
      if (canProject(t.org.role, roles.get(t.user.id) ?? [], "view")) t.ws.send(text);
    }
  };
  const signingKey = opts.signingKeyPem ? createPrivateKey(opts.signingKeyPem) : generateKeyPairSync("ed25519").privateKey;
  const relay = new Relay(db, (orgId, step) => void notify(orgId, step).catch(() => {}), {
    heartbeatSec: opts.heartbeatSec,
    onFinal: (orgId, stepId) => void engine.onStepFinal(orgId, stepId).catch((e) => app.log.error(e, "lifecycle engine failed")),
    executors: opts.executors ?? defaultExecutors(),
    signingKey,
    maxConcurrentSteps: opts.maxConcurrentSteps,
    reconnectGraceMs: opts.reconnectGraceMs,
  });
  const engine: Engine = new Engine({
    db,
    isOnline: (id) => relay.isOnline(id),
    dispatch: (orgId, stepId) => relay.dispatch(orgId, stepId),
    changed: (orgId, projectId) => void notifyProject(orgId, projectId).catch(() => {}),
  });
  const interrupted = await relay.failInterrupted();
  if (interrupted) app.log.warn(`${interrupted} step(s) interrupted by a restart were marked failed`);

  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 * 1024 } });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL("../public", import.meta.url)) });

  // Session from cookie; org context for /api/orgs/:orgId/*.
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") && !req.url.startsWith("/v1/ui")) return;
    // CSRF: state-changing requests must come from our own origin (or from non-browser clients without Origin).
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && origin !== publicOrigin) return reply.code(403).send({ error: "cross-origin request refused" });
    }
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const u = await db.one<SessionUser>(
        `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.disabled_at IS NULL`,
        [hashToken(token)],
      );
      if (u) req.user = u;
    }
    const m = /^\/(?:api|v1\/ui)\/orgs\/([0-9a-f-]{36})(?:\/|$|\?)/.exec(req.url) ?? /[?&]org=([0-9a-f-]{36})/.exec(req.url);
    if (m && req.user) {
      const row = await db.one<{ role: OrgRole }>("SELECT role FROM user_orgs($1) WHERE org_id = $2", [req.user.id, m[1]]);
      if (row) req.org = { orgId: m[1]!, role: row.role };
    }
  });

  app.get("/healthz", async () => ({ ok: true }));

  const ctx = { app, db, relay, engine, opts, publicOrigin };
  registerAuthRoutes(ctx);
  registerOrgRoutes(ctx);
  registerProjectRoutes(ctx);
  registerLifecycleRoutes(ctx);

  app.get("/v1/agent", { websocket: true }, (socket) => relay.handleConnection(socket));

  app.get("/v1/ui", { websocket: true }, (socket, req) => {
    if (!req.user || !req.org) {
      socket.close(4001, "unauthorized");
      return;
    }
    const client = { ws: socket, user: req.user, org: req.org };
    ui.add(client);
    socket.on("close", () => ui.delete(client));
  });

  app.addHook("onClose", async () => relay.close());
  return { app, relay, engine };
}

export type AppContext = {
  app: FastifyInstance;
  db: Db;
  relay: Relay;
  engine: Engine;
  opts: ServerOptions;
  publicOrigin: string;
};

export async function projectRolesOf(db: Db, orgId: string, projectId: string, userIds: string[]) {
  const rows = await db.tx(orgId, async (c) =>
    (
      await c.query("SELECT user_id, role FROM project_memberships WHERE project_id = $1 AND user_id = ANY($2)", [
        projectId,
        userIds,
      ])
    ).rows,
  );
  const map = new Map<string, ProjectRole[]>();
  for (const r of rows) map.set(r.user_id, [...(map.get(r.user_id) ?? []), r.role]);
  return map;
}

export function requireUser(req: FastifyRequest, reply: FastifyReply): req is FastifyRequest & { user: SessionUser } {
  if (req.user) return true;
  void reply.code(401).send({ error: "login required" });
  return false;
}

export function requireOrg(
  req: FastifyRequest,
  reply: FastifyReply,
): req is FastifyRequest & { user: SessionUser; org: OrgContext } {
  if (!requireUser(req, reply)) return false;
  if (req.org) return true;
  void reply.code(404).send({ error: "organization not found" });
  return false;
}
