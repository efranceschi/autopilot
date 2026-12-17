/**
 * A person asks Claude for the system's diagrams (all, or one kind) from the
 * Diagramas tab: the run's models are stored as draw.io files, the other kinds
 * stay as they were, and the project itself does not move.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const asked: string[][] = [];
const model = (kind: string, title: string) => ({
  kind, title, subtitle: "", edges: [],
  layers: [{ id: "l", label: "Camada", nodes: [{ id: "n", label: title, kind: kind === "data" ? "entity" : "service", tech: "", fields: [] }] }],
});
let fail = false;
const fakes: Record<string, Executor> = {
  draw_diagrams: async (c) => {
    const kinds = (c.step.input as any).kinds as string[];
    asked.push(kinds);
    if (fail) throw new Error("Claude falhou");
    // No deploy is known: that kind is left out even when asked for.
    return { output: { basis: "built", diagrams: kinds.filter((k) => k !== "deploy").map((k) => model(k, `Loja ${k} ${asked.length}`)) } };
  },
};

describe.skipIf(!pgUp || !agentBuilt())("diagrams on demand", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, reader: Client;
  let base: string;
  let agent: AgentHandle;
  const lifecycle = async () => (await owner.get(`${base}/lifecycle`)).body;
  const settled = () => until(async () => { const l = await lifecycle(); return l.diagramsStep && !["queued", "dispatched", "waiting"].includes(l.diagramsStep.state) && l; }, 15000);

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id as string;
    base = `/api/projects/${id}`;
    reader = srv.client();
    const { userId } = await reader.signup("leitor@example.com");
    await owner.put(`${base}/members/${userId}`, { roles: ["viewer"] });
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    agent = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  }, 30000);
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("draws every kind by default, keeps the others when one is redrawn, and never moves the project", async () => {
    expect((await lifecycle()).diagrams).toEqual([]);
    expect((await reader.post(`${base}/diagrams/draw`, {})).status).toBe(403);
    expect((await owner.post(`${base}/diagrams/draw`, { kinds: ["nope"] })).status).toBe(400);

    expect((await owner.post(`${base}/diagrams/draw`, {})).status).toBe(202);
    let l = await until(async () => { const x = await lifecycle(); return x.diagrams.length === 4 && x; }, 15000);
    expect(asked[0]).toEqual(["architecture", "data", "deploy", "flow", "states"]);
    expect(l.diagramsStep.state).toBe("succeeded");
    expect(l.diagrams.map((d: any) => [d.kind, d.version, d.basis])).toEqual([["architecture", 1, "built"], ["flow", 1, "built"], ["data", 1, "built"], ["states", 1, "built"]]);
    expect(l.project.engine).toBe("idle");
    expect(await (await owner.raw("GET", `${base}/diagrams/data`)).text()).toMatch(/Loja data 1/);

    expect((await owner.post(`${base}/diagrams/draw`, { kinds: ["data"] })).status).toBe(202);
    l = await until(async () => { const x = await lifecycle(); return x.diagrams.find((d: any) => d.kind === "data")?.version === 2 && x; }, 15000);
    expect(asked[1]).toEqual(["data"]);
    expect(l.diagrams.map((d: any) => [d.kind, d.version])).toEqual([["architecture", 1], ["flow", 1], ["data", 2], ["states", 1]]);

    // Kinds drawn only on demand: picked, several at once; they sit after the main ones.
    expect((await owner.post(`${base}/diagrams/draw`, { kinds: ["sequence", "integrations"] })).status).toBe(202);
    l = await until(async () => { const x = await lifecycle(); return x.diagrams.length === 6 && x; }, 15000);
    expect(asked[2]).toEqual(["sequence", "integrations"]);
    expect(l.diagrams.map((d: any) => d.kind)).toEqual(["architecture", "flow", "data", "states", "integrations", "sequence"]);

    fail = true;
    expect((await owner.post(`${base}/diagrams/draw`, { kinds: ["architecture"] })).status).toBe(202);
    l = await settled();
    expect(l.diagramsStep.state).toBe("failed");
    expect(l.diagrams.map((d: any) => [d.kind, d.version])).toEqual([["architecture", 1], ["flow", 1], ["data", 2], ["states", 1], ["integrations", 1], ["sequence", 1]]);
  }, 40000);
});
