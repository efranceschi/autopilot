/** The deploy operation against a real repository and a local HTTP health check. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentConfig, DeployTarget } from "../src/config.js";
import { Ops } from "../src/ops.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

const opCtx = { stepId: "s", signal: new AbortController().signal };

describe("deploy operation", () => {
  let root: string, ws: string, out: string, healthy = true, port = 0;
  const ops = (deploy?: DeployTarget) =>
    new Ops({ serverUrl: "", wsUrl: "", agentId: "a", privateKeyPem: "", maxParallelSteps: 1, allowedRoots: [root], deploy: deploy ? { blog: deploy } : {} } as AgentConfig, { auditFile: null });
  const srv = createServer((_q, r) => r.writeHead(healthy ? 200 : 503).end());
  beforeAll(async () => {
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    port = (srv.address() as { port: number }).port;
    root = realpathSync(mkdtempSync(join(tmpdir(), "ap-dep-")));
    ws = join(root, "blog");
    mkdirSync(ws);
    out = mkdtempSync(join(tmpdir(), "ap-out-"));
    git(ws, "init", "-q", "-b", "main");
    git(ws, "config", "user.email", "t@t");
    git(ws, "config", "user.name", "t");
    for (const v of ["1", "2"]) {
      writeFileSync(join(ws, "VERSION"), v);
      git(ws, "add", "-A");
      git(ws, "commit", "-qm", v);
      git(ws, "tag", `v0.${v}.0`);
    }
  });
  afterAll(() => srv.close());

  const target = (): DeployTarget => ({
    command: `cp VERSION ${out}/live && echo "deploy $AUTOPILOT_TAG"`,
    healthUrl: `http://127.0.0.1:${port}/`,
    rollback: `cp VERSION ${out}/live && echo "rollback to $AUTOPILOT_TAG"`,
    healthTries: 2,
    healthDelayMs: 20,
  });

  it("deploys the tagged version and checks health", async () => {
    const r = await ops(target()).run("deploy", { projectKey: "blog", version: "0.2.0", tag: "v0.2.0", previousTag: "v0.1.0" }, opCtx);
    expect(r).toMatchObject({ deployed: true, healthy: true, rolledBack: false });
    expect(readFileSync(join(out, "live"), "utf8")).toBe("2");
    expect(git(ws, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("rolls back to the previous tag when the health check fails", async () => {
    healthy = false;
    const r = await ops(target()).run("deploy", { projectKey: "blog", version: "0.2.0", tag: "v0.2.0", previousTag: "v0.1.0" }, opCtx);
    expect(r).toMatchObject({ deployed: false, healthy: false, rolledBack: true });
    expect(r.log).toMatch(/rollback to v0.1.0/);
    expect(readFileSync(join(out, "live"), "utf8")).toBe("1");
    healthy = true;
  });

  it("does nothing when this machine has no deploy for the project", async () => {
    const r = await ops().run("deploy", { projectKey: "blog", version: "0.2.0", tag: "v0.2.0" }, opCtx);
    expect(r).toMatchObject({ deployed: false, skipped: true });
    expect(existsSync(join(out, "nothing"))).toBe(false);
  });
});
