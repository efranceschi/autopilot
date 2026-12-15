/** Deploy executor against a real repository and a local HTTP health check. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StepEnvelope } from "@auto-pilot/protocol";
import type { DeployTarget } from "../src/config.js";
import { deployExecutor } from "../src/deploy-executor.js";
import type { StepContext } from "../src/executor.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

function ctx(ws: string, input: object): StepContext {
  const step = { stepId: "s", attempt: 1, projectId: "blog", type: "deploy_release", input, limits: { maxTurns: 1, timeoutSec: 60 } } as unknown as StepEnvelope;
  return { step, cwd: ws, signal: new AbortController().signal, emit: () => {}, askQuestions: async () => ({ answers: {} }), askPermission: async () => false };
}

describe("deploy executor", () => {
  let ws: string, out: string, healthy = true, port = 0;
  const srv = createServer((_q, r) => r.writeHead(healthy ? 200 : 503).end());
  beforeAll(async () => {
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    port = (srv.address() as { port: number }).port;
    ws = mkdtempSync(join(tmpdir(), "ap-dep-"));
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
    const r = await deployExecutor(() => target())(ctx(ws, { version: "0.2.0", tag: "v0.2.0", previousTag: "v0.1.0" }));
    expect(r.output).toMatchObject({ deployed: true, healthy: true, rolledBack: false });
    expect(readFileSync(join(out, "live"), "utf8")).toBe("2");
    expect(git(ws, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("rolls back to the previous tag when the health check fails", async () => {
    healthy = false;
    const r = await deployExecutor(() => target())(ctx(ws, { version: "0.2.0", tag: "v0.2.0", previousTag: "v0.1.0" }));
    expect(r.output).toMatchObject({ deployed: false, healthy: false, rolledBack: true });
    expect((r.output as any).log).toMatch(/rollback to v0.1.0/);
    expect(readFileSync(join(out, "live"), "utf8")).toBe("1");
    healthy = true;
  });

  it("does nothing when this machine has no deploy for the project", async () => {
    const r = await deployExecutor(() => undefined)(ctx(ws, { version: "0.2.0", tag: "v0.2.0" }));
    expect(r.output).toMatchObject({ deployed: false, skipped: true });
    expect(existsSync(join(out, "nothing"))).toBe(false);
  });
});
