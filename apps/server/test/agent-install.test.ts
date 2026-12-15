/**
 * The copy-paste install: the server serves the agent and a script that
 * downloads it, checks its hash, pairs the machine and starts it.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const run = promisify(execFile);
const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("agent install", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  const home = mkdtempSync(join(tmpdir(), "ap-install-"));
  const cli = join(home, ".autopilot-agent", "bin", "autopilot-agent.cjs");
  // No systemd user session here: the script falls back to a background process.
  const shEnv = { ...process.env, HOME: home, AUTOPILOT_AGENT_HOME: join(home, ".autopilot-agent"), XDG_RUNTIME_DIR: join(home, "no-run") };

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
  });
  afterAll(async () => {
    await run("pkill", ["-f", `${cli} run`]).catch(() => {});
    await srv?.app.close();
    await env?.drop();
    rmSync(home, { recursive: true, force: true });
  });

  it("serves the agent as one file whose hash the script checks", async () => {
    const js = await fetch(`${srv.base}/agent/autopilot-agent.cjs`);
    expect(js.status).toBe(200);
    const code = await js.text();
    const sh = await (await fetch(`${srv.base}/agent/install.sh`)).text();
    expect(sh).toContain(`SHA256='${js.headers.get("x-sha256")}'`);
    expect(sh).toContain(`SERVER='${srv.base}'`);
    expect(code.startsWith("#!")).toBe(false);
    const ps1 = await (await fetch(`${srv.base}/agent/install.ps1`)).text();
    expect(ps1).toContain(js.headers.get("x-sha256"));
  }, 30000);

  it("the command shown on the page installs, pairs and starts the agent", async () => {
    await owner.signup("dono@example.com");
    const pc = (await owner.post(`/api/pairing-codes`)).body;
    expect(pc.install.unix).toBe(`curl -fsSL ${srv.base}/agent/install.sh | sh -s -- ${pc.code}`);
    const { stdout } = await run("sh", ["-c", pc.install.unix], { env: shEnv, timeout: 60000 });
    expect(stdout).toContain("Pronto");
    const cfg = JSON.parse(readFileSync(join(home, ".autopilot-agent", "config.json"), "utf8"));
    expect(cfg.serverPublicKey).toBe(srv.relay.serverKey);
    expect(cfg.allowedRoots).toEqual([join(home, "autopilot-workspaces")]);
    expect(existsSync(join(home, ".local", "bin", "autopilot-agent"))).toBe(true);
    await until(() => srv.relay.isOnline(cfg.agentId), 15000);
    const status = await run(join(home, ".local", "bin", "autopilot-agent"), ["status"], { env: shEnv });
    expect(status.stdout).toContain(cfg.agentId);
  }, 90000);
});
