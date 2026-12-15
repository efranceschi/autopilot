import * as client from "openid-client";

export interface OidcOptions {
  /** Issuer URL; its /.well-known/openid-configuration is fetched on first use. */
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Default "openid email profile". */
  scopes?: string;
  /** Button text on the login page, e.g. "Google" or "Keycloak". */
  label?: string;
  /** If set, only e-mails in these domains may get a new account. */
  allowedDomains?: string[];
  /**
   * Accept the provider's e-mail without `email_verified: true`. Only for
   * providers that never send the claim but do own the addresses (e.g. a
   * corporate directory). Invites and account linking match by e-mail.
   */
  trustEmail?: boolean;
  /** Tests only: allow an http:// issuer. */
  allowInsecure?: boolean;
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

/** Thin wrapper over openid-client: authorization code flow with PKCE, state and nonce. */
export class OidcProvider {
  private config?: Promise<client.Configuration>;

  constructor(readonly opts: OidcOptions) {}

  get label() {
    return this.opts.label || "SSO";
  }

  private discover() {
    if (!this.config) {
      const insecure = this.opts.allowInsecure ? { execute: [client.allowInsecureRequests] } : undefined;
      this.config = client
        .discovery(new URL(this.opts.issuer), this.opts.clientId, this.opts.clientSecret, undefined, insecure)
        .catch((e) => {
          this.config = undefined; // retry on the next login
          throw e;
        });
    }
    return this.config;
  }

  /** Starts a login: the caller stores state, nonce and verifier and redirects to `url`. */
  async begin(redirectUri: string, loginHint?: string) {
    const config = await this.discover();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const codeVerifier = client.randomPKCECodeVerifier();
    const params: Record<string, string> = {
      redirect_uri: redirectUri,
      scope: this.opts.scopes || "openid email profile",
      response_type: "code",
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
      state,
      nonce,
    };
    if (loginHint) params.login_hint = loginHint;
    return { url: client.buildAuthorizationUrl(config, params).href, state, nonce, codeVerifier };
  }

  /** Exchanges the code from the callback URL and returns the verified identity. */
  async finish(callbackUrl: URL, checks: { state: string; nonce: string; codeVerifier: string }): Promise<OidcIdentity> {
    const config = await this.discover();
    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      pkceCodeVerifier: checks.codeVerifier,
      idTokenExpected: true,
    });
    const claims = tokens.claims()!;
    let info: Record<string, unknown> = claims;
    if (typeof claims.email !== "string" && tokens.access_token) {
      info = { ...(await client.fetchUserInfo(config, tokens.access_token, claims.sub)), ...claims };
    }
    const email = typeof info.email === "string" ? info.email.trim().toLowerCase() : null;
    const name = [info.name, info.preferred_username, email?.split("@")[0]].find((v) => typeof v === "string" && v.trim()) as
      | string
      | undefined;
    return {
      issuer: config.serverMetadata().issuer,
      subject: claims.sub,
      email,
      emailVerified: info.email_verified === true || info.email_verified === "true" || !!this.opts.trustEmail,
      name: name?.trim().slice(0, 120) ?? null,
    };
  }

  domainAllowed(email: string) {
    const domains = this.opts.allowedDomains?.filter(Boolean);
    if (!domains?.length) return true;
    const domain = email.split("@").pop()!.toLowerCase();
    return domains.some((d) => d.toLowerCase() === domain);
  }
}

export function oidcFromEnv(env: NodeJS.ProcessEnv): OidcOptions | undefined {
  const issuer = env.AUTOPILOT_OIDC_ISSUER;
  const clientId = env.AUTOPILOT_OIDC_CLIENT_ID;
  if (!issuer || !clientId) return undefined;
  return {
    issuer,
    clientId,
    clientSecret: env.AUTOPILOT_OIDC_CLIENT_SECRET || undefined,
    scopes: env.AUTOPILOT_OIDC_SCOPES || undefined,
    label: env.AUTOPILOT_OIDC_LABEL || undefined,
    allowedDomains: env.AUTOPILOT_OIDC_ALLOWED_DOMAINS?.split(",").map((d) => d.trim()).filter(Boolean),
    trustEmail: env.AUTOPILOT_OIDC_TRUST_EMAIL === "true",
  };
}
