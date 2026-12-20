/**
 * Agents updated from the server: the real agent takes the signed call,
 * downloads the binary from the server, checks its hash, swaps itself and
 * comes back on the new version; a machine can refuse (policy --updates manual).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_BIN, AGENT_SRC, agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import type { AgentBinaries } from "../src/routes/agent-install.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const NEW = "0.3.0+novo";
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe.skipIf(!pgUp || !agentBuilt())("agent updates from the server", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let newBin: string;
  const procs: ChildProcess[] = [];

  /** A paired agent running from its own copy of the binary (the update replaces it). */
  async function agent(policy?: string[]) {
    const code = (await admin.post(`/api/pairing-codes`)).body.code;
    const a: AgentHandle = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-upd-root-")));
    if (policy) await a.cli("policy", ...policy);
    const dir = mkdtempSync(join(tmpdir(), "ap-upd-bin-"));
    const bin = join(dir, "autopilot-agent");
    copyFileSync(AGENT_BIN, bin);
    const p = spawn(bin, ["run"], { env: a.env, stdio: ["ignore", "ignore", process.env.AGENT_LOG ? "inherit" : "ignore"] });
    p.unref();
    procs.push(p);
    await until(() => srv.relay.isOnline(a.agentId));
    return { ...a, bin };
  }
  const machine = async (id: string) => (await admin.get("/api/machines")).body.find((m: { id: string }) => m.id === id);

  beforeAll(async () => {
    // The "new version" this server hands out: the same agent, built with another version.
    const out = mkdtempSync(join(tmpdir(), "ap-upd-new-"));
    mkdirSync(out, { recursive: true });
    newBin = join(out, "autopilot-agent");
    execFileSync("go", ["build", "-mod=vendor", "-ldflags", `-X github.com/efranceschi/autopilot/apps/agent/internal/agent.Version=${NEW}`, "-o", newBin, "."], {
      cwd: AGENT_SRC,
      env: { ...process.env, CGO_ENABLED: "0" },
    });
    const bins = { version: () => NEW, get: async () => ({ path: newBin, sha256: sha(newBin), name: "autopilot-agent" }) } as unknown as AgentBinaries;
    env = await freshDatabase();
    srv = await startServer(env.db, { agentBinaries: bins, agentUpdateEveryMs: 200 });
    admin = srv.client();
    await admin.signup("admin@example.com");
  }, 120_000);
  afterAll(async () => {
    for (const p of procs) p.kill("SIGKILL");
    await srv?.app.close();
    await env?.drop();
  });

  it("updates one agent: it swaps its binary and comes back on the new version", async () => {
    const a = await agent();
    const before = await machine(a.agentId);
    expect(before).toMatchObject({ outdated: true, update: null, agentVersion: "0.3.0" });

    expect((await admin.post(`/api/machines/${a.agentId}/update`)).status).toBe(200);
    const after = await until(async () => {
      const m = await machine(a.agentId);
      return m.agentVersion === NEW && m.online && !m.update && m;
    }, 30_000);
    expect(after.outdated).toBe(false);
    expect(sha(a.bin)).toBe(sha(newBin));
    const audit = await env.db.pool.query("SELECT action FROM audit_log WHERE target = $1 ORDER BY id", [a.agentId]);
    expect(audit.rows.map((r) => r.action)).toEqual(expect.arrayContaining(["machine.update_requested", "machine.updated"]));
    // Already current: nothing to ask.
    expect((await admin.post(`/api/machines/${a.agentId}/update`)).status).toBe(409);
  }, 60_000);

  it("a machine that turned updates off says so, and 'all' asks every outdated agent", async () => {
    const a = await agent(["--updates", "manual"]);
    const b = await agent();
    expect((await admin.post(`/api/machines/update`)).body.requested).toBe(2);
    const refused = await until(async () => {
      const m = await machine(a.agentId);
      return m.update?.state === "failed" && m;
    }, 30_000);
    expect(refused.update.error).toMatch(/policy --updates server/);
    expect(refused.agentVersion).toBe("0.3.0");
    await until(async () => (await machine(b.agentId)).agentVersion === NEW, 30_000);
    // The failure is cleared when someone withdraws it.
    await admin.del(`/api/machines/${a.agentId}/update`);
    expect((await machine(a.agentId)).update).toBeNull();
  }, 60_000);

  it("restarts an agent from the page: it reconnects on the same binary", async () => {
    const a = await agent(["--updates", "manual"]);
    const conn = () => (srv.relay as any).live.get(a.agentId)?.ws;
    const first = conn();
    const r = await admin.post(`/api/machines/${a.agentId}/restart`, {});
    expect(r.status).toBe(200);
    await until(() => srv.relay.isOnline(a.agentId) && conn() && conn() !== first, 30_000);
    expect((await machine(a.agentId)).agentVersion).toBe("0.3.0");
    const audit = await env.db.pool.query("SELECT action FROM audit_log WHERE target = $1 ORDER BY id", [a.agentId]);
    expect(audit.rows.map((x) => x.action)).toContain("machine.restart");
    const other = srv.client();
    await other.signup("outra@example.com");
    expect((await other.post(`/api/machines/${a.agentId}/restart`, {})).status).toBe(403);
  }, 60_000);

  it("only administrators ask for updates", async () => {
    const other = srv.client();
    await other.signup("pessoa@example.com");
    expect((await other.post(`/api/machines/update`)).status).toBe(403);
  });
});
