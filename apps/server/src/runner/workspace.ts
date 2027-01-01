/**
 * The project's workspace on its agent, for reads a page asks for outside a
 * step (the changes of a release, the state of a pull request). Uses the first
 * online agent assigned to the project.
 */
import { isolationOf, type Limits } from "../isolation.js";
import { NO_FOLDER } from "../project-folder.js";
import type { Db } from "../db/db.js";
import type { Relay } from "../relay.js";
import { pathFor } from "./executor.js";
import type { Remote } from "./git.js";

export type ProjectRemote = (Remote & { cwd: string }) | { offline: "no_agent" | "offline" | "no_folder" };

export async function projectRemote(db: Db, relay: Relay, projectId: string, signal: AbortSignal): Promise<ProjectRemote> {
  const found = await db.tx(projectId, async (c) => {
    const key = (await c.query<{ key: string }>("SELECT key FROM projects WHERE id = $1", [projectId])).rows[0]?.key;
    const machines = (
      await c.query<{ id: string; path: string | null }>(
        `SELECT m.id, mp.path FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
          WHERE mp.project_id = $1 AND m.revoked_at IS NULL ORDER BY m.paired_at`,
        [projectId],
      )
    ).rows;
    return { key, machine: machines.find((m) => relay.isOnline(m.id)) ?? null, assigned: machines.length > 0 };
  });
  if (!found.key || !found.machine) return { offline: found.assigned ? "offline" : "no_agent" };
  if (!found.machine.path) return { offline: "no_folder" };
  const limits: Limits = { commandsOnly: true };
  const machine = relay.machine(found.machine.id, null, undefined, limits);
  const ws = await machine.call("workspace", { projectKey: found.key, path: found.machine.path }, { signal });
  // Our own git runs without what a file of the project could make it run.
  const isolation = await db.tx(projectId, (c) => isolationOf(c, projectId, found.machine!.id));
  if (isolation?.able) limits.isolate = { root: ws.path, extra: isolation.extra };
  return { machine, path: pathFor(ws.platform), signal, cwd: ws.path };
}

export const offlineMessage = (r: { offline: "no_agent" | "offline" | "no_folder" }) =>
  r.offline === "no_agent" ? "O projeto não tem agente." : r.offline === "no_folder" ? NO_FOLDER : "O agente do projeto está desconectado.";
