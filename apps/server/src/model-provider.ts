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
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeEnv } from "./runner/claude-env.js";
import { z } from "zod";
import type { Db } from "./db/db.js";
import { callbackPage, exchangeCode, OAuthError, PENDING_MS, readPasted, refreshTokens, startSignIn, workspaceOf } from "./databricks-oauth.js";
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

/**
 * Claude Code's ways of saying the provider refused a request for a reason a
 * retry does not fix: a 403, or a gateway's budget that ran out. Only for
 * error texts (never for what the model wrote).
 */
export function providerRefused(message: string | null | undefined) {
  return /API Error:\s*403|\bHTTP 403\b|gateway refused the request|\bbudget\b[^\n]*\b(reached its limit|exceeded)/i.test(message ?? "");
}

/** What Testar says of a 403 when nothing tells whether it is the budget or a permission. */
export const REFUSED_403 = "O provedor recusou o pedido (403): veja o limite de gasto ou a permissão no provedor.";
/** What Testar says when the account works with other models but this one is refused. */
export const MODEL_DENIED = "Sua conta não tem permissão para usar este modelo no provedor. Peça acesso a ele ou escolha outro modelo para este nível.";

/** One line of what the provider said when it refused: the part that says why. */
export function refusalNote(message: string) {
  const text = message.replace(/\s+/g, " ").trim();
  const at = text.search(/API Error:\s*403/i);
  const line = at >= 0 ? text.slice(at) : text;
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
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
/** One check of Testar, as it starts and ends (id: access, reply, or a level). */
/** What a gateway's model did in the last Testar. */
export interface ModelCheck {
  ok: boolean;
  note: string | null;
}


export interface TestStep {
  /** "access", "reply" (one model), or the model's name (a gateway: every model it lists). */
  id: string;
  state: "running" | "ok" | "fail";
  model?: string;
  note?: string;
}

/**
 * The model names a gateway offers. Databricks: Claude model services in
 * system.ai; others: the Anthropic-style /v1/models list.
 */
export async function listModelsAt(kind: ProviderKind, baseUrl: string, token: string, f: typeof fetch = fetch): Promise<string[]> {
  const names: string[] = [];
  const get = async (url: string, headers: Record<string, string>) => {
    let res: Response;
    try {
      res = await f(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      throw new Error(`Não consegui falar com o provedor: ${(e as Error).message}`);
    }
    if (!res.ok) throw new Error(`O provedor não listou os modelos (HTTP ${res.status}).`);
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
  if (kind === "databricks") {
    const workspace = workspaceOf(baseUrl);
    let page = "";
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ parent: "schemas/system.ai", page_size: "1000", ...(page ? { page_token: page } : {}) });
      const body = await get(`${workspace}/api/2.1/unity-catalog/model-services?${q}`, { authorization: `Bearer ${token}` });
      for (const m of (body.model_services as { name?: unknown }[] | undefined) ?? []) {
        const name = typeof m.name === "string" ? m.name.replace(/^model-services\//, "") : "";
        if (/claude/i.test(name)) names.push(name);
      }
      page = typeof body.next_page_token === "string" ? body.next_page_token : "";
      if (!page) break;
    }
  } else {
    const body = await get(`${baseUrl.replace(/\/+$/, "")}/v1/models?limit=1000`, {
      authorization: `Bearer ${token}`, "x-api-key": token, "anthropic-version": "2023-06-01",
    });
    for (const m of (body.data as { id?: unknown }[] | undefined) ?? []) if (typeof m.id === "string") names.push(m.id);
  }
  return [...new Set(names)].sort();
}

/**
 * Picks a model per level from a gateway's list: the newest Opus (or Fable)
 * for strong, Sonnet for medium, Haiku for fast. Keeps the current name for
 * a level with no match.
 */
export function pickModels(names: string[], current: ProviderModels): ProviderModels {
  const newest = (re: RegExp) => names.filter((n) => re.test(n)).sort(byVersion).at(-1);
  return {
    strong: newest(/fable/i) ?? newest(/opus/i) ?? current.strong,
    medium: newest(/sonnet/i) ?? current.medium,
    fast: newest(/haiku/i) ?? current.fast,
  };
}

/** Models to use instead of the ones that failed, and which levels change. */
export interface ModelSuggestion {
  models: ProviderModels;
  changed: Tier[];
}

/** Per level, the families to try in order: the closest to what the level does first. */
const FAMILIES: Record<Tier, RegExp[]> = {
  strong: [/fable/i, /opus/i, /sonnet/i],
  medium: [/sonnet/i, /opus/i, /haiku/i],
  fast: [/haiku/i, /sonnet/i],
};

/**
 * After a Testar: for each level whose model did not answer, the newest model
 * that answered from the closest family. Null when every level's model
 * answered (nothing to confirm), or when there is nothing better to offer.
 */
export function suggestModels(levels: ProviderModels, checks: Record<string, ModelCheck> | null | undefined): ModelSuggestion | null {
  if (!checks) return null;
  const available = Object.keys(checks).filter((n) => checks[n].ok);
  const models = { ...levels };
  const changed: Tier[] = [];
  for (const tier of TIERS) {
    if (checks[levels[tier]]?.ok) continue;
    const best = bestFor(tier, available);
    if (!best) continue;
    models[tier] = best;
    changed.push(tier);
  }
  return changed.length ? { models, changed } : null;
}

/** The newest model of the closest family for a level, among names. */
function bestFor(tier: Tier, names: string[]) {
  for (const family of FAMILIES[tier]) {
    const best = names.filter((n) => family.test(n)).sort(byVersion).at(-1);
    if (best) return best;
  }
  return undefined;
}

/**
 * The page's automatic pick: for each level, the best of the provider's
 * models, leaving out the ones the last Testar saw fail. A level with
 * nothing to pick keeps its model.
 */
export function autoModels(names: string[], checks: Record<string, ModelCheck> | null | undefined, current: ProviderModels): ProviderModels {
  const usable = names.filter((n) => checks?.[n]?.ok !== false);
  return Object.fromEntries(TIERS.map((t) => [t, bestFor(t, usable) ?? current[t]])) as ProviderModels;
}

function byVersion(a: string, b: string) {
  const v = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const x = v(a), y = v(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d) return d;
  }
  return a.localeCompare(b);
}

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

/** A gateway's price against the list price; the subscription and API keys are priced as they are. */
export function priceFactorOf(kind: ProviderKind, pct: number | null | undefined): number {
  return KINDS[kind].gateway ? Math.max(0, 1 + (pct ?? 0) / 100) : 1;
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
  /** How the person signs in to the provider: a token they pasted, or OAuth (Databricks). */
  auth?: "token" | "oauth";
  /** OAuth only: the session ended and only a new sign-in brings it back. */
  expired?: boolean;
  /** OAuth only: the person left the sign-in on purpose (Sair). */
  signedOut?: boolean;
  /** The provider refused a request in a way a retry does not fix (a gateway's budget, a 403): the person's steps pause. */
  paused?: { at: string; note: string | null } | null;
  baseUrl?: string | null;
  models?: ProviderModels;
  tokenHint?: string;
  /** A gateway's price against the list price, in % (-30: 30% less). */
  priceAdjustPct?: number;
  updatedAt?: string;
  updatedBy?: string | null;
  /** The last Testar, when there was one. */
  check?: { ok: boolean; note: string | null; at: string } | null;
  /** A gateway: what each model did in the last Testar (absent: not tested since the provider was saved). */
  modelChecks?: Record<string, ModelCheck>;
  /** A level on a model that failed the last Testar: what to use instead, for the person to confirm. */
  suggest?: ModelSuggestion | null;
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
  /** Signed in with OAuth: the access token lasts an hour and the server renews it. */
  oauth?: ProviderSession;
  /** The person's pause: set when the provider refuses for good (a gateway's budget), cleared when they continue. */
  pause?: ProviderPause;
  /** What the price is multiplied by: a gateway's adjustment against the list price (absent = 1). */
  priceFactor?: number;
  dispose(): Promise<void>;
}

/** An OAuth provider's session as a run sees it. */
export interface ProviderSession {
  /** Whether the session ended (a new sign-in is needed). */
  expired(): Promise<boolean>;
  /** Gets a new access token now; false when the session ended. */
  renew(): Promise<boolean>;
  /**
   * A file that always holds a valid access token while the run lives, for
   * Claude Code's apiKeyHelper (it reads the token again every few minutes).
   */
  tokenFile(): Promise<{ path: string; refresh(): Promise<void>; stop(): Promise<void> }>;
}

/** The pause of a person's provider as a run sees it. */
export interface ProviderPause {
  /** Whether the person's steps are paused now. */
  paused(): Promise<boolean>;
  /** Pauses the person's steps, with what the provider said. */
  pause(note: string): Promise<void>;
  /** What the provider said when it refused. */
  note?(): Promise<string | null>;
  /** Checks the provider again now and then (throttled); clears the pause when it answers. */
  recheck?(): Promise<void>;
}

export interface CredentialTestResult {
  ok: boolean;
  /**
   * Why it failed, when known: "auth" (the token or sign-in was refused: a new
   * sign-in helps), "model" (the account works but may not use this model),
   * "refused" (a 403 for another reason, such as a budget).
   */
  reason?: "auth" | "model" | "refused";
  /** More sentences to show under the message, one per line. */
  notes?: string[];
  /** A gateway with a level on a model that failed: the models to use instead, for the person to confirm. */
  suggest?: ModelSuggestion;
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
  auth: "token" | "oauth";
  oauth_refresh_enc: string | null;
  oauth_expires_at: Date | null;
  oauth_expired_at: Date | null;
  oauth_signed_out_at: Date | null;
  paused_at: Date | null;
  paused_note: string | null;
  price_adjust_pct: number;
  model_checks: Record<string, ModelCheck> | null;
};

/** A sign-in in progress: what it saves when the person pastes the address back. */
interface PendingSignIn {
  /** Models the person chose before signing in; none: picked from the workspace's list. */
  chosen?: ProviderModels;
  state: string;
  verifier: string;
  workspace: string;
  baseUrl: string;
  models: ProviderModels;
  by: string;
  at: number;
}

/** The access token is renewed when it has less than this left. */
const RENEW_BEFORE_MS = 10 * 60_000;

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
        env: claudeEnv(env),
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
        return { ok: false, reason: "auth", message: "O provedor recusou o token (401).", detail: m.error ?? undefined };
      }
      if (m.type === "system" && m.subtype === "api_retry" && m.error_status === 403) {
        abortController.abort();
        return { ok: false, reason: "refused", message: REFUSED_403, detail: m.error ?? undefined };
      }
      if (m.type === "result") {
        const used = Object.keys(m.modelUsage ?? {})[0] ?? model;
        if (m.subtype === "success" && (m.structured_output as { ok?: unknown } | undefined)?.ok === true)
          return { ok: true, message: `O provedor respondeu${used ? ` (modelo ${used})` : ""}.` };
        if (m.is_error && providerRefused(m.subtype === "success" ? m.result : (m.errors ?? []).join("; ")))
          return { ok: false, reason: "refused", message: REFUSED_403, detail: refusalNote(m.subtype === "success" ? m.result : (m.errors ?? []).join("; ")) };
        if (m.subtype === "success")
          return { ok: false, message: `O modelo${used ? ` ${used}` : ""} respondeu, mas não devolveu a resposta estruturada que os passos usam.`, detail: m.result.slice(0, 500) };
        return { ok: false, message: "O provedor não conseguiu responder.", detail: [m.subtype, ...(m.errors ?? [])].join(": ") };
      }
    }
    return { ok: false, message: "O teste terminou sem resposta.", detail: stderr || undefined };
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, message: abortController.signal.aborted ? "O provedor não respondeu em 90 segundos." : "O teste não conseguiu começar.", detail: `${msg}\n${stderr}`.trim() };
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
      /** While a person's provider is paused, how often their waiting steps check it again by themselves (default 10 min). */
      recheckMs?: number;
      /** Where the plan's usage is kept (default: a new one asking the real API). */
      usage?: PlanUsage;
      /** For the Databricks sign-in and the model lists (tests point it at a fake). */
      fetch?: typeof fetch;
      /**
       * Where this machine catches the Databricks sign-in's return (localhost:8020, the only address
       * Databricks' own client sends it to); null: never (the person pastes the address).
       */
      signInPort?: number | null;
    } = {},
  ) {
    this.usage = opts.usage ?? new PlanUsage({ baseUrl: opts.baseUrl });
  }

  /** Databricks sign-ins started and not finished yet, per person. */
  private readonly pending = new Map<string, PendingSignIn>();
  /** How each person's last sign-in ended, for the page waiting on it. */
  private readonly signInResult = new Map<string, { ok: boolean; error?: string }>();
  /** Listens on localhost:8020 while sign-ins are open, when the browser runs on this machine. */
  private catcher: http.Server | null = null;

  private get env() {
    return this.opts.env ?? process.env;
  }

  private async row(userId: string) {
    return this.db.one<Row>(
      `SELECT kind, base_url, secret_enc, secret_hint, model_strong, model_medium, model_fast,
              checked_at, check_ok, check_note, updated_at, updated_by,
              auth, oauth_refresh_enc, oauth_expires_at, oauth_expired_at, oauth_signed_out_at, paused_at, paused_note, price_adjust_pct, model_checks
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
      auth: r.auth,
      ...(r.auth === "oauth" ? { expired: !!r.oauth_expired_at, signedOut: !!r.oauth_signed_out_at } : {}),
      paused: r.paused_at ? { at: r.paused_at.toISOString(), note: r.paused_note } : null,
      baseUrl: r.base_url,
      models: { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast },
      tokenHint: r.secret_hint,
      priceAdjustPct: r.price_adjust_pct,
      updatedAt: r.updated_at.toISOString(),
      check: r.checked_at ? { ok: !!r.check_ok, note: r.check_note, at: r.checked_at.toISOString() } : null,
      ...(r.model_checks ? { modelChecks: r.model_checks } : {}),
      suggest: suggestModels({ strong: r.model_strong, medium: r.model_medium, fast: r.model_fast }, r.model_checks),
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
    if (before?.auth === "oauth" && kind === before.kind && !input.token?.trim()) return this.saveOAuthSettings(userId, before, input, by);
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
    // Same provider, same token: what the last Testar saw of each model still holds.
    const samePlace = !!before && before.kind === kind && before.base_url === baseUrl && before.auth === "token" && this.box.open(before.secret_enc) === token;
    let models = input.models ?? (before?.kind === kind ? { strong: before.model_strong, medium: before.model_medium, fast: before.model_fast } : spec.models);
    if (!input.models && before?.kind !== kind && spec.gateway && baseUrl) {
      const listed = await listModelsAt(kind, baseUrl, token, this.opts.fetch ?? fetch).catch(() => null);
      if (listed?.length) models = pickModels(listed, models);
    }
    await this.db.pool.query(
      `INSERT INTO model_provider (user_id, kind, base_url, secret_enc, secret_hint, model_strong, model_medium, model_fast, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (user_id) DO UPDATE SET kind = $2, base_url = $3, secret_enc = $4, secret_hint = $5, model_strong = $6, model_medium = $7,
              model_fast = $8, updated_by = $9, updated_at = now(), checked_at = NULL, check_ok = NULL, check_note = NULL,
              model_checks = CASE WHEN $10 THEN model_provider.model_checks ELSE NULL END,
              auth = 'token', oauth_refresh_enc = NULL, oauth_expires_at = NULL, oauth_expired_at = NULL, oauth_signed_out_at = NULL, paused_at = NULL, paused_note = NULL`,
      [userId, kind, baseUrl, this.box.seal(token), tokenHint(token), models.strong, models.medium, models.fast, by, samePlace],
    );
    if (samePlace) await this.checkedModels(userId);
  }

  /**
   * New models on the same provider: when the last Testar already saw all
   * three answer, that test still holds (no need to spend tokens again).
   */
  private async checkedModels(userId: string) {
    const r = await this.row(userId);
    if (!r?.model_checks || ![r.model_strong, r.model_medium, r.model_fast].every((m) => r.model_checks![m]?.ok)) return;
    await this.keepCheck(userId, { ok: true, message: "Os modelos escolhidos responderam no último teste." }, {}, true);
  }

  /** A Databricks provider signed in with OAuth: new models or address keep the sign-in, unless the workspace changed. */
  private async saveOAuthSettings(userId: string, before: Row, input: ProviderInput, by: string) {
    const baseUrl = normalizeBaseUrl(before.kind, input.baseUrl ?? before.base_url ?? "");
    if (!baseUrl) throw new ProviderInputError(BAD_URL);
    if (workspaceOf(baseUrl) !== workspaceOf(before.base_url!)) throw new ProviderInputError("outro workspace: entre com Databricks de novo");
    const m = input.models ?? { strong: before.model_strong, medium: before.model_medium, fast: before.model_fast };
    await this.db.pool.query(
      `UPDATE model_provider SET base_url = $2, model_strong = $3, model_medium = $4, model_fast = $5, updated_by = $6, updated_at = now(),
              checked_at = NULL, check_ok = NULL, check_note = NULL, paused_at = NULL, paused_note = NULL
        WHERE user_id = $1`,
      [userId, baseUrl, m.strong, m.medium, m.fast, by],
    );
    await this.checkedModels(userId);
  }

  /**
   * Starts the person's Databricks sign-in: returns the Databricks page to
   * open. The provider is saved when they paste the address back (finishSignIn).
   */
  async startSignIn(userId: string, input: { baseUrl?: string; models?: ProviderModels }) {
    const baseUrl = normalizeBaseUrl("databricks", input.baseUrl ?? "");
    if (!baseUrl) throw new ProviderInputError(BAD_URL);
    const workspace = workspaceOf(baseUrl);
    const s = startSignIn(workspace);
    for (const [k, p] of this.pending) if (Date.now() - p.at > PENDING_MS) this.pending.delete(k);
    this.signInResult.delete(userId);
    this.pending.set(userId, {
      state: s.state, verifier: s.verifier, workspace, baseUrl, chosen: input.models,
      models: input.models ?? KINDS.databricks.models, by: userId, at: Date.now(),
    });
    return { url: s.url, auto: await this.catchSignIns() };
  }

  /** How the person's sign-in is going: still open, done, or refused (with why). */
  signInStatus(userId: string) {
    const r = this.signInResult.get(userId);
    if (r) return { done: r.ok, error: r.error ?? null };
    return { done: false, error: this.pending.has(userId) ? null : "O login demorou demais ou não foi iniciado. Clique em Entrar com Databricks de novo." };
  }

  /**
   * Listens on localhost:8020 while sign-ins are open: when the person's
   * browser runs on this machine, Databricks sends it back here and the
   * sign-in finishes by itself. False when the port is taken or turned off.
   */
  private async catchSignIns(): Promise<boolean> {
    const port = this.opts.signInPort === undefined ? 8020 : this.opts.signInPort;
    if (port === null) return false;
    if (this.catcher) return true;
    const server = http.createServer((req, res) => void this.caught(req, res));
    const ok = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!ok) return false;
    this.catcher = server;
    server.unref();
    // Closes once no sign-in is open.
    const timer = setInterval(() => {
      for (const [k, p] of this.pending) if (Date.now() - p.at > PENDING_MS) this.pending.delete(k);
      if (this.pending.size) return;
      clearInterval(timer);
      this.catcher = null;
      server.close();
    }, 30_000);
    timer.unref();
    return true;
  }

  private async caught(req: http.IncomingMessage, res: http.ServerResponse) {
    // The page speaks English unless the browser prefers Portuguese (the person's Auto Pilot language is not known here).
    const pt = /^pt\b/i.test(req.headers["accept-language"] ?? "");
    const page = (status: number, ok: boolean, text: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(callbackPage(ok, text, pt ? "pt-BR" : "en"));
    };
    const q = new URL(req.url ?? "/", "http://localhost").searchParams;
    const state = q.get("state");
    const owner = [...this.pending].find(([, p]) => p.state === state)?.[0];
    if (!owner) return page(400, false, pt ? "Este login não foi iniciado no Auto Pilot ou já terminou." : "This sign-in was not started in Auto Pilot or is already over.");
    try {
      await this.finishSignIn(owner, `http://localhost/?${q}`);
      page(200, true, pt ? "Login concluído. Pode fechar esta aba e voltar ao Auto Pilot." : "Signed in. You can close this tab and go back to Auto Pilot.");
    } catch (e) {
      page(400, false, (e as Error).message);
    }
  }

  /** Stops catching sign-ins (the server is closing). */
  close() {
    this.catcher?.close();
    this.catcher = null;
  }

  /**
   * Finishes the sign-in with the address the browser landed on, and saves
   * the provider. Throws ProviderInputError with a sentence for the person.
   */
  async finishSignIn(userId: string, pasted: string) {
    try {
      await this.finishSignInOnce(userId, pasted);
      this.signInResult.set(userId, { ok: true });
    } catch (e) {
      if (e instanceof ProviderInputError) this.signInResult.set(userId, { ok: false, error: e.message });
      throw e;
    }
  }

  private async finishSignInOnce(userId: string, pasted: string) {
    const p = this.pending.get(userId);
    if (!p || Date.now() - p.at > PENDING_MS) throw new ProviderInputError("O login demorou demais ou não foi iniciado. Clique em Entrar com Databricks de novo.");
    let got: { code: string; state: string };
    try {
      got = readPasted(pasted);
    } catch (e) {
      throw new ProviderInputError((e as Error).message);
    }
    if (got.state !== p.state) throw new ProviderInputError("Este endereço é de outro login. Clique em Entrar com Databricks de novo e cole o endereço que aparecer.");
    this.pending.delete(userId);
    let t;
    try {
      t = await exchangeCode(p.workspace, got.code, p.verifier, this.opts.fetch);
    } catch (e) {
      throw new ProviderInputError(e instanceof OAuthError ? `O Databricks recusou o código: ${e.message}. Clique em Entrar com Databricks de novo.` : (e as Error).message);
    }
    if (!t.refreshToken) throw new ProviderInputError("O Databricks não devolveu um token de renovação.");
    if (!p.chosen) {
      const listed = await listModelsAt("databricks", p.baseUrl, t.accessToken, this.opts.fetch ?? fetch).catch(() => null);
      if (listed?.length) p.models = pickModels(listed, p.models);
    }
    await this.db.pool.query(
      `INSERT INTO model_provider (user_id, kind, base_url, secret_enc, secret_hint, model_strong, model_medium, model_fast, updated_by, updated_at,
                                   auth, oauth_refresh_enc, oauth_expires_at, oauth_expired_at)
       VALUES ($1, 'databricks', $2, $3, 'OAuth', $4, $5, $6, $7, now(), 'oauth', $8, $9, NULL)
       ON CONFLICT (user_id) DO UPDATE SET kind = 'databricks', base_url = $2, secret_enc = $3, secret_hint = 'OAuth', model_strong = $4,
              model_medium = $5, model_fast = $6, updated_by = $7, updated_at = now(), checked_at = NULL, check_ok = NULL, check_note = NULL, model_checks = NULL,
              auth = 'oauth', oauth_refresh_enc = $8, oauth_expires_at = $9, oauth_expired_at = NULL, oauth_signed_out_at = NULL, paused_at = NULL, paused_note = NULL`,
      [userId, p.baseUrl, this.box.seal(t.accessToken), p.models.strong, p.models.medium, p.models.fast, p.by, this.box.seal(t.refreshToken), t.expiresAt],
    );
  }

  /**
   * Leaves the person's Databricks sign-in (Sair): any sign-in still open is
   * dropped and the saved tokens are wiped, so nothing renews it. The address
   * and the models stay for the next Entrar com Databricks. False: the
   * provider is not signed in with OAuth.
   */
  async signOut(userId: string) {
    this.pending.delete(userId);
    this.signInResult.delete(userId);
    const gone = this.box.seal("");
    const r = await this.db.pool.query(
      `UPDATE model_provider SET secret_enc = $2, oauth_refresh_enc = $2, oauth_expires_at = NULL,
              oauth_expired_at = coalesce(oauth_expired_at, now()), oauth_signed_out_at = now()
        WHERE user_id = $1 AND auth = 'oauth'`,
      [userId, gone],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * The person's current OAuth access token, renewed first when it is about to
   * end (or always, with force). One renewal at a time per person: the row is
   * locked while Databricks answers, and the new refresh token is saved before
   * the lock goes, since each refresh token may work only once. Null: the
   * session ended (a new sign-in is needed).
   */
  async accessToken(userId: string, force = false): Promise<string | null> {
    const c = await this.db.pool.connect();
    try {
      await c.query("BEGIN");
      const r = (
        await c.query<Row>(
          "SELECT kind, base_url, secret_enc, auth, oauth_refresh_enc, oauth_expires_at, oauth_expired_at FROM model_provider WHERE user_id = $1 FOR UPDATE",
          [userId],
        )
      ).rows[0];
      if (!r || r.auth !== "oauth" || r.oauth_expired_at) {
        await c.query("COMMIT");
        return null;
      }
      if (!force && r.oauth_expires_at && r.oauth_expires_at.getTime() - Date.now() > RENEW_BEFORE_MS) {
        await c.query("COMMIT");
        return this.box.open(r.secret_enc);
      }
      try {
        const t = await refreshTokens(workspaceOf(r.base_url!), this.box.open(r.oauth_refresh_enc!), this.opts.fetch);
        await c.query(
          "UPDATE model_provider SET secret_enc = $2, oauth_refresh_enc = coalesce($3, oauth_refresh_enc), oauth_expires_at = $4 WHERE user_id = $1",
          [userId, this.box.seal(t.accessToken), t.refreshToken ? this.box.seal(t.refreshToken) : null, t.expiresAt],
        );
        await c.query("COMMIT");
        return t.accessToken;
      } catch (e) {
        if (!(e instanceof OAuthError)) throw e;
        // The refresh token is spent, revoked or past the session's end: only a new sign-in helps.
        await c.query("UPDATE model_provider SET oauth_expired_at = now() WHERE user_id = $1", [userId]);
        await c.query("COMMIT");
        return null;
      }
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** The run's view of an OAuth session. */
  private session(userId: string): ProviderSession {
    return {
      expired: async () => !!(await this.row(userId))?.oauth_expired_at,
      renew: async () => (await this.accessToken(userId, true)) !== null,
      tokenFile: async () => {
        const dir = await mkdtemp(join(tmpdir(), "autopilot-token-"));
        await chmod(dir, 0o700);
        const path = join(dir, "token");
        let last = "";
        const write = async () => {
          const t = await this.accessToken(userId).catch(() => null);
          if (t && t !== last) {
            await writeFile(path, t, { mode: 0o600 });
            last = t;
          }
        };
        await write();
        if (!last) await writeFile(path, "expired", { mode: 0o600 });
        const timer = setInterval(() => void write(), 60_000);
        timer.unref();
        return {
          path,
          refresh: write,
          stop: async () => {
            clearInterval(timer);
            await rm(dir, { recursive: true, force: true });
          },
        };
      },
    };
  }

  /** Pauses the person's steps: the provider refused in a way retrying does not fix. Keeps the first note. */
  async pause(userId: string, note: string) {
    await this.db.pool.query("UPDATE model_provider SET paused_at = coalesce(paused_at, now()), paused_note = coalesce(paused_note, $2) WHERE user_id = $1", [
      userId,
      note.slice(0, 1000),
    ]);
  }

  /** How much the person's gateway charges against the list price, in % (-30: 30% less). Kept across saves. */
  async setPriceAdjust(userId: string, pct: number) {
    await this.db.pool.query("UPDATE model_provider SET price_adjust_pct = $2 WHERE user_id = $1", [userId, pct]);
  }

  /** The person continues: their paused steps try the provider again. */
  async resume(userId: string) {
    await this.db.pool.query("UPDATE model_provider SET paused_at = NULL, paused_note = NULL WHERE user_id = $1", [userId]);
  }

  /** When each person's paused provider was last checked by their waiting steps (one check for all of them). */
  private readonly rechecked = new Map<string, number>();

  /**
   * A paused provider checked again by itself, at most once every recheckMs per person:
   * a budget that renews (a daily guardrail) lets the steps go on without anyone clicking.
   */
  async recheck(userId: string) {
    const every = this.opts.recheckMs ?? 10 * 60_000;
    const r = await this.row(userId);
    if (!r?.paused_at) return;
    const last = this.rechecked.get(userId) ?? r.paused_at.getTime();
    if (Date.now() - last < every) return;
    this.rechecked.set(userId, Date.now());
    // A test that works clears the pause (see test()).
    await this.test(userId, undefined, { only: "levels" }).catch(() => {});
  }

  private pauseOf(userId: string): ProviderPause {
    return {
      paused: async () => !!(await this.row(userId))?.paused_at,
      note: async () => (await this.row(userId))?.paused_note ?? null,
      pause: (note) => this.pause(userId, note),
      recheck: () => this.recheck(userId),
    };
  }

  async clear(userId: string) {
    await this.db.pool.query("DELETE FROM model_provider WHERE user_id = $1", [userId]);
  }

  /** The environment Claude Code gets for this provider. */
  private runEnv(r: Row, oauthToken?: string | null) {
    const env: Record<string, string> = {};
    // Only the person's provider: a credential in the server's environment is never passed on.
    for (const [k, v] of Object.entries(this.env)) if (v !== undefined && !CREDENTIAL_VARS.includes(k)) env[k] = v;
    const token = r.auth === "oauth" ? (oauthToken ?? this.box.open(r.secret_enc)) : this.box.open(r.secret_enc);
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
    const env = this.runEnv(r, r.auth === "oauth" ? await this.accessToken(userId) : undefined);
    const models = { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast };
    const base = { kind: r.kind, userId, env, model: (picked: string | undefined) => modelFor(r.kind, models, picked), pause: this.pauseOf(userId), dispose: async () => {} };
    if (r.kind !== "subscription") return { ...base, source: r.kind, priceFactor: priceFactorOf(r.kind, r.price_adjust_pct), ...(r.auth === "oauth" ? { oauth: this.session(userId) } : {}) };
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
   * The models the person's gateway offers, for the page's lists. Empty for
   * subscriptions and API keys (the level names are enough there).
   */
  async listModels(userId: string): Promise<{ models: string[]; error: string | null; auto?: ProviderModels }> {
    const r = await this.row(userId);
    if (!r || !KINDS[r.kind].gateway || !r.base_url) return { models: [], error: null };
    try {
      const token = r.auth === "oauth" ? await this.accessToken(userId) : this.box.open(r.secret_enc);
      if (!token) return { models: [], error: "O login do Databricks expirou. Clique em Entrar com Databricks." };
      const models = await listModelsAt(r.kind, r.base_url, token, this.opts.fetch ?? fetch);
      const auto = autoModels(models, r.model_checks, { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast });
      return { models, error: null, ...(models.length ? { auto } : {}) };
    } catch (e) {
      return { models: [], error: (e as Error).message };
    }
  }

  /**
   * Checks the person's provider the way runs use it, and keeps the result. A
   * gateway is tried with every Claude model it lists (and the ones the levels
   * use), without stopping at the first that fails: each model is kept as
   * available or not. A level whose model failed moves to the newest model of
   * its family that answered. onStep tells the page each check as it starts
   * and ends. only: "levels" tries just the levels' models (the paused steps'
   * recheck, which runs by itself and should spend little).
   */
  async test(userId: string, onStep: (s: TestStep) => void = () => {}, { only }: { only?: "levels" } = {}): Promise<CredentialTestResult> {
    const run = await this.forUser(userId);
    const r = await this.row(userId);
    if (!run || !r) return { ok: false, message: "Nenhum provedor configurado." };
    onStep({ id: "access", state: "running" });
    if (run.oauth && (await run.oauth.expired())) {
      const message = "O login do Databricks expirou. Clique em Entrar com Databricks.";
      onStep({ id: "access", state: "fail", note: message });
      await this.db.pool.query("UPDATE model_provider SET checked_at = now(), check_ok = false, check_note = $2 WHERE user_id = $1", [userId, message]);
      return { ok: false, reason: "auth", message };
    }
    onStep({ id: "access", state: "ok" });
    const probe = this.opts.probe ?? claudeCodeProbe;
    const gateway = KINDS[r.kind].gateway;
    let levels: ProviderModels = { strong: r.model_strong, medium: r.model_medium, fast: r.model_fast };
    if (!gateway) {
      onStep({ id: "reply", state: "running", model: levels.fast });
      const result = await probe(run.env, run.observe, levels.fast);
      onStep({ id: "reply", state: result.ok ? "ok" : "fail", model: levels.fast, ...(result.ok ? {} : { note: result.message }) });
      await this.keepCheck(userId, result, null);
      return result;
    }
    const listed = only === "levels" ? [] : (await this.listModels(userId)).models;
    const names = [...new Set([...listed, levels.fast, levels.medium, levels.strong])];
    const tried = new Map<string, CredentialTestResult>();
    // A few at a time: each check is a Claude Code process.
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < names.length; i = next++) {
        const model = names[i];
        onStep({ id: model, state: "running", model });
        const res = await probe(run.env, run.observe, model).catch((e) => ({ ok: false, message: (e as Error).message }) as CredentialTestResult);
        tried.set(model, res);
        onStep({ id: model, state: res.ok ? "ok" : "fail", model, ...(res.ok ? {} : { note: res.message }) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, names.length) }, worker));
    // A 403 on a model while another answered with the same sign-in: the account works, only that model is not allowed.
    const anyOk = [...tried.values()].some((t) => t.ok);
    for (const [model, t] of tried) {
      if (!anyOk || t.reason !== "refused") continue;
      tried.set(model, { ...t, reason: "model", message: MODEL_DENIED });
      onStep({ id: model, state: "fail", model, note: MODEL_DENIED });
    }
    const available = names.filter((n) => tried.get(n)?.ok);
    const broken = TIERS.filter((tier) => !tried.get(levels[tier])?.ok);
    let result: CredentialTestResult;
    if (!broken.length) {
      const extra = names.length - available.length;
      result = {
        ok: true,
        message: `O Claude Code respondeu por este provedor: ${available.length} de ${names.length} modelos disponíveis.`,
        ...(extra ? { notes: [extra === 1 ? "1 modelo ficou marcado como indisponível." : `${extra} modelos ficaram marcados como indisponíveis.`] } : {}),
      };
    } else {
      const first = tried.get(levels[broken[0]])!;
      result = { ...first, message: `${levels[broken[0]]}: ${first.message}` };
      // A level on a model that failed: the best one that answered, for the person to confirm.
      const suggest = suggestModels(levels, Object.fromEntries([...tried].map(([n, t]) => [n, { ok: t.ok, note: null }])));
      if (suggest) result.suggest = suggest;
    }
    await this.keepCheck(userId, result, Object.fromEntries([...tried].map(([n, t]) => [n, { ok: t.ok, note: t.ok ? null : t.message }])), only === "levels");
    return result;
  }

  /** Keeps a test's result and, for a gateway, which models answered. merge: adds to the models already known. */
  private async keepCheck(userId: string, result: CredentialTestResult, models: Record<string, ModelCheck> | null, merge = false) {
    // A test that worked shows the provider takes requests again: paused steps go on.
    await this.db.pool.query(
      `UPDATE model_provider SET checked_at = now(), check_ok = $2, check_note = $3,
              model_checks = CASE WHEN $4::jsonb IS NULL THEN NULL WHEN $5 THEN coalesce(model_checks, '{}'::jsonb) || $4::jsonb ELSE $4::jsonb END,
              paused_at = CASE WHEN $2 THEN NULL ELSE paused_at END, paused_note = CASE WHEN $2 THEN NULL ELSE paused_note END
        WHERE user_id = $1`,
      [userId, result.ok, result.message, models ? JSON.stringify(models) : null, merge],
    );
  }

  /** Asks Anthropic for a fresh reading of the person's plan usage (subscriptions only; throttled, see PlanUsage.refresh). */
  async refreshUsage(userId: string) {
    const r = await this.row(userId);
    if (r?.kind === "subscription") await this.usage.refresh(userId, this.box.open(r.secret_enc), r.secret_hint);
  }
}
