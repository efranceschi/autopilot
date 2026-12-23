/** Where a project's map is kept (projects.project_map), as a step sees it. */
import type { Db } from "./db/db.js";
import { ProjectMap, type MapMemory } from "./runner/project-map.js";

/** Notes of what tasks found out; only the last ones matter. */
const NOTES = 10;

export function mapMemory(db: Db, projectId: string): MapMemory {
  return {
    load: () =>
      db.tx(projectId, async (c) => {
        const r = (await c.query("SELECT project_map AS m FROM projects WHERE id = $1", [projectId])).rows[0]?.m;
        const map = ProjectMap.safeParse(r?.map);
        return map.success ? { map: map.data, key: String(r.key ?? ""), notes: Array.isArray(r.notes) ? r.notes.map(String) : [] } : null;
      }),
    save: (r) =>
      db.tx(projectId, async (c) => {
        await c.query("UPDATE projects SET project_map = $2 WHERE id = $1", [projectId, JSON.stringify(r).replace(/\\u0000/g, "")]);
        // The app's start button needs the command in the settings; one a person set stays.
        if (r.map.run) {
          await c.query(
            `UPDATE projects SET settings = settings || jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || jsonb_build_object('run', $2::text))
              WHERE id = $1 AND COALESCE(settings->'commands'->>'run', '') = ''`,
            [projectId, r.map.run],
          );
        }
      }),
    learn: (note) =>
      db.tx(projectId, async (c) => {
        const r = (await c.query("SELECT project_map AS m FROM projects WHERE id = $1 FOR UPDATE", [projectId])).rows[0]?.m;
        if (!r || (r.notes ?? []).includes(note)) return;
        await c.query("UPDATE projects SET project_map = $2 WHERE id = $1", [projectId, JSON.stringify({ ...r, key: "", notes: [...(r.notes ?? []), note].slice(-NOTES) }).replace(/\\u0000/g, "")]);
      }),
  };
}
