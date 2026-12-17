/**
 * The credential Claude runs use, one per organization: a long-lived token of
 * a Claude subscription, made with `claude setup-token` and handed to Claude
 * Code as CLAUDE_CODE_OAUTH_TOKEN. An administrator of the organization sets
 * it on the organization's page; it is stored encrypted, with a key that lives
 * outside the database. A project runs with its organization's token only:
 * credentials in the server's environment are never used.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Db } from "./db/db.js";
import { PlanUsage } from "./plan-usage.js";

/** Variables that pick the credential of a Claude Code process. */
const CREDENTIAL_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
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
];

/** Text of the error a step fails with when there is no credential; the UI links it to the page. */
export const MISSING_CREDENTIAL =
  "Sem credencial da Anthropic na organização do projeto: um administrador da organização precisa configurá-la em Organizações antes de os passos com Claude rodarem.";

/** Prefix of the error of a run the API refused for its credential. */
export const REJECTED_CREDENTIAL =
  "A API da Anthropic recusou a credencial da organização. Um administrador da organização precisa conferi-la em Organizações (o botão Testar mostra o motivo).";

export class MissingCredentialError extends Error {
  readonly code = "missing_anthropic_credential";
  constructor() {
    super(MISSING_CREDENTIAL);
  }
}

/** A subscription's long-lived token, as `claude setup-token` prints it. */
export const OAUTH_TOKEN = /^sk-ant-oat\d+-[A-Za-z0-9_-]{20,}$/;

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
  /** The organization's saved token, or nothing. */
  source: "oauth_token" | null;
  tokenHint?: string;
  updatedAt?: string;
  updatedBy?: string | null;
}

/** What one Claude run gets: the environment for its process. */
export interface RunCredential {
  /** Replaces the process environment; undefined = inherit the server's. */
  env?: Record<string, string>;
  source: "oauth_token";
  /** Every message of the run: keeps the plan's usage from its rate-limit events. */
  observe?: (msg: SDKMessage) => void;
  /** While the plan is at its limit: when it takes requests again (epoch ms), null if unknown; 0 when it is not. */
  limitedUntil?: () => number | null;
  /** Whether a run that hits the plan's limit waits for the reset and goes on (the organization's choice). */
  autoResume?: boolean;
  dispose(): Promise<void>;
}

export interface CredentialTestResult {
  ok: boolean;
  /** What was checked, or why it failed, in Portuguese. */
  message: string;
  detail?: string;
}

/** Runs Claude Code once with the given environment and says whether the API took the credential. */
export type CredentialProbe = (env: Record<string, string> | undefined, observe?: (msg: SDKMessage) => void) => Promise<CredentialTestResult>;

type Row = { oauth_token_enc: string; oauth_token_hint: string; updated_at: Date; updated_by: string | null };

export function tokenHint(token: string) {
  return `${token.slice(0, 14)}…${token.slice(-4)}`;
}

/**
 * The real test: one tiny turn of Claude Code, no tools, the way a step runs
 * it. Uses a few tokens of the subscription.
 */
export const claudeCodeProbe: CredentialProbe = async (env, observe) => {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 60_000);
  let stderr = "";
  try {
    for await (const m of query({
      prompt: "Responda apenas: ok",
      options: { env, abortController, maxTurns: 1, tools: [], settingSources: [], stderr: (d) => void (stderr = (stderr + d).slice(-2000)) },
    })) {
      observe?.(m);
      if (m.type === "system" && m.subtype === "api_retry" && m.error_status === 401) {
        abortController.abort();
        return { ok: false, message: "A API da Anthropic recusou o token (401). Gere um novo com claude setup-token.", detail: m.error ?? undefined };
      }
      if (m.type === "result") {
        if (m.subtype === "success") {
          const model = Object.keys(m.modelUsage ?? {})[0];
          return { ok: true, message: `O Claude Code respondeu usando este token${model ? ` (modelo ${model})` : ""}.` };
        }
        return { ok: false, message: "O Claude Code não conseguiu responder com este token.", detail: [m.subtype, ...(m.errors ?? [])].join(": ") };
      }
    }
    return { ok: false, message: "O Claude Code terminou sem resposta.", detail: stderr || undefined };
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, message: abortController.signal.aborted ? "O Claude Code não respondeu em 60 segundos." : "O Claude Code falhou ao iniciar.", detail: `${msg}\n${stderr}`.trim() };
  } finally {
    clearTimeout(timer);
  }
};

export class AnthropicCredentials {
  /** The plan's usage per organization, as the runs and the usage endpoint report it. */
  readonly usage: PlanUsage;
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly opts: {
      /** Anthropic API base URL for runs (tests point it at a fake). */
      baseUrl?: string;
      /** The server's environment (default process.env); its credential variables are never passed on. */
      env?: NodeJS.ProcessEnv;
      /** How Testar checks the token (default: one turn of Claude Code). */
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

  private async row(organizationId: string) {
    return this.db.one<Row>(
      "SELECT oauth_token_enc, oauth_token_hint, updated_at, updated_by FROM anthropic_credential WHERE organization_id = $1",
      [organizationId],
    );
  }

  async status(organizationId: string): Promise<CredentialStatus> {
    const r = await this.row(organizationId);
    if (!r) return { configured: false, source: null };
    const by = r.updated_by ? (await this.db.one<{ name: string }>("SELECT name FROM users WHERE id = $1", [r.updated_by]))?.name ?? null : null;
    return { configured: true, source: "oauth_token", tokenHint: r.oauth_token_hint, updatedAt: r.updated_at.toISOString(), updatedBy: by };
  }

  async saveToken(organizationId: string, token: string, userId: string) {
    await this.db.pool.query(
      `INSERT INTO anthropic_credential (organization_id, oauth_token_enc, oauth_token_hint, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (organization_id) DO UPDATE SET oauth_token_enc = $2, oauth_token_hint = $3, updated_by = $4, updated_at = now()`,
      [organizationId, this.box.seal(token), tokenHint(token), userId],
    );
  }

  async clear(organizationId: string) {
    await this.db.pool.query("DELETE FROM anthropic_credential WHERE organization_id = $1", [organizationId]);
  }

  /** The organization's credential as a Claude run gets it, or null when it has none. */
  async forOrganization(organizationId: string): Promise<RunCredential | null> {
    const r = await this.row(organizationId);
    if (!r) return null;
    const env: Record<string, string> = {};
    // Only the organization's token: a credential in the server's environment is never passed on.
    for (const [k, v] of Object.entries(this.env)) if (v !== undefined && !CREDENTIAL_VARS.includes(k)) env[k] = v;
    if (this.opts.baseUrl) env.ANTHROPIC_BASE_URL = this.opts.baseUrl;
    env.CLAUDE_CODE_OAUTH_TOKEN = this.box.open(r.oauth_token_enc);
    const autoResume = (await this.db.one<{ on: boolean }>("SELECT plan_auto_resume AS on FROM organizations WHERE id = $1", [organizationId]))?.on ?? true;
    return { source: "oauth_token", env, observe: (m) => this.usage.observe(organizationId, m), limitedUntil: () => this.usage.limitedUntil(organizationId), autoResume, dispose: async () => {} };
  }

  /** The credential for one Claude run of a project: its organization's. */
  async forRun(projectId: string): Promise<RunCredential | null> {
    const org = await this.db.one<{ id: string | null }>("SELECT project_organization($1) AS id", [projectId]);
    return org?.id ? this.forOrganization(org.id) : null;
  }

  /** Checks the organization's credential the way runs use it. */
  async test(organizationId: string): Promise<CredentialTestResult> {
    const run = await this.forOrganization(organizationId);
    if (!run) return { ok: false, message: "Nenhuma credencial configurada." };
    return (this.opts.probe ?? claudeCodeProbe)(run.env, run.observe);
  }

  /** Asks Anthropic for a fresh reading of the organization's plan usage (throttled; see PlanUsage.refresh). */
  async refreshUsage(organizationId: string) {
    const r = await this.row(organizationId);
    if (r) await this.usage.refresh(organizationId, this.box.open(r.oauth_token_enc), r.oauth_token_hint);
  }
}
