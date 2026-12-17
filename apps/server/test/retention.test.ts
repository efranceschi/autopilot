import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compactStepLogs } from "../src/steps-repo.js";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("old executions and long keys", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let projectId: string;
  let machineId: string;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await owner.signup("owner@example.com");
    projectId = (await owner.post("/api/projects", { key: "antigo", name: "Antigo" })).body.id;
    machineId = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('maquina', 'k') RETURNING id")).rows[0].id;
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  const stepWithLog = (finishedDaysAgo: number, lines: number) =>
    env.db.tx(projectId, async (c) => {
      const id = (
        await c.query(
          `INSERT INTO steps(project_id, machine_id, type, state, created_at, finished_at)
           VALUES ($1, $2, 'echo', 'succeeded', now() - make_interval(days => $3), now() - make_interval(days => $3)) RETURNING id`,
          [projectId, machineId, finishedDaysAgo],
        )
      ).rows[0].id as string;
      await c.query(
        `INSERT INTO step_events(project_id, step_id, seq, kind, text)
         SELECT $1, $2, g, CASE WHEN g = 10 THEN 'stderr' WHEN g = 20 THEN 'tool_result' ELSE 'assistant_text' END,
                CASE WHEN g = 20 THEN 'falhou: npm test' ELSE 'linha ' || g END
           FROM generate_series(1, $3) g`,
        [projectId, id, lines],
      );
      return id;
    });

  it("keeps an old execution's last lines and its errors, and leaves recent ones whole", async () => {
    const old = await stepWithLog(120, 1000);
    const recent = await stepWithLog(5, 1000);
    const short = await stepWithLog(120, 30);
    let dropped = 0;
    for (let n = await compactStepLogs(env.db, 90, 200); n > 0; n = await compactStepLogs(env.db, 90, 200)) dropped += n;
    expect(dropped).toBe(1000 - 200 - 2);

    const step = (id: string) => owner.get(`/api/projects/${projectId}/steps/${id}`).then((r) => r.body);
    const o = await step(old);
    expect(o.eventsDropped).toBe(798);
    expect(o.eventCount).toBe(202);
    const all = (await owner.get(`/api/projects/${projectId}/steps/${old}/events?before=2000000000&limit=5000`)).body.events;
    expect(all.slice(0, 2).map((e: any) => e.seq)).toEqual([10, 20]); // the errors stay
    expect(all[2].seq).toBe(801);
    expect((await step(recent)).eventCount).toBe(1000);
    expect(await step(short)).toMatchObject({ eventCount: 30, eventsDropped: 0 });
    // A compacted step is not looked at again.
    expect(await compactStepLogs(env.db, 90, 200)).toBe(0);
  });

  it("accepts task and issue keys past 99999", async () => {
    await env.db.tx(projectId, async (c) => {
      const r = (await c.query("INSERT INTO releases(project_id, seq, title, goal, plan_version) VALUES ($1, 1, 'R', 'g', 1) RETURNING id", [projectId])).rows[0].id;
      const m = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, label) VALUES ($1, $2, 1, 'M', 'M1.1') RETURNING id", [projectId, r])).rows[0].id;
      await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, description) VALUES ($1, $2, 'T-100000', 100000, 't', 'd')", [projectId, m]);
      await c.query("INSERT INTO issues(project_id, key, seq, title, description, kind, class) VALUES ($1, 'I-100000', 100000, 'i', 'd', 'bug', 'standard')", [projectId]);
    });
    const found = (await owner.get(`/api/projects/${projectId}/backlog/tasks?q=T-100000`)).body.items;
    expect(found.map((t: any) => t.key)).toEqual(["T-100000"]);
  });
});
