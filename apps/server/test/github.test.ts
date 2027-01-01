/**
 * GitHub through the project's agent (a fake gh on its PATH): the release's
 * pull request, publishing by merging it and closing the issues imported before.
 */
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
const seen: Record<string, any> = {};

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }] }] }] }),
  implement_task: async (c) => ok({ summary: "feito", commit: "abc", files: [] }),
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} }),
  release_review: async (c) => {
    seen.review = c.step.input;
    return ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "", ...((c.step.input as any).github ? { pr: { number: 7, url: "https://github.com/acme/app/pull/7" } } : {}) });
  },
  finalize_release: async (c) => {
    seen.finalize = c.step.input;
    return ok({ tag: "v0.1.0", mainCommit: "abc123" });
  },
};

describe.skipIf(!pgUp || !agentBuilt())("GitHub", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let machineId: string;
  const tunnels: AgentHandle[] = [];
  const state = mkdtempSync(join(tmpdir(), "ap-gh-"));

  beforeAll(async () => {
    const bin = mkdtempSync(join(tmpdir(), "ap-bin-"));
    symlinkSync(fileURLToPath(new URL("./fixtures/fake-gh", import.meta.url)), join(bin, "gh"));
    Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state });
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    tunnels.push(cfg);
    cfg.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("opens the release's PR and publishes through it, closing the issues imported before", async () => {
    const id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.patch(`${base}/settings`, { github: { enabled: true } })).body.github).toEqual({ enabled: true });
    // Supervised: it stops at the first confirmation, so the request below joins the queue.
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "supervised" })).status).toBe(201);

    // A request imported from GitHub by an earlier version: it keeps its link.
    await owner.post(`${base}/issues`, { title: "Erro no login", description: "quebra", kind: "bug", severity: "medium" });
    await env.db.tx(id, (c) => c.query("UPDATE issues SET external = $2 WHERE project_id = $1", [id, JSON.stringify({ source: "github", number: 12, url: "https://github.com/acme/app/issues/12" })]));
    let l = (await projectView(owner, base));
    expect(l.issues[0]).toMatchObject({ key: "I-001", title: "Erro no login", kind: "bug", severity: "medium", class: "standard", external: { source: "github", number: 12 } });

    // Through conception and planning (every confirmation approved), then construction.
    for (let i = 0; i < 20; i++) {
      l = (await projectView(owner, base));
      if (l.openCheckpoint?.kind === "release") break;
      if (l.openCheckpoint) await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" });
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(l.openCheckpoint?.kind).toBe("release");
    expect(seen.review.github).toBe(true);
    expect(l.releases[0].pr).toEqual({ number: 7, url: "https://github.com/acme/app/pull/7" });

    // The PR as GitHub sees it, read through the agent.
    writeChecks(state, '[{"name":"test","status":"COMPLETED","conclusion":"SUCCESS"}]');
    const pr = (await owner.get(`${base}/releases/${l.releases[0].id}/pr`)).body;
    expect(pr).toMatchObject({ number: 7, state: "OPEN", reviewDecision: "APPROVED", checks: { passed: 1, failed: 0, pending: 0 } });

    // A maintenance release with the imported issue, then publish: the finalize step goes through the PR and closes it on GitHub.
    await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" });
    await until(async () => (await projectView(owner, base)).releases[0].status === "released", 15000);
    expect(seen.finalize.github).toEqual({ pr: 7 });
    expect(seen.finalize.closeIssues).toEqual([]); // I-001 waits for maintenance, not in R1

    // The maintenance release carries I-001: publishing it closes GitHub issue #12.
    expect((await owner.post(`${base}/maintenance`)).status).toBe(201);
    await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 15000);
    l = (await projectView(owner, base));
    await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" });
    await until(async () => (await projectView(owner, base)).releases[1]?.status === "released", 15000);
    expect(seen.finalize.closeIssues).toEqual([{ number: 12, key: "I-001" }]);
  });
});

function writeChecks(dir: string, json: string) {
  writeFileSync(join(dir, "checks"), json);
}
