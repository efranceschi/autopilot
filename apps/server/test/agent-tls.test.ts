/**
 * A server behind a certificate the machine does not trust (self-signed): the
 * install command carries the key of the certificate, the agent pins it, and
 * when the certificate changes the agent learns the new one from a statement
 * signed by the server it paired with. Agents from before this are asked to
 * update on their own.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { createServer, type TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt } from "./agent.js";
import { installCommands } from "../src/routes/agent-install.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const run = promisify(execFile);
const pgUp = await postgresAvailable();

function selfSigned(dir: string, name: string) {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.crt`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const pem = readFileSync(cert);
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return { key: readFileSync(key), cert: pem, pin: createHash("sha256").update(spki).digest("base64") };
}

describe("install commands", () => {
  const tls = { pin: "cGlu", certSha256: "ab".repeat(32), trusted: false };
  it("are the plain ones when machines trust the certificate", () => {
    expect(installCommands("https://ap.example.com", "C0DE", { ...tls, trusted: true }).unix).toBe("curl -fsSL https://ap.example.com/agent/install.sh | sh -s -- C0DE");
    expect(installCommands("http://127.0.0.1:1", "C0DE", null).unix).toBe("curl -fsSL http://127.0.0.1:1/agent/install.sh | sh -s -- C0DE");
  });
  it("carry the key of a certificate machines do not trust", () => {
    const c = installCommands("https://ap.example.com", "C0DE", tls);
    expect(c.unix).toBe("curl -fsSL --insecure --pinnedpubkey sha256//cGlu https://ap.example.com/agent/install.sh | sh -s -- C0DE --tls-pin cGlu");
    expect(c.windows).toContain(`-eq '${tls.certSha256}'`);
    expect(c.windows).toMatch(/install\.ps1\)\)\) C0DE --tls-pin cGlu$/);
  });
});

describe.skipIf(!pgUp || !agentBuilt())("agent behind a self-signed certificate", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  const home = mkdtempSync(join(tmpdir(), "ap-tls-"));
  const bin = join(home, ".local", "bin", "autopilot-agent");
  const shEnv = { ...process.env, HOME: home, AUTOPILOT_AGENT_HOME: join(home, ".autopilot-agent") };
  let agent: ReturnType<typeof spawn> | null = null;
  const certA = selfSigned(home, "a");
  const certB = selfSigned(home, "b");
  // TLS ends here, in front of the server, as at a reverse proxy.
  const open = new Set<Socket>();
  const proxy = createServer({ key: certA.key, cert: certA.cert }, (client: TLSSocket) => {
    const up = connect(Number(new URL(srv.base).port), "127.0.0.1");
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => up.destroy());
    up.on("error", () => client.destroy());
    client.pipe(up).pipe(client);
  });
  let httpsBase = "";

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const addr = proxy.address();
    httpsBase = `https://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    owner = srv.client();
  });
  afterAll(async () => {
    agent?.kill("SIGKILL");
    for (const s of open) s.destroy();
    proxy.close();
    await srv?.app.close();
    await env?.drop();
    rmSync(home, { recursive: true, force: true });
  });

  it("installs with the pinned key, and follows a certificate change", async () => {
    await owner.signup("dono@example.com");
    srv.opts.publicUrl = httpsBase; // after signing in: the test's login goes to the plain address
    const pc = (await owner.post(`/api/pairing-codes`)).body;
    expect(pc.install.unix).toContain(`--pinnedpubkey sha256//${certA.pin} ${httpsBase}/agent/install.sh`);
    expect(pc.install.unix).toContain(`--tls-pin ${certA.pin}`);

    const dir = join(home, "projetos");
    const { stdout } = await run("sh", ["-c", `${pc.install.unix} --dir ${dir}`], { env: shEnv, timeout: 120_000 });
    expect(stdout).toContain("Pronto");
    const cfgPath = join(home, ".autopilot-agent", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(cfg.tlsPins).toEqual([certA.pin]);
    expect(cfg.wsUrl).toMatch(/^wss:/);

    agent = spawn(bin, ["run"], { env: shEnv, stdio: ["ignore", "ignore", process.env.AGENT_LOG ? "inherit" : "ignore"] });
    await until(() => srv.relay.isOnline(cfg.agentId), 15_000);
    const m = await env.db.one<{ info: { tlsTrust?: boolean } }>("SELECT info FROM machines WHERE id = $1", [cfg.agentId]);
    expect(m?.info.tlsTrust).toBe(true);

    // Another certificate, with another key: the agent drops, asks the server, and comes back.
    proxy.setSecureContext({ key: certB.key, cert: certB.cert });
    for (const s of open) s.destroy();
    await until(() => !srv.relay.isOnline(cfg.agentId), 10_000);
    await until(() => srv.relay.isOnline(cfg.agentId), 40_000);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).tlsPins).toEqual([certA.pin, certB.pin]);

    // The statement is signed with the key the agent pinned at pairing.
    const res = await fetch(`${srv.base}/api/agents/tls-trust`);
    expect(res.status).toBe(200);
    const st = (await res.json()) as { statement: string; signature: string };
    expect(JSON.parse(st.statement).pin).toBe(certB.pin);
    const key = createPublicKey({ key: Buffer.from(srv.relay.serverKey, "base64"), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(st.statement), key, Buffer.from(st.signature, "base64"))).toBe(true);
  }, 180_000);

  it("asks agents from before pinning to update, once", async () => {
    const id = (await env.db.one<{ id: string }>("SELECT id FROM machines LIMIT 1"))!.id;
    await env.db.pool.query("UPDATE machines SET info = info || '{\"agentVersion\": \"0.2.0\", \"tlsTrust\": false}', update_requested_at = NULL, update_error = NULL WHERE id = $1", [id]);
    agent?.kill("SIGKILL"); // offline: the request waits for it
    agent = null;
    await until(() => !srv.relay.isOnline(id), 10_000);
    expect(await srv.agentUpdates.requestTlsTransition()).toBe(1);
    const row = await env.db.one<{ requested: boolean }>("SELECT update_requested_at IS NOT NULL AS requested FROM machines WHERE id = $1", [id]);
    expect(row?.requested).toBe(true);
    // Withdrawn (or refused): not asked again.
    await env.db.pool.query("UPDATE machines SET update_requested_at = NULL WHERE id = $1", [id]);
    expect(await srv.agentUpdates.requestTlsTransition()).toBe(0);
  });
});
