/**
 * The copy-paste install: the server serves the Go agent per system and a
 * script that downloads it, checks its hash and runs the agent's setup.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const run = promisify(execFile);
const pgUp = await postgresAvailable();

describe.skipIf(!pgUp || !agentBuilt())("agent install", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  const home = mkdtempSync(join(tmpdir(), "ap-install-"));
  const bin = join(home, ".local", "bin", "autopilot-agent");
  const shEnv = { ...process.env, HOME: home, AUTOPILOT_AGENT_HOME: join(home, ".autopilot-agent") };
  let agent: ReturnType<typeof spawn> | null = null;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
  });
  afterAll(async () => {
    agent?.kill("SIGKILL");
    await srv?.app.close();
    await env?.drop();
    rmSync(home, { recursive: true, force: true });
  });

  it("serves the agent for each system, with its hash", async () => {
    const res = await fetch(`${srv.base}/agent/download/linux/amd64`);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    const sum = await (await fetch(`${srv.base}/agent/download/linux/amd64.sha256`)).text();
    expect(sum.slice(0, 64)).toBe(createHash("sha256").update(body).digest("hex"));
    expect(res.headers.get("x-sha256")).toBe(sum.slice(0, 64));
    expect((await fetch(`${srv.base}/agent/download/plan9/amd64`)).status).toBe(404);
    const sh = await (await fetch(`${srv.base}/agent/install.sh`)).text();
    expect(sh).toContain(`SERVER='${srv.base}'`);
    expect(await (await fetch(`${srv.base}/agent/install.ps1`)).text()).toContain("setup");
  }, 120_000);

  it("the command shown on the page installs and pairs the agent; without a code it updates it", async () => {
    await owner.signup("dono@example.com");
    const pc = (await owner.post(`/api/pairing-codes`)).body;
    expect(pc.install.unix).toBe(`curl -fsSL ${srv.base}/agent/install.sh | sh -s -- ${pc.code}`);
    // No terminal here: the interview takes its defaults (run by hand), the folder comes from --dir.
    const dir = join(home, "projetos");
    const { stdout } = await run("sh", ["-c", `${pc.install.unix} --dir ${dir}`], { env: shEnv, timeout: 120_000 });
    expect(stdout).toContain("Pronto");
    const cfg = JSON.parse(readFileSync(join(home, ".autopilot-agent", "config.json"), "utf8"));
    expect(cfg.serverPublicKey).toBe(srv.relay.serverKey);
    expect(cfg.allowedRoots).toEqual([dir]);
    expect(existsSync(bin)).toBe(true);

    agent = spawn(bin, ["run"], { env: shEnv, stdio: "ignore" });
    await until(() => srv.relay.isOnline(cfg.agentId), 15_000);
    expect((await run(bin, ["status"], { env: shEnv })).stdout).toContain(cfg.agentId);

    const upd = await run("sh", ["-c", `curl -fsSL ${srv.base}/agent/install.sh | sh`], { env: shEnv, timeout: 120_000 });
    expect(upd.stdout).toContain("atualizado");
  }, 180_000);
});
