/**
 * The credential Claude runs use, one per person: a long-lived token of their
 * own Claude subscription, made with `claude setup-token` and handed to Claude
 * Code as CLAUDE_CODE_OAUTH_TOKEN. Each person sets theirs on their own page;
 * it is stored encrypted, with a key that lives outside the database. A step
 * runs with the token of the person who pays for it (see payer.ts):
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

/** Text of the error a step fails with when its payer has no token; the UI links it to the page. */
export const MISSING_CREDENTIAL = "Sem subscrição do Claude configurada para quem pediu este passo.";
export const missingCredential = (name?: string | null) =>
  `${MISSING_CREDENTIAL} ${name ? `${name} precisa` : "A pessoa precisa"} salvar o token da própria subscrição em Subscrição Claude (menu da conta) e clicar em Continuar.`;

/** Prefix of the error of a run the API refused for its credential. */
export const REJECTED_CREDENTIAL =
  "A API da Anthropic recusou o token da subscrição de quem pediu este passo. Confira o token em Subscrição Claude (o botão Testar mostra o motivo).";

export class MissingCredentialError extends Error {
  readonly code = "missing_anthropic_credential";
  constructor(name?: string | null) {
    super(missingCredential(name));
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
  /** The person's saved token, or nothing. */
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
  /** Whether a run that hits the plan's limit waits for the reset and goes on (the payer's choice). */
  autoResume?: boolean;
  /** Who pays: the person whose subscription runs it. */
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

/** The credential a run gets, or why there is none: its payer has not saved a token. */
export type RunCredentialOrMissing = RunCredential | { missing: true; name: string | null };

export class AnthropicCredentials {
  /** The plan's usage per person, as the runs and the usage endpoint report it. */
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

  private async row(userId: string) {
    return this.db.one<Row>("SELECT oauth_token_enc, oauth_token_hint, updated_at, updated_by FROM anthropic_credential WHERE user_id = $1", [userId]);
  }

  async status(userId: string): Promise<CredentialStatus> {
    const r = await this.row(userId);
    if (!r) return { configured: false, source: null };
    return { configured: true, source: "oauth_token", tokenHint: r.oauth_token_hint, updatedAt: r.updated_at.toISOString() };
  }

  /** `by`: who saved it (the person, or a server administrator for them). */
  async saveToken(userId: string, token: string, by = userId) {
    await this.db.pool.query(
      `INSERT INTO anthropic_credential (user_id, oauth_token_enc, oauth_token_hint, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (user_id) DO UPDATE SET oauth_token_enc = $2, oauth_token_hint = $3, updated_by = $4, updated_at = now()`,
      [userId, this.box.seal(token), tokenHint(token), by],
    );
  }

  async clear(userId: string) {
    await this.db.pool.query("DELETE FROM anthropic_credential WHERE user_id = $1", [userId]);
  }

  /** The person's credential as a Claude run gets it, or null when they have none. */
  async forUser(userId: string): Promise<RunCredential | null> {
    const r = await this.row(userId);
    if (!r) return null;
    const env: Record<string, string> = {};
    // Only the person's token: a credential in the server's environment is never passed on.
    for (const [k, v] of Object.entries(this.env)) if (v !== undefined && !CREDENTIAL_VARS.includes(k)) env[k] = v;
    if (this.opts.baseUrl) env.ANTHROPIC_BASE_URL = this.opts.baseUrl;
    env.CLAUDE_CODE_OAUTH_TOKEN = this.box.open(r.oauth_token_enc);
    const autoResume = (await this.db.one<{ on: boolean }>("SELECT plan_auto_resume AS on FROM users WHERE id = $1", [userId]))?.on ?? true;
    return { source: "oauth_token", userId, env, observe: (m) => this.usage.observe(userId, m), limitedUntil: () => this.usage.limitedUntil(userId), autoResume, dispose: async () => {} };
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

  /** Checks the person's credential the way runs use it. */
  async test(userId: string): Promise<CredentialTestResult> {
    const run = await this.forUser(userId);
    if (!run) return { ok: false, message: "Nenhum token configurado." };
    return (this.opts.probe ?? claudeCodeProbe)(run.env, run.observe);
  }

  /** Asks Anthropic for a fresh reading of the person's plan usage (throttled; see PlanUsage.refresh). */
  async refreshUsage(userId: string) {
    const r = await this.row(userId);
    if (r) await this.usage.refresh(userId, this.box.open(r.oauth_token_enc), r.oauth_token_hint);
  }
}
