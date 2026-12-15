/**
 * Steps run on the server and reach the machine only through signed calls:
 * real server, Postgres, relay and agent; an executor that uses the machine.
 */
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowRoot } from "../../agent/src/config.js";
import { pair } from "../../agent/src/pair.js";
import { Tunnel } from "../../agent/src/tunnel.js";
import type { Executor } from "../src/runner/executor.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

const echo: Executor = async (ctx) => {
  const file = ctx.path.join(ctx.cwd, "nota.txt");
  await ctx.machine.call("write_file", { path: file, content: String(ctx.step.input.description ?? "") });
  const out: string[] = [];
  const r = await ctx.machine.call("exec", { command: "cat nota.txt; echo; uname -s", cwd: ctx.cwd }, { onOutput: (_s, c) => out.push(c) });
  let refused = "";
  try {
    await ctx.machine.call("read_file", { path: "/etc/hostname" });
  } catch (e) {
    refused = (e as Error).message;
  }
  return { output: { stdout: r.stdout, streamed: out.join(""), refused } };
};

describe.skipIf(!pgUp)("remote execution", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let tunnel: Tunnel;
  let root: string;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: { echo } });
    owner = srv.client();
  });
  afterAll(async () => {
    tunnel?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("runs the step on the server and its operations on the machine, inside the allowed folder", async () => {
    const { orgId } = await owner.signup("dono@example.com", { orgName: "Acme" });
    const projectId = (await owner.post(`/api/orgs/${orgId}/projects`, { key: "notas", name: "Notas" })).body.id;
    const code = (await owner.post(`/api/orgs/${orgId}/pairing-codes`)).body.code;
    root = realpathSync(mkdtempSync(join(tmpdir(), "ap-remote-")));
    const cfg = allowRoot(await pair(srv.base, code), root);
    expect(cfg.serverPublicKey).toBe(srv.relay.serverKey); // pinned at pairing
    await owner.put(`/api/orgs/${orgId}/machines/${cfg.agentId}/projects`, { projectIds: [projectId] });
    tunnel = new Tunnel({ config: cfg, log: () => {}, auditFile: join(root, "audit.jsonl"), minBackoffMs: 50 });
    tunnel.start();
    await until(() => srv.relay.isOnline(cfg.agentId));

    const created = await owner.post(`/api/orgs/${orgId}/projects/${projectId}/steps`, { type: "echo", input: { description: "olá" } });
    const path = `/api/orgs/${orgId}/projects/${projectId}/steps/${created.body.stepId}`;
    const done = await until(async () => {
      const s = (await owner.get(path)).body;
      return ["succeeded", "failed"].includes(s.state) && s;
    });
    expect(done.state).toBe("succeeded");
    expect(done.output.stdout).toMatch(/^olá\n\w+/);
    expect(done.output.streamed).toContain("olá");
    expect(done.output.refused).toMatch(/outside the folders allowed/);
    expect(readFileSync(join(root, "notas", "nota.txt"), "utf8")).toBe("olá");
    const audit = readFileSync(join(root, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(audit.map((a) => [a.op, a.ok])).toEqual([["workspace", true], ["write_file", true], ["exec", true], ["read_file", false]]);
  });
});
