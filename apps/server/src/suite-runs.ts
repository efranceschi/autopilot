/** The memory of whole test runs (table suite_runs), as a step sees it. */
import type { Db } from "./db/db.js";
import type { SuiteMemory } from "./runner/suite.js";

/** Older results are forgotten: what is around the code (packages, services) changes too. */
const KEEP_DAYS = 7;

export function suiteMemory(db: Db, projectId: string, machineId: string): SuiteMemory {
  return {
    find: (tree, command) =>
      db.tx(projectId, async (c) => {
        const row = (
          await c.query(
            `SELECT run, at FROM suite_runs WHERE project_id = $1 AND machine_id = $2 AND tree = $3 AND md5(command) = md5($4)
                AND at > now() - make_interval(days => $5)`,
            [projectId, machineId, tree, command, KEEP_DAYS],
          )
        ).rows[0];
        return row ? { ...row.run, at: new Date(row.at) } : null;
      }),
    save: (tree, run) =>
      db.tx(projectId, async (c) => {
        await c.query(
          `INSERT INTO suite_runs(project_id, machine_id, tree, command, run) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (project_id, machine_id, tree, md5(command)) DO UPDATE SET run = excluded.run, at = now()`,
          [projectId, machineId, tree, run.command, JSON.stringify(run).replace(/\\u0000/g, "")],
        );
        await c.query("DELETE FROM suite_runs WHERE project_id = $1 AND at < now() - make_interval(days => $2)", [projectId, KEEP_DAYS]);
      }),
  };
}
