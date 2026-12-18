/**
 * Databricks sign-in with OAuth user-to-machine (U2M), without a custom OAuth
 * app: Databricks' own public client (the one its CLI uses), with PKCE. That
 * client only sends the browser back to localhost, so the person copies the
 * address the browser landed on and pastes it into Auto Pilot. The server
 * then trades the code for an access token (one hour) and a refresh token,
 * and renews the access token by itself.
 *
 * https://docs.databricks.com/aws/en/dev-tools/auth/oauth-u2m
 */
import { createHash, randomBytes } from "node:crypto";

export const CLIENT_ID = "databricks-cli";
export const REDIRECT_URI = "http://localhost:8020";
/** What the Databricks CLI asks for: every API, and a refresh token. */
export const SCOPE = "all-apis offline_access";
/** How long a started sign-in waits for the pasted address. */
export const PENDING_MS = 10 * 60_000;

export const OAUTH_EXPIRED =
  "O login do Databricks de quem pediu este passo expirou. Entre de novo em Provedor de modelos (menu da conta); o passo continua sozinho depois.";

export class OAuthError extends Error {}

export interface Tokens {
  accessToken: string;
  /** Absent when Databricks keeps the refresh token as it was. */
  refreshToken?: string;
  expiresAt: Date;
}

/** The workspace's root address from the gateway address saved for the provider. */
export function workspaceOf(baseUrl: string) {
  const u = new URL(baseUrl);
  return `${u.protocol}//${u.host}`;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** A new sign-in: its secret values and the Databricks page that starts it. */
export function startSignIn(workspace: string) {
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier, "ascii").digest());
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return { state, verifier, url: `${workspace}/oidc/v1/authorize?${q}` };
}

/**
 * Reads the code and state from what the person pasted: the whole address,
 * or just its query. Throws OAuthError with a sentence for the person.
 */
export function readPasted(pasted: string) {
  const text = pasted.trim();
  let q: URLSearchParams;
  try {
    q = /^[a-z]+:\/\//i.test(text) ? new URL(text).searchParams : new URLSearchParams(text.replace(/^[^?]*\?/, ""));
  } catch {
    throw new OAuthError("Não reconheci o endereço. Cole o endereço inteiro que apareceu no navegador depois de entrar.");
  }
  const error = q.get("error");
  if (error) throw new OAuthError(`O Databricks recusou o login: ${q.get("error_description") || error}`);
  const code = q.get("code");
  const state = q.get("state");
  if (!code || !state) throw new OAuthError("O endereço não tem o código do login. Cole o endereço inteiro que apareceu no navegador depois de entrar.");
  return { code, state };
}

type Fetch = typeof fetch;

async function tokenRequest(workspace: string, form: Record<string, string>, f: Fetch): Promise<Tokens> {
  let res: Response;
  try {
    res = await f(`${workspace}/oidc/v1/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...form }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw Object.assign(new Error(`Não consegui falar com o Databricks: ${(e as Error).message}`), { transient: true });
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const why = String(body.error_description || body.error || `HTTP ${res.status}`);
    // 4xx: the code or the refresh token is no good. Anything else may pass.
    if (res.status >= 400 && res.status < 500) throw new OAuthError(why);
    throw Object.assign(new Error(`O Databricks não respondeu como esperado: ${why}`), { transient: true });
  }
  const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
}

/** Trades the sign-in's code for tokens. */
export function exchangeCode(workspace: string, code: string, verifier: string, f: Fetch = fetch) {
  return tokenRequest(workspace, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier }, f);
}

/** A new access token from the refresh token. OAuthError: the session is over. */
export function refreshTokens(workspace: string, refreshToken: string, f: Fetch = fetch) {
  return tokenRequest(workspace, { grant_type: "refresh_token", refresh_token: refreshToken }, f);
}

/** The small page the browser lands on when this machine catches the sign-in. */
export function callbackPage(ok: boolean, text: string, lang = "pt-BR") {
  const esc = text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>Auto Pilot</title>
<body style="font:16px system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0;color:#1f2937">
<div style="max-width:520px;text-align:center"><div style="font-size:40px">${ok ? "&#10003;" : "&#9888;"}</div><p>${esc}</p></div>
<script>${ok ? "setTimeout(() => window.close(), 1500)" : ""}</script></body>`;
}
