import { describe, expect, it } from "vitest";
import { maskSecrets } from "../src/runner/terminal.js";

describe("terminal output", () => {
  it("hides the values of credential variables", () => {
    const out = maskSecrets("DATABASE_URL=postgres://u:pw@db/x\nPORT=5173\nexport GOOGLE_CLIENT_SECRET=abc123\nSTRIPE_KEY=sk_live_1\nTOKEN:  xyz");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("sk_live_1");
    expect(out).not.toContain("xyz");
    expect(out).toContain("PORT=5173");
    expect(out).toContain("GOOGLE_CLIENT_SECRET=•••");
    expect(out).toContain("postgres://u:•••@db/x");
  });

  it("leaves ordinary output alone", () => {
    const text = "Test Files  4 passed (4)\n  Tests  96 passed (96)";
    expect(maskSecrets(text)).toBe(text);
  });
});

// The terminal against a real agent. This machine has no bubblewrap sandbox set
// up by these tests, so the agent must refuse every command here: the checks
// are the ones that matter for who may run what.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp || !agentBuilt())("terminal route", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client;
  let id: string;
  const tunnels: AgentHandle[] = [];
  const url = () => `/api/projects/${id}/terminal`;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await owner.signup("dono@example.com");
    viewer = srv.client();
    await viewer.signup("leitor@example.com");
    let root = mkdtempSync(join(tmpdir(), "ap-term-"));
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const agent = await pairAgent(srv.base, code, root);
    root = join(root, "term");
    mkdirSync(root);
    tunnels.push(agent);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "term", name: "Term" })).body.id;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    const people = (await owner.get(`/api/projects/${id}/people?q=leitor`)).body;
    const leitor = (people.people ?? people).find((p: any) => p.email === "leitor@example.com");
    await owner.put(`/api/projects/${id}/members/${leitor.id}`, { roles: ["viewer"] });
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("is for who manages the project only", async () => {
    expect((await viewer.post(url(), { command: "echo oi" })).status).toBe(403);
  });

  it("refuses a command with no text", async () => {
    expect((await owner.post(url(), { command: "   " })).status).toBe(400);
  });

  it("refuses sudo, and refuses everything without the folder sandbox", async () => {
    const sudo = await owner.post(url(), { command: "sudo ls", approved: true });
    expect(sudo.status).toBe(403);
    const plain = await owner.post(url(), { command: "echo oi", approved: true });
    expect(plain.status).toBe(403);
    expect(plain.body.error).toMatch(/bwrap|sandbox/);
  });

  it("asks a person before a risky command runs", async () => {
    const r = await owner.post(url(), { command: "git push" });
    expect(r.status).toBe(409);
    expect(r.body.approval).toBe(true);
  });
});
