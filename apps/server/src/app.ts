import { fileURLToPath } from "node:url";
import { askHaiku, explainPrompt, type Haiku } from "./runner/explain.js";
import { Intake } from "./intake.js";
import { RequirementsAnalyst } from "./requirements.js";
import { Summaries } from "./summaries.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { SESSION_COOKIE, hashToken } from "./auth.js";
import type { Db } from "./db/db.js";
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { canProject, policyOf, type ProjectAction, type ProjectRole } from "./permissions.js";
import type { OidcOptions } from "./oidc.js";
import { Relay } from "./relay.js";
import { defaultExecutors, type Executors } from "./runner/index.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerLifecycleRoutes } from "./routes/lifecycle.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { AgentBinaries, agentBinariesFromEnv, registerAgentInstallRoutes } from "./routes/agent-install.js";
import { AgentUpdates } from "./agent-updates.js";
import { registerUpdateRoutes } from "./routes/update.js";
import { registerTuningRoutes } from "./routes/tuning.js";
import { loadTuning, projectStrategy } from "./tuning.js";
import { registerClaudeSubscriptionRoutes } from "./routes/claude-subscription.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerPlanUsageRoutes } from "./routes/plan-usage.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { registerProjectCostRoutes } from "./routes/project-costs.js";
import { registerProjectTimeRoutes } from "./routes/project-time.js";
import { registerProjectAccuracyRoutes } from "./routes/project-accuracy.js";
import { registerPage } from "./web-page.js";
import { forgetNotifications } from "./notifications.js";
import { PushNotifier, type PushSender } from "./push.js";
import { registerPasskeyRoutes } from "./routes/passkeys.js";
import { registerPushRoutes } from "./routes/push.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerConventionRoutes } from "./routes/conventions.js";
import { registerIdeaRoutes } from "./routes/ideas.js";
import { registerItemRoutes } from "./routes/items.js";
import { registerProjectDataRoutes } from "./routes/project-data.js";
import { registerAppRunRoutes } from "./routes/app-run.js";
import { registerDeliveryRoutes } from "./routes/delivery.js";
import { AppRunner } from "./app-runner.js";
import { ModelProviders, SecretBox, type CredentialProbe } from "./model-provider.js";
import type { PlanUsage } from "./plan-usage.js";
import { Updater, type UpdaterOptions } from "./update/updater.js";
import { Engine } from "./lifecycle/engine.js";
import { ServerSettings } from "./server-settings.js";
import { TlsIdentitySource, type TlsProbe } from "./tls-identity.js";
import { audit, compactStepLogs, type PublicStep } from "./steps-repo.js";
import { runAsPayer } from "./payer.js";

export interface ServerOptions {
  db: Db;
  /** Days an execution keeps its whole log; older ones keep their last lines and errors. Unset or 0 keeps everything (the server's start sets 90). */
  logRetentionDays?: number;
  /** Base URL users and machines reach, e.g. https://autopilot.example.com */
  publicUrl: string;
  /** Prepares the agent binary at startup (default: outside tests). */
  warmAgent?: boolean;
  /** The agent binaries this server hands out (default: from AUTOPILOT_AGENT_* variables). */
  agentBinaries?: AgentBinaries;
  /** How the server looks at its own TLS certificate (tests). */
  tlsProbe?: TlsProbe;
  /** How often pending agent updates are moved forward (default 5 s). */
  agentUpdateEveryMs?: number;
  /**
   * Who may get a new account through OIDC without an invite. "first-user"
   * (default): only the very first account. Password sign-up no longer exists.
   */
  signup?: "open" | "first-user" | "closed";
  /** OpenID Connect provider (used when `auth` is "oidc"). */
  oidc?: OidcOptions;
  /**
   * How people sign in (AUTOPILOT_AUTH). "oidc": the OIDC provider, plus guests
   * with a password. "password": e-mail and password for everyone; the first
   * account is made on the sign-in page. "none": no sign-in, every request is
   * the server's first administrator; only for a server bound to localhost.
   * Default: "oidc" with a provider, "password" without.
   */
  auth?: AuthMode;
  heartbeatSec?: number;
  logger?: boolean;
  /** PKCS#8 PEM of the Ed25519 key that signs calls to machines. Default: a fresh key (machines paired with another key refuse it). */
  signingKeyPem?: string;
  /** What runs each step type (default: the real executors, which call Claude). */
  executors?: Executors;
  maxConcurrentSteps?: number;
  reconnectGraceMs?: number;
  /** How long a question waits for a person before its step times out. */
  askTimeoutMs?: number;
  /**
   * Updating the server from its git remote on the administration page.
   * Absent: the page says updates are unavailable. `restart` defaults to
   * restarting this process (update/restart.ts).
   */
  updates?: Omit<UpdaterOptions, "restart"> & {
    restart?: () => Promise<void> | void;
    /** Looks for a new version on the remote this often, so the bell can tell administrators. 0 or absent: only when someone checks. */
    checkEveryMs?: number;
  };
  /**
   * 32-byte key that encrypts secrets stored in the database (the Claude
   * subscription token). Default: a fresh key, so secrets saved by another
   * process cannot be read (tests only).
   */
  secretKey?: Buffer;
  /** Anthropic API base URL for Claude runs (tests point it at a fake). */
  anthropicBaseUrl?: string;
  /** Where the plan's usage is kept and how it is asked (tests pass one with a fake fetch). */
  planUsage?: PlanUsage;
  /** The environment credentials fall back to (default process.env). */
  anthropicEnv?: NodeJS.ProcessEnv;
  /** How "Testar" checks the credential (default: one turn of Claude Code). */
  credentialProbe?: CredentialProbe;
  /** Where this machine catches the Databricks sign-in's return (default 8020, the only port Databricks' own client uses; null: never). */
  signInPort?: number | null;
  /** The small model that writes plain-words summaries (permission requests, failures, reviews, conflicts). Default: Claude Haiku with the project's credential; false turns them off. */
  haiku?: Haiku | false;
  /** false: requests are built as they come, without the requirements analyst (tests of everything else). */
  requirements?: false;
  /** How notices reach the phones (tests pass a fake; default: the browsers' push services). */
  pushSend?: PushSender;
  /** How often conditions without an event are looked at for notices (default 60 s; 0: never). */
  pushSweepMs?: number;
  /** How long after a change the notices are looked at (default 1.5 s). */
  pushDebounceMs?: number;
}

export type AuthMode = "oidc" | "password" | "none";
export const authModeOf = (opts: Pick<ServerOptions, "auth" | "oidc">): AuthMode => opts.auth ?? (opts.oidc ? "oidc" : "password");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** Whether a host name or address (as in a Host header, without the port, or a socket address) is this machine. */
export function isLoopback(host: string | undefined) {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^::ffff:/, "");
  return LOOPBACK_HOSTS.has(h) || /^127(\.\d{1,3}){3}$/.test(h);
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  /** Invited by an administrator; enters with e-mail and password, not OIDC. */
  guest: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

interface UiClient {
  ws: WebSocket;
  user: SessionUser;
  /** The project the page shows now (it says so over the socket): only it gets the steps' details and log lines. */
  watching: string | null;
}

export async function buildServer(opts: ServerOptions) {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 256 * 1024, trustProxy: true });
  const { db } = opts;
  // Models, escalation and cut-offs chosen on the Administração page, before any step can run.
  await loadTuning(db);
  const publicOrigin = new URL(opts.publicUrl).origin;
  const ui = new Set<UiClient>();

  /**
   * Sends a message to every open page whose user may view the project. `watchers` goes instead to the
   * pages showing that project; the others get `others`, if given.
   */
  const broadcast = async (projectId: string, message: unknown, opts: { watchers?: boolean; others?: unknown; can?: ProjectAction } = {}) => {
    if (!opts.watchers || opts.others) forgetNotifications();
    const targets = opts.watchers && !opts.others ? [...ui].filter((t) => t.watching === projectId) : [...ui];
    if (!targets.length) return;
    const { roles, owners } = await projectRolesOf(db, projectId, targets.map((t) => t.user.id));
    const policy = opts.can ? policyOf((await db.tx(projectId, async (c) => (await c.query("SELECT settings FROM projects WHERE id = $1", [projectId])).rows[0]))?.settings) : undefined;
    const text = JSON.stringify(message);
    const other = opts.others ? JSON.stringify(opts.others) : null;
    for (const t of targets) {
      if (!canProject(t.user.isAdmin || owners.has(t.user.id), roles.get(t.user.id) ?? [], opts.can ?? "view", opts.can ? policy : undefined)) continue;
      if (!opts.watchers || t.watching === projectId) t.ws.send(text);
      else if (other) t.ws.send(other);
    }
  };
  /**
   * Pushes a step's header (state, asks, its last log line) to the pages showing its project; the log comes
   * when a page opens the step. Other pages only learn that a step of the project moved (counters, bell).
   */
  const notify = (step: PublicStep) => {
    const { events, ...head } = step;
    const eventCount = Math.max(step.eventCount ?? 0, events.length);
    return broadcast(step.projectId, { type: "step", data: { ...head, events: events.slice(-1), eventCount, live: relay.liveInfo(step.stepId, step.machineId) } }, {
      watchers: true,
      others: { type: "step", data: { projectId: step.projectId, stepId: step.stepId, state: step.state } },
    });
  };
  /** Tells the pages that may view the project to reload its lifecycle. */
  const notifyProject = (projectId: string) => broadcast(projectId, { type: "lifecycle", projectId });
  /** Tells the pages of each project that runs on the machine that its agent came or went. */
  const notifyAgent = async (machineId: string, online: boolean) => {
    if (!ui.size) return;
    const rows = (await db.pool.query<{ project_id: string }>("SELECT project_id FROM machine_projects WHERE machine_id = $1", [machineId])).rows;
    for (const r of rows) await broadcast(r.project_id, { type: "agent", projectId: r.project_id, machineId, online });
    // "No agent online" in the administrators' bells may have started or ended, also for an agent with no project yet.
    forgetNotifications();
    const text = JSON.stringify({ type: "notifications" });
    for (const t of ui) if (t.user.isAdmin) t.ws.send(text);
  };
  const credentials = new ModelProviders(db, new SecretBox(opts.secretKey ?? randomBytes(32)), {
    baseUrl: opts.anthropicBaseUrl,
    env: opts.anthropicEnv,
    probe: opts.credentialProbe,
    usage: opts.planUsage,
    signInPort: opts.signInPort,
  });
  // A new plan-usage reading: the pages ask for it again (a few readings in a row make one message).
  let usagePush: NodeJS.Timeout | undefined;
  credentials.usage.onChange = () => {
    if (usagePush) return;
    usagePush = setTimeout(() => {
      usagePush = undefined;
      const text = JSON.stringify({ type: "plan_usage" });
      for (const t of ui) t.ws.send(text);
    }, 1000);
    usagePush.unref();
  };
  const signingKey = opts.signingKeyPem ? createPrivateKey(opts.signingKeyPem) : generateKeyPairSync("ed25519").privateKey;
  const haiku: Haiku | null = opts.haiku === false ? null : (opts.haiku ?? askHaiku);
  // Set once the updater exists: each step that moves may change how many steps a restart still waits for.
  let restartPoke: (() => void) | undefined;
  const relay = new Relay(db, (step) => { void notify(step).catch(() => {}); restartPoke?.(); }, {
    heartbeatSec: opts.heartbeatSec,
    onEvent: (projectId, stepId, event) => void broadcast(projectId, { type: "step_event", projectId, stepId, event }, { watchers: true }).catch(() => {}),
    onProgress: (projectId, stepId, progress) => void broadcast(projectId, { type: "step_progress", projectId, stepId, progress }, { watchers: true }).catch(() => {}),
    onFinal: (projectId, stepId) => void engine.onStepFinal(projectId, stepId).catch((e) => app.log.error(e, "lifecycle engine failed")),
    // A task waiting for a person frees its place: the engine starts the work that does not depend on it.
    onWaiting: (projectId, stepId) => void engine.onStepWaiting(projectId, stepId).catch((e) => app.log.error(e, "lifecycle engine failed")),
    executors: opts.executors ?? defaultExecutors(),
    signingKey,
    maxConcurrentSteps: opts.maxConcurrentSteps,
    reconnectGraceMs: opts.reconnectGraceMs,
    askTimeoutMs: opts.askTimeoutMs,
    claudeCredential: (projectId, stepId) => credentials.forStep(projectId, stepId),
    // Explained with the subscription of whoever pays for the step that asks.
    explainPermission: !haiku ? undefined : async (projectId, step, ask) => {
      const credential = await credentials.forStep(projectId, step.stepId);
      if ("missing" in credential) return null;
      const input = (step.input ?? {}) as { task?: { key?: string; title?: string; description?: string }; language?: string };
      const recent = await db.tx(projectId, async (c) =>
        (await c.query<{ text: string }>("SELECT text FROM step_events WHERE step_id = $1 AND kind = 'assistant_text' ORDER BY seq DESC LIMIT 4", [step.stepId])).rows.map((r) => r.text).reverse(),
      );
      const task = input.task?.title ? `${input.task.key ?? ""} ${input.task.title}`.trim() : step.type;
      try {
        return await haiku(credential.env, explainPrompt({ task, description: input.task?.description, recent, ...ask, language: input.language }), credential.observe, credential.model?.((await db.tx(projectId, (c) => projectStrategy(c, projectId))).models.summary || undefined));
      } finally {
        await credential.dispose();
      }
    },
    onMachineStatus: (machineId, online) => {
      void notifyAgent(machineId, online).catch(() => {});
      if (online) appRunner.machineOnline(machineId);
    },
  });
  const analyst = haiku && opts.requirements !== false ? new RequirementsAnalyst(db, credentials, haiku, () => engine, (e) => app.log.warn({ err: e }, "requirements not checked")) : undefined;
  const engine: Engine = new Engine({
    db,
    isOnline: (id) => relay.isOnline(id),
    dispatch: (projectId, stepId) => relay.dispatch(projectId, stepId),
    changed: (projectId) => void notifyProject(projectId).catch(() => {}),
    maxParallel: () => serverSettings.maxParallel,
    requirements: analyst,
  });
  const serverSettings = new ServerSettings(db, relay.slots.capacity, (n) => relay.setMaxConcurrent(n));
  await serverSettings.load();
  const interrupted = await relay.failInterrupted();
  if (interrupted) app.log.warn(`${interrupted} step(s) interrupted by a restart were marked failed`);
  // Guardrail: tasks "in progress" whose step is gone are settled (checked every minute).
  const reconcile = () =>
    void engine
      .reconcileTasks()
      .then((n) => n && app.log.warn(`${n} task(s) left in progress without a step were settled`))
      .catch((e) => app.log.error(e, "task reconciliation failed"));
  const reconcileTimer = setInterval(() => {
    reconcile();
    void analyst?.sweep().catch((e) => app.log.warn({ err: e }, "requirements not checked"));
  }, 60_000);
  reconcileTimer.unref();

  await app.register(fastifyCookie);
  // permessage-deflate for the machines' tunnels (JSON, files and command output
  // shrink several times) and the pages; a peer that does not offer it connects as before.
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 64 * 1024 * 1024, perMessageDeflate: { threshold: 256, zlibDeflateOptions: { level: 6 }, concurrencyLimit: 8 } },
  });
  // preCompressed: the draw.io viewer (5 MB) also ships gzipped and goes out as 1.2 MB.
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  await app.register(fastifyStatic, { root: publicDir, preCompressed: true });
  registerPage(app, publicDir);

  // A project's tabs are asked again after every change in the project: when the answer is the
  // same as the page already has, only "not modified" goes back (the browser keeps the body).
  const REVALIDATED = /^\/api\/projects\/[^/]+\/(lifecycle|backlog|issues|quality)(\/|\?|$)/;
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.method !== "GET" || reply.statusCode !== 200 || typeof payload !== "string" || !REVALIDATED.test(req.url)) return payload;
    const tag = `W/"${createHash("sha1").update(payload).digest("base64url")}"`;
    void reply.header("etag", tag).header("cache-control", "private, no-cache");
    if (req.headers["if-none-match"] === tag) {
      void reply.code(304);
      return "";
    }
    return payload;
  });

  const authMode = authModeOf(opts);
  /** Without sign-in, everyone is the first active administrator (made on the first request of an empty server). */
  const localUser = async () => {
    const pick = `SELECT id, email, name, is_admin AS "isAdmin", guest FROM users WHERE is_admin AND disabled_at IS NULL ORDER BY created_at, id LIMIT 1`;
    const found = await db.one<SessionUser>(pick);
    if (found) return found;
    return db.tx(null, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(4243)");
      const again = (await c.query<SessionUser>(pick)).rows[0];
      if (again) return again;
      const u = (
        await c.query<SessionUser>(
          `INSERT INTO users(email, name, is_admin) VALUES ('local@localhost', 'Admin', true)
           ON CONFLICT (email) DO UPDATE SET is_admin = true, disabled_at = NULL
           RETURNING id, email, name, is_admin AS "isAdmin", guest`,
        )
      ).rows[0]!;
      await audit(c, null, "user.joined", { userId: u.id, target: u.email, detail: { via: "none", admin: true } });
      return u;
    });
  };

  // Session from cookie.
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") && !req.url.startsWith("/v1/ui")) return;
    // CSRF: state-changing requests must come from our own origin (or from non-browser clients without Origin).
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && origin !== publicOrigin) return reply.code(403).send({ error: "cross-origin request refused" });
    }
    if (authMode === "none") {
      // No sign-in: only this machine may talk to the server, and by a local name (not a rebound DNS name).
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (!isLoopback(req.socket.remoteAddress) || !isLoopback(host)) return reply.code(403).send({ error: "sem login, o servidor só atende em localhost" });
      const u = await localUser();
      if (u) req.user = u;
      return;
    }
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const u = await db.one<SessionUser>(
        `SELECT u.id, u.email, u.name, u.is_admin AS "isAdmin", u.guest FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.disabled_at IS NULL`,
        [hashToken(token)],
      );
      if (u) req.user = u;
    }
  });
  // Whatever a person's request starts (a step, the steps the engine creates from it) is paid by their own Claude subscription.
  app.addHook("preHandler", (req, _reply, done) => {
    if (req.user) runAsPayer(req.user.id, done);
    else done();
  });

  app.get("/healthz", async () => ({ ok: true }));

  const updater = opts.updates
    ? new Updater({
        ...opts.updates,
        onPhase: () => restartPoke?.(),
        drain: {
          running: () => relay.runningCount,
          hold: () => relay.hold(),
          release: () => relay.release(),
          idle: (signal) => relay.whenIdle(signal),
        },
        // Closes the listener and the machines' connections first, so the new process can take the port.
        restart: async () => {
          await app.close();
          await opts.updates!.restart?.();
        },
      })
    : undefined;

  /** A restart on its way, as every open page shows it: its phase and how many steps it still waits for. */
  const restartNotice = () => {
    const phase = updater?.restarting;
    return JSON.stringify({ type: "restart", data: phase ? { phase, running: relay.runningCount } : null });
  };
  let lastRestartNotice = restartNotice();
  let restartPush: NodeJS.Timeout | undefined;
  // A moment later, so a step that just ended no longer counts (and a burst of changes makes one message).
  const pushRestart = () => {
    if (restartPush) return;
    restartPush = setTimeout(() => {
      restartPush = undefined;
      const text = restartNotice();
      if (text === lastRestartNotice) return;
      lastRestartNotice = text;
      for (const t of ui) t.ws.send(text);
    }, 100);
    restartPush.unref();
  };
  if (updater) restartPoke = pushRestart;

  const agentBins = opts.agentBinaries ?? agentBinariesFromEnv();
  // The Agentes page of administrators reloads when an update moves.
  const agentUpdates = new AgentUpdates(db, relay, agentBins, {
    everyMs: opts.agentUpdateEveryMs,
    changed: () => {
      const text = JSON.stringify({ type: "machines" });
      for (const t of ui) if (t.user.isAdmin) t.ws.send(text);
    },
    log: (m) => app.log.info(m),
  });
  agentUpdates.start();

  const summaries = haiku ? new Summaries(db, credentials, haiku) : null;
  const intake = haiku ? new Intake(db, credentials, haiku) : null;
  const tlsIdentity = new TlsIdentitySource(() => opts.publicUrl, signingKey, opts.tlsProbe);
  // Notices on the phone when something starts needing a person.
  const push = new PushNotifier(db, { db, relay, updater, credentials }, {
    publicUrl: () => opts.publicUrl,
    send: opts.pushSend,
    everyMs: opts.pushSweepMs,
    debounceMs: opts.pushDebounceMs,
    log: (e) => app.log.warn({ err: e }, "push notice failed"),
  });
  await push.start();
  // The project's own app, started from the page; its output goes to those who manage the project.
  const appRunner: AppRunner = new AppRunner(db, relay, (projectId, message) => void broadcast(projectId, message, { watchers: true, can: "manage_project" }).catch(() => {}));
  const ctx = { app, db, relay, engine, appRunner, haiku, opts, publicOrigin, updater, credentials, summaries, intake, analyst, agentBins, agentUpdates, serverSettings, tlsIdentity, push };
  registerAuthRoutes(ctx);
  registerPasskeyRoutes(ctx);
  registerPushRoutes(ctx);
  registerAdminRoutes(ctx);
  registerProjectRoutes(ctx);
  registerLifecycleRoutes(ctx);
  registerDashboardRoutes(ctx);
  registerAgentInstallRoutes(ctx);
  registerUpdateRoutes(ctx);
  registerTuningRoutes(ctx);
  registerClaudeSubscriptionRoutes(ctx);
  registerNotificationRoutes(ctx);
  registerPlanUsageRoutes(ctx);
  registerUsageRoutes(ctx);
  registerProjectCostRoutes(ctx);
  registerProjectTimeRoutes(ctx);
  registerProjectAccuracyRoutes(ctx);
  registerFileRoutes(ctx);
  registerProjectDataRoutes(ctx);
  registerItemRoutes(ctx);
  registerIdeaRoutes(ctx);
  registerConventionRoutes(ctx);
  registerAppRunRoutes(ctx);
  registerDeliveryRoutes(ctx);

  app.get("/v1/agent", { websocket: true }, (socket) => relay.handleConnection(socket));

  app.get("/v1/ui", { websocket: true }, (socket, req) => {
    if (!req.user) {
      socket.close(4001, "unauthorized");
      return;
    }
    const client: UiClient = { ws: socket, user: req.user, watching: null };
    ui.add(client);
    // A page that opens (or reconnects) while a restart is on its way shows it at once.
    if (updater?.restarting) socket.send(restartNotice());
    // {"type":"watch","projectId":"<id>"|null}: the project the page shows now.
    // {"type":"ping"}: the page checks that the connection still works.
    socket.on("message", (raw: Buffer) => {
      try {
        const m = JSON.parse(String(raw).slice(0, 512));
        if (m && m.type === "ping") socket.send('{"type":"pong"}');
        if (m && m.type === "watch") client.watching = typeof m.projectId === "string" && /^[0-9a-f-]{36}$/i.test(m.projectId) ? m.projectId : null;
      } catch {
        /* not ours */
      }
    });
    socket.on("close", () => ui.delete(client));
  });

  // Looks for a new version now and then; when there is one, the administrators' bells reload.
  let checkTimer: NodeJS.Timeout | undefined;
  const everyMs = opts.updates?.checkEveryMs ?? 0;
  if (updater?.enabled && everyMs > 0) {
    let lastTarget: string | null = null;
    const checkNow = async () => {
      if (updater.busy) return;
      try {
        const c = await updater.check();
        if (c.behind > 0 && c.target !== lastTarget) {
          forgetNotifications();
          const text = JSON.stringify({ type: "notifications" });
          for (const t of ui) if (t.user.isAdmin) t.ws.send(text);
        }
        lastTarget = c.target;
      } catch (e) {
        app.log.warn({ err: e }, "periodic update check failed");
      }
    };
    checkTimer = setTimeout(function tick() {
      void checkNow().finally(() => { checkTimer = setTimeout(tick, everyMs); checkTimer.unref(); });
    }, Math.min(60_000, everyMs));
    checkTimer.unref();
  }

  // Old executions' logs are compacted now and then (a batch at a time, so the database never stalls).
  const retention = opts.logRetentionDays ?? 0;
  let compactTimer: NodeJS.Timeout | undefined;
  if (retention > 0) {
    const compact = async () => {
      for (let i = 0; i < 50; i++) if ((await compactStepLogs(db, retention)) === 0) break;
    };
    compactTimer = setTimeout(function tick() {
      void compact().catch((e) => app.log.error(e, "log compaction failed")).finally(() => { compactTimer = setTimeout(tick, 3_600_000); compactTimer.unref(); });
    }, 60_000);
    compactTimer.unref();
  }

  app.addHook("onClose", async () => {
    push.stop();
    clearTimeout(compactTimer);
    clearTimeout(checkTimer);
    clearTimeout(restartPush);
    clearInterval(reconcileTimer);
    agentUpdates.stop();
    appRunner.close();
    credentials.close();
    await relay.close();
  });
  return { app, relay, engine, updater, credentials, agentUpdates, opts };
}

export type AppContext = {
  app: FastifyInstance;
  db: Db;
  relay: Relay;
  engine: Engine;
  /** The project's own app (Iniciar / Parar). */
  appRunner: AppRunner;
  /** A small model for short answers; null when it is off. */
  haiku: Haiku | null;
  opts: ServerOptions;
  publicOrigin: string;
  updater?: Updater;
  credentials: ModelProviders;
  agentBins: AgentBinaries;
  agentUpdates: AgentUpdates;
  serverSettings: ServerSettings;
  /** The TLS certificate agents see, for pinning it when machines do not trust it. */
  tlsIdentity: TlsIdentitySource;
  /** Plain-words summaries of dense screens; null when they are off. */
  summaries: Summaries | null;
  intake: Intake | null;
  analyst: RequirementsAnalyst | undefined;
  /** Notices on the phone (Web Push). */
  push: PushNotifier;
};

/** The users' roles in the project, and who of them owns it (created it). */
export async function projectRolesOf(db: Db, projectId: string, userIds: string[]) {
  const { rows, owner } = await db.tx(projectId, async (c) => ({
    rows: (await c.query("SELECT user_id, role FROM project_memberships WHERE project_id = $1 AND user_id = ANY($2)", [projectId, userIds])).rows,
    owner: (await c.query("SELECT created_by FROM projects WHERE id = $1", [projectId])).rows[0]?.created_by as string | undefined,
  }));
  const map = new Map<string, ProjectRole[]>();
  for (const r of rows) map.set(r.user_id, [...(map.get(r.user_id) ?? []), r.role]);
  return { roles: map, owners: new Set<string>(owner ? [owner] : []) };
}

export function requireUser(req: FastifyRequest, reply: FastifyReply): req is FastifyRequest & { user: SessionUser } {
  if (req.user) return true;
  void reply.code(401).send({ error: "login required" });
  return false;
}

/** Signed in and a server administrator; answers 403 otherwise. */
export function requireAdmin(req: FastifyRequest, reply: FastifyReply): req is FastifyRequest & { user: SessionUser } {
  if (!requireUser(req, reply)) return false;
  if (req.user!.isAdmin) return true;
  void reply.code(403).send({ error: "sem permissão" });
  return false;
}
