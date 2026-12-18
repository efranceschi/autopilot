/**
 * Where each person's Claude runs go: their model provider. Every step still
 * runs in Claude Code; the provider only decides the environment Claude Code
 * gets (which credential, which address) and the real model names behind the
 * levels the administrator picks per kind of work (tuning.ts).
 *
 * Kinds: the person's own Claude subscription (a `claude setup-token` token,
 * as before), a Claude API key, or a gateway that speaks the Anthropic
 * Messages format (Databricks AI Gateway, LiteLLM, another one). One active
 * provider per person; each sets theirs on their own page and it is stored
 * encrypted, with a key that lives outside the database. A step runs with the
 * provider of the person who pays for it (see payer.ts): credentials in the
 * server's environment are never used.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { Db } from "./db/db.js";
import { PlanUsage } from "./plan-usage.js";

/** Variables that pick the credential, address or models of a Claude Code process: never inherited from the server. */
const CREDENTIAL_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
];

/** Text of the error a step fails with when its payer has no provider; the UI links it to the page. */
export const MISSING_CREDENTIAL = "Sem provedor de modelos configurado para quem pediu este passo.";
export const missingCredential = (name?: string | null) =>
  `${MISSING_CREDENTIAL} ${name ? `${name} precisa` : "A pessoa precisa"} configurar o próprio provedor em Provedor de modelos (menu da conta) e clicar em Continuar.`;

/** Prefix of the error of a run the API refused for its credential. */
export const REJECTED_CREDENTIAL =
  "O provedor de modelos recusou o token de quem pediu este passo. Confira em Provedor de modelos (o botão Testar mostra o motivo).";

export class MissingCredentialError extends Error {
  readonly code = "missing_anthropic_credential";
  constructor(name?: string | null) {
    super(missingCredential(name));
  }
}

/** A subscription's long-lived token, as `claude setup-token` prints it. */
export const OAUTH_TOKEN = /^sk-ant-oat\d+-[A-Za-z0-9_-]{20,}$/;
/** A Claude API key, as the Claude Console shows it. */
export const API_KEY = /^sk-ant-api\d+-[A-Za-z0-9_-]{20,}$/;

export const PROVIDER_KINDS = ["subscription", "anthropic_api", "databricks", "litellm", "custom"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
/** The levels the administrator picks per kind of work; each provider names its model for each. */
export const TIERS = ["strong", "medium", "fast"] as const;
export type Tier = (typeof TIERS)[number];
export type ProviderModels = Record<Tier, string>;

const ANTHROPIC_MODELS: ProviderModels = { strong: "claude-opus-5-5", medium: "claude-sonnet-5-5", fast: "claude-haiku-5-5" };

/** What each kind needs and how it starts. The page reads the same list (GET /api/model-provider-kinds). */
export const KINDS: Record<ProviderKind, { label: string; gateway: boolean; models: ProviderModels }> = {
  subscription: { label: "Subscrição Claude", gateway: false, models: ANTHROPIC_MODELS },
  anthropic_api: { label: "Chave da API Anthropic", gateway: false, models: ANTHROPIC_MODELS },
  databricks: {
    label: "Databricks",
    gateway: true,
    models: { strong: "system.ai.claude-opus-5-5", medium: "system.ai.claude-sonnet-5-5", fast: "system.ai.claude-haiku-5-5" },
  },
  litellm: { label: "LiteLLM", gateway: true, models: ANTHROPIC_MODELS },
  custom: { label: "Outro compatível", gateway: true, models: ANTHROPIC_MODELS },
};

/** Where Databricks serves the Anthropic Messages format on a workspace. */
export const DATABRICKS_PATH = "/ai-gateway/anthropic";

const ModelName = z
  .string()
  .trim()
  .min(1, "informe o modelo")
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@\-[\]]*$/, "nome de modelo inválido");

/**
 * The gateway's address: https, or plain http only to this machine or a
 * host without dots (a container next to the server). For Databricks the
 * workspace address is enough; the path is added.
 */
export function normalizeBaseUrl(kind: ProviderKind, raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || !host.includes(".");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  let path = u.pathname.replace(/\/+$/, "");
  if (kind === "databricks" && !path.endsWith(DATABRICKS_PATH)) path = `${path}${DATABRICKS_PATH}`;
  // Claude Code adds /v1/messages itself.
  path = path.replace(/\/v1$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/** The body that saves a provider. */
export const ProviderInput = z
  .object({
    kind: z.enum(PROVIDER_KINDS),
    /** The token or key; empty keeps the saved one (same kind only). */
    token: z.string().trim().max(4000).optional(),
    baseUrl: z.string().trim().max(500).optional(),
    models: z.object({ strong: ModelName, medium: ModelName, fast: ModelName }).strict().optional(),
  })
  .strict();
export type ProviderInput = z.infer<typeof ProviderInput>;

export const BAD_OAUTH_TOKEN = "token inválido: cole a linha sk-ant-oat01-... que o claude setup-token mostra";
export const BAD_API_KEY = "chave inválida: cole a chave sk-ant-api03-... do Claude Console";
export const BAD_TOKEN = "token inválido";
export const BAD_URL = "endereço inválido: use https (http só para localhost)";

export class ProviderInputError extends Error {}

/** AES-256-GCM with a 32-byte key kept outside the database. */
export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("the secret key must have 32 bytes");
  }
  seal(text: string) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64")}`;
  }
  open(sealed: string) {
    if (!sealed.startsWith("v1:")) throw new Error("unknown secret format");
    const raw = Buffer.from(sealed.slice(3), "base64");
    const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  }
}

export interface CredentialStatus {
  configured: boolean;
  /** The subscription token kept its old name; other kinds say their kind. */
  source: "oauth_token" | Exclude<ProviderKind, "subscription"> | null;
  kind?: ProviderKind;
  baseUrl?: string | null;
  models?: ProviderModels;
  tokenHint?: string;
  updatedAt?: string;
  updatedBy?: string | null;
  /** The last Testar, when there was one. */
  check?: { ok: boolean; note: string | null; at: string } | null;
}

/** What one Claude run gets: the environment for its process and the names of its models. */
export interface RunCredential {
  /** Replaces the process environment; undefined = inherit the server's. */
  env?: Record<string, string>;
  source: "oauth_token" | Exclude<ProviderKind, "subscription">;
  /** The provider's kind (absent = a subscription). */
  kind?: ProviderKind;
  /** The real model name for a level or an Anthropic model name the administrator picked; undefined = Claude Code picks. */
  model?: (picked: string | undefined) => string | undefined;
  /** Every message of the run: keeps the plan's usage from its rate-limit events. */
  observe?: (msg: SDKMessage) => void;
  /** While the plan is at its limit: when it takes requests again (epoch ms), null if unknown; 0 when it is not. */
  limitedUntil?: () => number | null;
  /** Whether a run that hits the plan's limit waits for the reset and goes on (the payer's choice). */
  autoResume?: boolean;
  /** Who pays: the person whose provider runs it. */
  userId?: string;
  dispose(): Promise<void>;
}

export interface CredentialTestResult {
  ok: boolean;
  /** What was checked, or why it failed, in Portuguese. */
  message: string;
  detail?: string;
}

/** Runs Claude Code once with the given environment and says whether the API took the credential. */
export type CredentialProbe = (env: Record<string, string> | undefined, observe?: (msg: SDKMessage) => void, model?: string) => Promise<CredentialTestResult>;

type Row = {
  kind: ProviderKind;
  base_url: string | null;
  secret_enc: string;
  secret_hint: string;
  model_strong: string;
  model_medium: string;
  model_fast: string;
  checked_at: Date | null;
  check_ok: boolean | null;
  check_note: string | null;
  updated_at: Date;
  updated_by: string | null;
};

export function tokenHint(token: string) {
  return token.length > 24 ? `${token.slice(0, 14)}…${token.slice(-4)}` : `…${token.slice(-4)}`;
}

/** The level an Anthropic model name stands for, a level itself, or null for any other name. */
export function tierOf(model: string): Tier | null {
  if ((TIERS as readonly string[]).includes(model)) return model as Tier;
  if (/opus|fable/i.test(model)) return "strong";
  if (/sonnet/i.test(model)) return "medium";
  if (/haiku/i.test(model)) return "fast";
  return null;
}

/**
 * The model a run asks for. A level maps to the provider's name for it. An
 * Anthropic name the administrator picked goes as it is to Anthropic (the
 * subscription or an API key) and as its level's model to a gateway, whose
 * names differ. Empty: Claude Code picks (a gateway's defaults are its own
 * names through ANTHROPIC_DEFAULT_*_MODEL).
 */
export function modelFor(kind: ProviderKind, models: ProviderModels, picked: string | undefined): string | undefined {
  if (!picked) return undefined;
  const tier = tierOf(picked);
  if ((TIERS as readonly string[]).includes(picked)) return models[tier!];
  if (!KINDS[kind].gateway || !tier) return picked;
  return models[tier];
}

/** The structured answer Testar asks for: a step's output comes the same way (a tool call). */
const PROBE_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

/**
 * The real test: one tiny turn of Claude Code, no tools of ours, the way a
 * step runs it: the answer must come as structured output, which Claude Code
 * asks the model for with a tool call. Uses a few tokens of the provider.
 */
export const claudeCodeProbe: CredentialProbe = async (env, observe, model) => {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 90_000);
  let stderr = "";
  try {
    for await (const m of query({
      prompt: "Isto é um teste de conexão. Responda com ok = true na resposta estruturada.",
      options: {
        env,
        model,
        abortController,
        maxTurns: 3,
        tools: [],
        settingSources: [],
        outputFormat: { type: "json_schema", schema: PROBE_SCHEMA },
        stderr: (d) => void (stderr = (stderr + d).slice(-2000)),
      },
    })) {
      observe?.(m);
      if (m.type === "system" && m.subtype === "api_retry" && m.error_status === 401) {
        abortController.abort();
        return { ok: false, message: "O provedor recusou o token (401).", detail: m.error ?? undefined };
      }
      if (m.type === "result") {
        const used = Object.keys(m.modelUsage ?? {})[0] ?? model;
        if (m.subtype === "success" && (m.structured_output as { ok?: unknown } | undefined)?.ok === true)
          return { ok: true, message: `O Claude Code respondeu por este provedor${used ? ` (modelo ${used})` : ""}.` };
        if (m.subtype === "success")
          return { ok: false, message: `O modelo${used ? ` ${used}` : ""} respondeu, mas não devolveu a resposta estruturada que os passos usam.`, detail: m.result.slice(0, 500) };
        return { ok: false, message: "O Claude Code não conseguiu responder por este provedor.", detail: [m.subtype, ...(m.errors ?? [])].join(": ") };
      }
    }
    return { ok: false, message: "O Claude Code terminou sem resposta.", detail: stderr || undefined };
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, message: abortController.signal.aborted ? "O Claude Code não respondeu em 90 segundos." : "O Claude Code falhou ao iniciar.", detail: `${msg}\n${stderr}`.trim() };
  } finally {
    clearTimeout(timer);
  }
};

/** The credential a run gets, or why there is none: its payer has not saved a provider. */
export type RunCredentialOrMissing = RunCredential | { missing: true; name: string | null };

export class ModelProviders {
  /** The plan's usage per person, as the runs and the usage endpoint report it (subscriptions only). */
  readonly usage: PlanUsage;
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly opts: {
      /** Anthropic API base URL for the subscription and API keys (tests point it at a fake). */
      baseUrl?: string;
      /** The server's environment (default process.env); its credential variables are never passed on. */
      env?: NodeJS.ProcessEnv;
      /** How Testar checks the provider (default: one turn of Claude Code). */
      probe?: CredentialProbe;
      /** Where the plan's usage is kept (default: a new one asking the real API). */
      usage?: PlanUsage;
    } = {},
  ) {
    this.usage = opts.usage ?? new PlanUsage({ baseUrl: opts.baseUrl });
  }

  private get env() {
    return this.opts.env ?? process.env;
  }

  private async row(userId: string) {
    return this.db.one<Row>(
      `SELECT kind, base_url, secret_enc, secret_hint, model_strong, model_medium, model_fast,
              checked_at, check_ok, check_note, updated_at, updated_by
         FROM model_provider WHERE user_id = $1`,
      [userId],
    );
  }

  async status(userId: string): Promise<CredentialStatus> {
    const r = await this.row(userId);
    if (!r) return { configured: false, source: null };
    return {
      configured: true,
      source: r.kind === "subscription" ? "oauth_token" : r.kind,
      kind: r.kind,
      baseUrl: r.base_url,
      models: { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast },
      tokenHint: r.secret_hint,
      updatedAt: r.updated_at.toISOString(),
      check: r.checked_at ? { ok: !!r.check_ok, note: r.check_note, at: r.checked_at.toISOString() } : null,
    };
  }

  /** Saves the person's subscription token (the page of before). `by`: who saved it. */
  async saveToken(userId: string, token: string, by = userId) {
    await this.save(userId, { kind: "subscription", token }, by);
  }

  /**
   * Saves the person's provider, replacing the one they had. A missing token
   * keeps the saved one when the kind stays the same. Throws ProviderInputError
   * with a sentence for the person when something is off.
   */
  async save(userId: string, input: ProviderInput, by = userId) {
    const kind = input.kind;
    const spec = KINDS[kind];
    const before = await this.row(userId);
    const token = input.token?.trim() || (before?.kind === kind ? this.box.open(before.secret_enc) : "");
    if (!token) throw new ProviderInputError(kind === "subscription" ? BAD_OAUTH_TOKEN : kind === "anthropic_api" ? BAD_API_KEY : "informe o token");
    if (kind === "subscription" && !OAUTH_TOKEN.test(token)) throw new ProviderInputError(BAD_OAUTH_TOKEN);
    if (kind === "anthropic_api" && !API_KEY.test(token)) throw new ProviderInputError(BAD_API_KEY);
    if (/\s/.test(token)) throw new ProviderInputError(BAD_TOKEN);
    let baseUrl: string | null = null;
    if (spec.gateway) {
      baseUrl = normalizeBaseUrl(kind, input.baseUrl ?? (before?.kind === kind ? (before.base_url ?? "") : ""));
      if (!baseUrl) throw new ProviderInputError(BAD_URL);
    }
    const models = input.models ?? (before?.kind === kind ? { strong: before.model_strong, medium: before.model_medium, fast: before.model_fast } : spec.models);
    await this.db.pool.query(
      `INSERT INTO model_provider (user_id, kind, base_url, secret_enc, secret_hint, model_strong, model_medium, model_fast, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (user_id) DO UPDATE SET kind = $2, base_url = $3, secret_enc = $4, secret_hint = $5, model_strong = $6, model_medium = $7,
              model_fast = $8, updated_by = $9, updated_at = now(), checked_at = NULL, check_ok = NULL, check_note = NULL`,
      [userId, kind, baseUrl, this.box.seal(token), tokenHint(token), models.strong, models.medium, models.fast, by],
    );
  }

  async clear(userId: string) {
    await this.db.pool.query("DELETE FROM model_provider WHERE user_id = $1", [userId]);
  }

  /** The environment Claude Code gets for this provider. */
  private runEnv(r: Row) {
    const env: Record<string, string> = {};
    // Only the person's provider: a credential in the server's environment is never passed on.
    for (const [k, v] of Object.entries(this.env)) if (v !== undefined && !CREDENTIAL_VARS.includes(k)) env[k] = v;
    const token = this.box.open(r.secret_enc);
    if (!KINDS[r.kind].gateway) {
      if (this.opts.baseUrl) env.ANTHROPIC_BASE_URL = this.opts.baseUrl;
      if (r.kind === "subscription") env.CLAUDE_CODE_OAUTH_TOKEN = token;
      else env.ANTHROPIC_API_KEY = token;
      return env;
    }
    env.ANTHROPIC_BASE_URL = r.base_url!;
    env.ANTHROPIC_AUTH_TOKEN = token;
    // Claude Code's own aliases and background work (titles, summaries) ask for these names.
    env.ANTHROPIC_DEFAULT_FABLE_MODEL = r.model_strong;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = r.model_strong;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = r.model_medium;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = r.model_fast;
    // Everything goes to the gateway: no telemetry or update checks elsewhere.
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    if (r.kind === "databricks") {
      // As Databricks documents for Claude Code on its AI Gateway.
      env.ANTHROPIC_CUSTOM_HEADERS = "x-databricks-use-coding-agent-mode: true";
      env.CLAUDE_CODE_USE_GATEWAY = "1";
      env.ENABLE_PROMPT_CACHING_1H = "1";
    }
    return env;
  }

  /** The person's provider as a Claude run gets it, or null when they have none. */
  async forUser(userId: string): Promise<RunCredential | null> {
    const r = await this.row(userId);
    if (!r) return null;
    const env = this.runEnv(r);
    const models = { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast };
    const base = { kind: r.kind, userId, env, model: (picked: string | undefined) => modelFor(r.kind, models, picked), dispose: async () => {} };
    if (r.kind !== "subscription") return { ...base, source: r.kind };
    const autoResume = (await this.db.one<{ on: boolean }>("SELECT plan_auto_resume AS on FROM users WHERE id = $1", [userId]))?.on ?? true;
    return { ...base, source: "oauth_token", observe: (m) => this.usage.observe(userId, m), limitedUntil: () => this.usage.limitedUntil(userId), autoResume };
  }

  /**
   * The credential for one step: its payer's (steps.created_by), or, for a step
   * with none recorded, the project's latest payer.
   */
  async forStep(projectId: string, stepId: string): Promise<RunCredentialOrMissing> {
    const row = await this.db.tx(projectId, async (c) =>
      (
        await c.query<{ id: string | null; name: string | null }>(
          `SELECT u.id, u.name FROM users u
            WHERE u.id = coalesce((SELECT created_by FROM steps WHERE id = $2 AND project_id = $1), project_payer($1))`,
          [projectId, stepId],
        )
      ).rows[0],
    );
    if (!row?.id) return { missing: true, name: null };
    return (await this.forUser(row.id)) ?? { missing: true, name: row.name };
  }

  /**
   * Checks the person's provider the way runs use it, and keeps the result. A
   * gateway is tried with each of its three models, since each is a name the
   * person typed.
   */
  async test(userId: string): Promise<CredentialTestResult> {
    const run = await this.forUser(userId);
    const r = await this.row(userId);
    if (!run || !r) return { ok: false, message: "Nenhum provedor configurado." };
    const probe = this.opts.probe ?? claudeCodeProbe;
    const models = KINDS[r.kind].gateway ? [...new Set([r.model_fast, r.model_medium, r.model_strong])] : [r.model_fast];
    let result: CredentialTestResult = { ok: false, message: "" };
    for (const model of models) {
      result = await probe(run.env, run.observe, model);
      if (!result.ok) {
        if (models.length > 1) result = { ...result, message: `${model}: ${result.message}` };
        break;
      }
    }
    if (result.ok && models.length > 1) result = { ok: true, message: `O Claude Code respondeu por este provedor com os modelos ${models.join(", ")}.` };
    await this.db.pool.query("UPDATE model_provider SET checked_at = now(), check_ok = $2, check_note = $3 WHERE user_id = $1", [userId, result.ok, result.message]);
    return result;
  }

  /** Asks Anthropic for a fresh reading of the person's plan usage (subscriptions only; throttled, see PlanUsage.refresh). */
  async refreshUsage(userId: string) {
    const r = await this.row(userId);
    if (r?.kind === "subscription") await this.usage.refresh(userId, this.box.open(r.secret_enc), r.secret_hint);
  }
}
