/** Whole test runs kept in the database, by project, machine, content and command. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { suiteMemory } from "../src/suite-runs.js";
import { type Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("suite memory", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {});
    owner = srv.client();
    await owner.signup("dono@example.com");
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("finds only the same content, command, machine and project, and forgets old results", async () => {
    const project = async (key: string) => (await owner.post("/api/projects", { key, name: key })).body.id as string;
    const [a, b] = [await project("um"), await project("dois")];
    const machine = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('m', 'k') RETURNING id")).rows[0].id as string;
    const mem = suiteMemory(env.db, a!, machine);
    const run = { command: "npm test", ok: true, code: 0, output: "fim", tests: null };
    await mem.save("t1", run);
    expect(await mem.find("t1", "npm test")).toMatchObject({ ...run, at: expect.any(Date) });
    expect(await mem.find("t2", "npm test")).toBeNull();
    expect(await mem.find("t1", "npm run e2e")).toBeNull();
    expect(await suiteMemory(env.db, b!, machine).find("t1", "npm test")).toBeNull();
    expect(await suiteMemory(env.db, a!, randomUUID()).find("t1", "npm test")).toBeNull();
    // The newest result of the same content stays.
    await mem.save("t1", { ...run, ok: false, code: 1 });
    expect(await mem.find("t1", "npm test")).toMatchObject({ ok: false });
    await env.db.tx(a!, (c) => c.query("UPDATE suite_runs SET at = now() - interval '8 days'"));
    expect(await mem.find("t1", "npm test")).toBeNull();
    await mem.save("t3", run);
    expect((await env.db.tx(a!, (c) => c.query("SELECT tree FROM suite_runs"))).rows).toEqual([{ tree: "t3" }]);
  });
});
