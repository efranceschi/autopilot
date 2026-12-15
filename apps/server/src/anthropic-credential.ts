/**
 * The one credential the server's Claude runs use to reach the Anthropic API.
 * An administrator sets it on the "Credencial do Claude" page, as either:
 *
 * - an API key, stored encrypted with a key that lives outside the database;
 * - Workload Identity Federation (WIF): Auto Pilot is an OIDC issuer, signs a
 *   short identity token, and Claude Code trades it for an Anthropic access
 *   token by itself (ANTHROPIC_FEDERATION_RULE_ID and friends).
 *
 * Without either, credentials already in the server's environment
 * (ANTHROPIC_API_KEY and the like) are used, as before this page existed.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { Db } from "./db/db.js";

export const WIF_SUBJECT = "autopilot-server";
export const WIF_AUDIENCE = "https://api.anthropic.com";
/** Lifetime of each identity token the server signs. */
const IDENTITY_TOKEN_SEC = 15 * 60;
/** How often a run's token file gets a fresh token (each one is exchanged at most once). */
const ROTATE_MS = 2 * 60 * 1000;

/** Variables that pick the credential of a Claude Code process. */
const CREDENTIAL_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
];
/** Any of these in the server's environment means a credential is already there. */
const ENV_CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_FEDERATION_RULE_ID", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/** Text of the error a step fails with when there is no credential; the UI links it to the page. */
export const MISSING_CREDENTIAL =
  "Sem credencial da Anthropic no servidor: um administrador precisa configurá-la em Credencial do Claude antes de os passos com Claude rodarem.";

/** Prefix of the error of a run the API refused for its credential. */
export const REJECTED_CREDENTIAL =
  "A API da Anthropic recusou a credencial do servidor. Um administrador precisa conferi-la em Credencial do Claude (o botão Testar mostra o motivo).";

export class MissingCredentialError extends Error {
  readonly code = "missing_anthropic_credential";
  constructor() {
    super(MISSING_CREDENTIAL);
  }
}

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

export interface WifConfig {
  organizationId: string;
  federationRuleId: string;
  workspaceId?: string;
  serviceAccountId?: string;
}

export interface CredentialStatus {
  configured: boolean;
  /** Where runs get their credential: this page (api_key, wif), the server's environment, or nowhere. */
  source: "api_key" | "wif" | "env" | null;
  apiKeyHint?: string;
  wif?: WifConfig;
  updatedAt?: string;
  updatedBy?: string | null;
}

/** What one Claude run gets: the environment for its process, and cleanup. */
export interface RunCredential {
  /** Replaces the process environment; undefined = inherit the server's. */
  env?: Record<string, string>;
  source: "api_key" | "wif" | "env";
  dispose(): Promise<void>;
}

export interface CredentialTestResult {
  ok: boolean;
  /** What was checked, or why it failed, in Portuguese. */
  message: string;
  detail?: string;
}

type Row = { kind: "api_key" | "wif"; api_key_enc: string | null; api_key_hint: string | null; wif: WifConfig | null; updated_at: Date; updated_by: string | null };
type IssuerKey = { kid: string; privateKey: KeyObject; publicJwk: Record<string, string> };

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const clean = (s: string | undefined) => (s && s.trim() ? s.trim() : undefined);

export function apiKeyHint(key: string) {
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

export class AnthropicCredentials {
  private key?: Promise<IssuerKey>;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly opts: {
      /** The issuer URL (the server's public URL); read on each use. */
      issuer: () => string;
      /** Anthropic API base URL (tests point it at a fake). */
      baseUrl?: string;
      /** The server's environment (default process.env). */
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  private get env() {
    return this.opts.env ?? process.env;
  }
  get baseUrl() {
    return (this.opts.baseUrl ?? this.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/+$/, "");
  }
  get issuer() {
    return this.opts.issuer().replace(/\/+$/, "");
  }

  private async row() {
    return this.db.one<Row>("SELECT kind, api_key_enc, api_key_hint, wif, updated_at, updated_by FROM anthropic_credential");
  }

  private envHasCredential() {
    return ENV_CREDENTIALS.some((v) => !!this.env[v]);
  }

  async status(): Promise<CredentialStatus> {
    const r = await this.row();
    if (r) {
      const by = r.updated_by ? (await this.db.one<{ name: string }>("SELECT name FROM users WHERE id = $1", [r.updated_by]))?.name ?? null : null;
      return {
        configured: true,
        source: r.kind,
        apiKeyHint: r.kind === "api_key" ? r.api_key_hint ?? undefined : undefined,
        wif: r.kind === "wif" ? r.wif ?? undefined : undefined,
        updatedAt: r.updated_at.toISOString(),
        updatedBy: by,
      };
    }
    const env = this.envHasCredential();
    return { configured: env, source: env ? "env" : null };
  }

  async saveApiKey(apiKey: string, userId: string) {
    await this.db.pool.query(
      `INSERT INTO anthropic_credential (id, kind, api_key_enc, api_key_hint, wif, updated_by, updated_at) VALUES (true, 'api_key', $1, $2, NULL, $3, now())
       ON CONFLICT (id) DO UPDATE SET kind = 'api_key', api_key_enc = $1, api_key_hint = $2, wif = NULL, updated_by = $3, updated_at = now()`,
      [this.box.seal(apiKey), apiKeyHint(apiKey), userId],
    );
  }

  async saveWif(cfg: WifConfig, userId: string) {
    const wif: WifConfig = { organizationId: cfg.organizationId.trim(), federationRuleId: cfg.federationRuleId.trim() };
    if (clean(cfg.workspaceId)) wif.workspaceId = clean(cfg.workspaceId);
    if (clean(cfg.serviceAccountId)) wif.serviceAccountId = clean(cfg.serviceAccountId);
    await this.issuerKey(); // the issuer must exist before the first exchange
    await this.db.pool.query(
      `INSERT INTO anthropic_credential (id, kind, api_key_enc, api_key_hint, wif, updated_by, updated_at) VALUES (true, 'wif', NULL, NULL, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET kind = 'wif', api_key_enc = NULL, api_key_hint = NULL, wif = $1, updated_by = $2, updated_at = now()`,
      [JSON.stringify(wif), userId],
    );
  }

  async clear() {
    await this.db.pool.query("DELETE FROM anthropic_credential");
  }

  // ---- OIDC issuer ----

  /** The signing key (ES256), created the first time it is needed. */
  issuerKey(): Promise<IssuerKey> {
    this.key ??= this.loadOrCreateKey().catch((e) => {
      this.key = undefined;
      throw e;
    });
    return this.key;
  }

  private async loadOrCreateKey(): Promise<IssuerKey> {
    const pick = async () => {
      const r = await this.db.one<{ kid: string; private_key_enc: string; public_jwk: Record<string, string> }>(
        "SELECT kid, private_key_enc, public_jwk FROM oidc_issuer_keys WHERE retired_at IS NULL ORDER BY created_at DESC LIMIT 1",
      );
      return r && { kid: r.kid, privateKey: createPrivateKey(this.box.open(r.private_key_enc)), publicJwk: r.public_jwk };
    };
    const found = await pick();
    if (found) return found;
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as Record<string, string>;
    // RFC 7638 thumbprint as the key id.
    const kid = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("base64url");
    const publicJwk = { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y!, kid, alg: "ES256", use: "sig" };
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await this.db.pool.query("INSERT INTO oidc_issuer_keys (kid, private_key_enc, public_jwk) VALUES ($1, $2, $3) ON CONFLICT (kid) DO NOTHING", [
      kid,
      this.box.seal(pem),
      JSON.stringify(publicJwk),
    ]);
    return (await pick())!; // two servers racing still agree on one key
  }

  async jwks() {
    const rows = (
      await this.db.pool.query("SELECT public_jwk FROM oidc_issuer_keys WHERE retired_at IS NULL OR retired_at > now() - interval '1 day' ORDER BY created_at")
    ).rows;
    if (!rows.length) return { keys: [(await this.issuerKey()).publicJwk] };
    return { keys: rows.map((r) => r.public_jwk) };
  }

  discovery() {
    return {
      issuer: this.issuer,
      jwks_uri: `${this.issuer}/.well-known/jwks.json`,
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"],
    };
  }

  /** A fresh, single-use identity token for the token exchange. */
  async identityToken(now = Math.floor(Date.now() / 1000)) {
    const k = await this.issuerKey();
    const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: k.kid }));
    const payload = b64url(
      JSON.stringify({ iss: this.issuer, sub: WIF_SUBJECT, aud: WIF_AUDIENCE, iat: now, nbf: now, exp: now + IDENTITY_TOKEN_SEC, jti: randomUUID() }),
    );
    const sig = sign("sha256", Buffer.from(`${header}.${payload}`), { key: k.privateKey, dsaEncoding: "ieee-p1363" });
    return `${header}.${payload}.${b64url(sig)}`;
  }

  // ---- runs ----

  /** The credential for one Claude run, or null when the server has none. `dir` is the run's private scratch folder. */
  async forRun(dir: string): Promise<RunCredential | null> {
    const r = await this.row();
    const base = () => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(this.env)) if (v !== undefined && !CREDENTIAL_VARS.includes(k)) env[k] = v;
      if (this.opts.baseUrl) env.ANTHROPIC_BASE_URL = this.opts.baseUrl;
      return env;
    };
    if (r?.kind === "api_key" && r.api_key_enc) {
      return { source: "api_key", env: { ...base(), ANTHROPIC_API_KEY: this.box.open(r.api_key_enc) }, dispose: async () => {} };
    }
    if (r?.kind === "wif" && r.wif) {
      const fed = join(dir, "federation");
      await mkdir(join(fed, "cache"), { recursive: true, mode: 0o700 });
      const file = join(fed, "identity-token");
      const refresh = async () => writeFile(file, await this.identityToken(), { mode: 0o600 });
      await refresh();
      // Claude Code rereads the file at every exchange; each token may be exchanged once.
      const timer = setInterval(() => void refresh().catch(() => {}), ROTATE_MS);
      timer.unref();
      const env: Record<string, string> = {
        ...base(),
        ANTHROPIC_FEDERATION_RULE_ID: r.wif.federationRuleId,
        ANTHROPIC_ORGANIZATION_ID: r.wif.organizationId,
        ANTHROPIC_IDENTITY_TOKEN_FILE: file,
        CLAUDE_CODE_FEDERATION_CACHE_DIR: join(fed, "cache"),
      };
      if (r.wif.workspaceId) env.ANTHROPIC_WORKSPACE_ID = r.wif.workspaceId;
      if (r.wif.serviceAccountId) env.ANTHROPIC_SERVICE_ACCOUNT_ID = r.wif.serviceAccountId;
      return {
        source: "wif",
        env,
        dispose: async () => {
          clearInterval(timer);
          await rm(fed, { recursive: true, force: true }).catch(() => {});
        },
      };
    }
    if (this.envHasCredential()) return { source: "env", dispose: async () => {} };
    return null;
  }

  // ---- connection test ----

  /** Trades an identity token for an Anthropic access token, as Claude Code does. */
  async exchange(wif: WifConfig) {
    const body: Record<string, string> = {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await this.identityToken(),
      federation_rule_id: wif.federationRuleId,
      organization_id: wif.organizationId,
    };
    if (wif.workspaceId) body.workspace_id = wif.workspaceId;
    if (wif.serviceAccountId) body.service_account_id = wif.serviceAccountId;
    const res = await fetch(`${this.baseUrl}/v1/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`a troca de token foi recusada (HTTP ${res.status})`), { detail: text.slice(0, 2000) });
    const j = JSON.parse(text) as { access_token?: string; expires_in?: number; scope?: string };
    if (!j.access_token) throw Object.assign(new Error("a troca de token não devolveu access_token"), { detail: text.slice(0, 2000) });
    return { accessToken: j.access_token, expiresIn: j.expires_in, scope: j.scope };
  }

  /** Checks the configured credential with a cheap call (list one model). Costs no tokens. */
  async test(): Promise<CredentialTestResult> {
    const r = await this.row();
    if (!r) {
      if (this.envHasCredential()) return { ok: true, message: "O servidor usa a credencial das variáveis de ambiente; o teste daqui vale só para credenciais salvas nesta página." };
      return { ok: false, message: "Nenhuma credencial configurada." };
    }
    try {
      let client: Anthropic;
      let extra = "";
      if (r.kind === "api_key") client = new Anthropic({ apiKey: this.box.open(r.api_key_enc!), authToken: null, baseURL: this.baseUrl, maxRetries: 0, timeout: 20_000 });
      else {
        const t = await this.exchange(r.wif!);
        extra = ` Token trocado com sucesso${t.scope ? ` (escopo ${t.scope})` : ""}${t.expiresIn ? `, válido por ${Math.round(t.expiresIn / 60)} min` : ""}.`;
        client = new Anthropic({ apiKey: null, authToken: t.accessToken, baseURL: this.baseUrl, maxRetries: 0, timeout: 20_000 });
      }
      const models = await client.models.list({ limit: 1 });
      const first = models.data[0]?.id;
      return { ok: true, message: `A API da Anthropic aceitou a credencial.${extra}${first ? ` Modelo visível: ${first}.` : ""}` };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) return { ok: false, message: "A API da Anthropic recusou a credencial (401).", detail: e.message };
      if (e instanceof Anthropic.PermissionDeniedError) return { ok: false, message: "A credencial não tem permissão para usar a API (403).", detail: e.message };
      if (e instanceof Anthropic.APIConnectionError) return { ok: false, message: "O servidor não conseguiu falar com a API da Anthropic.", detail: e.message };
      if (e instanceof Anthropic.APIError) return { ok: false, message: `A API da Anthropic respondeu com erro ${e.status ?? ""}.`.replace(" .", "."), detail: e.message };
      const err = e as Error & { detail?: string };
      return { ok: false, message: err.message.charAt(0).toUpperCase() + err.message.slice(1) + ".", detail: err.detail };
    }
  }
}
