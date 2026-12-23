import type { Client } from "./db/db.js";

/** Which tools a project's steps work with: Auto Pilot's own ones only where the project asked for them and the agent has what they need. */
export async function toolMode(c: Pick<Client, "query">, projectId: string, machineId: string | null): Promise<"guide" | "strict" | undefined> {
  const r = (
    await c.query(
      `SELECT settings->'tools'->>'mode' AS mode,
              coalesce((SELECT info->>'tools' = 'true' AND info->>'follow' = 'true' FROM machines WHERE id = $2), false) AS able
         FROM projects WHERE id = $1`,
      [projectId, machineId],
    )
  ).rows[0];
  return r?.able && (r.mode === "guide" || r.mode === "strict") ? r.mode : undefined;
}
