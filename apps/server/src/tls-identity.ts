import { createHash, sign, X509Certificate, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { connect } from "node:tls";

/**
 * The certificate this server is reached with, as an agent sees it. TLS may
 * end at a proxy in front of the server, so the server connects to its own
 * public address (or AUTOPILOT_TLS_PROBE, host:port) and looks.
 */
export type TlsIdentity = {
  /** base64 SHA-256 of the certificate's public key (curl's --pinnedpubkey without "sha256//"). */
  pin: string;
  /** hex SHA-256 of the whole certificate (what Windows PowerShell can check). */
  certSha256: string;
  /** Whether a machine with the usual public CAs trusts it. */
  trusted: boolean;
};

export type TlsProbe = (url: URL) => Promise<TlsIdentity | null>;

export const probeTls: TlsProbe = (url) =>
  new Promise((resolve) => {
    if (url.protocol !== "https:") return resolve(null);
    const override = process.env.AUTOPILOT_TLS_PROBE?.trim();
    const [host, port] = override ? [override.replace(/:\d+$/, ""), Number(/:(\d+)$/.exec(override)?.[1] ?? 443)] : [url.hostname, Number(url.port || 443)];
    const socket = connect({ host, port, servername: isIP(url.hostname) ? undefined : url.hostname, rejectUnauthorized: false, timeout: 5000 }, () => {
      const raw = socket.getPeerCertificate()?.raw;
      const trusted = socket.authorized;
      socket.end();
      if (!raw) return resolve(null);
      const cert = new X509Certificate(raw);
      const spki = cert.publicKey.export({ type: "spki", format: "der" });
      resolve({
        pin: createHash("sha256").update(spki).digest("base64"),
        certSha256: createHash("sha256").update(raw).digest("hex"),
        trusted: trusted && cert.checkHost(url.hostname) !== undefined,
      });
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(null);
    });
    socket.on("error", () => resolve(null));
  });

/** Caches the probe for a few minutes; a failed look is retried sooner. */
export class TlsIdentitySource {
  private cached: { at: number; value: TlsIdentity | null } | null = null;
  private pending: Promise<TlsIdentity | null> | null = null;

  constructor(
    private readonly publicUrl: () => string,
    private readonly signingKey: KeyObject,
    private readonly probe: TlsProbe = probeTls,
  ) {}

  async get(): Promise<TlsIdentity | null> {
    const ttl = this.cached?.value ? 5 * 60_000 : 30_000;
    if (this.cached && Date.now() - this.cached.at < ttl) return this.cached.value;
    this.pending ??= this.probe(new URL(this.publicUrl()))
      .catch(() => null)
      .then((value) => {
        this.cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => (this.pending = null));
    return this.pending;
  }

  /**
   * A statement, signed with the key agents pinned at pairing, naming the key
   * of the certificate served now. An agent that no longer trusts the
   * certificate (it changed) takes it only if it matches its own connection.
   */
  async statement() {
    // Asked when the certificate changed: look again (at most every few seconds, the route is public).
    if (this.cached && Date.now() - this.cached.at > 5000) this.cached = null;
    const id = await this.get();
    if (!id) return null;
    const statement = JSON.stringify({ pin: id.pin, issuedAt: Date.now() });
    return { statement, signature: sign(null, Buffer.from(statement), this.signingKey).toString("base64") };
  }
}
