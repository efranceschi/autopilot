/**
 * Isolation of what a project runs: its commands see only the project's folder
 * and the folders a person freed for it. The agent builds it (isolate.go). A new
 * project comes with it on; one from before has nothing saved, which is off.
 */
import { z } from "zod";
import type { Isolation } from "@auto-pilot/protocol";
import type { Client } from "./db/db.js";

/** A freed folder or file: absolute, or from the home of who runs the agent. The home and the disk as a whole are not one. */
export const FreedFolder = z
  .string()
  .trim()
  .max(1000)
  .transform((p) => p.replace(/\/+$/, ""))
  .refine((p) => /^(~\/|\/)[^\0\n]+$/.test(p) && !p.split("/").includes(".."));
/**
 * auto: on because new projects are, not by a person's choice. An agent that can't isolate then runs without it, and the
 * settings say so; once the agent can, it is isolated by itself. Turned on by a person, it never runs without it.
 */
export const IsolationSettings = z.object({ enabled: z.boolean(), auto: z.literal(true).optional(), folders: z.array(FreedFolder).max(50).default([]) });
export const NEW_PROJECT_ISOLATION: z.infer<typeof IsolationSettings> = { enabled: true, auto: true, folders: [] };

export const CANNOT_ISOLATE = "O agente deste projeto não consegue isolar os comandos. Atualize o agente (no Linux, ele precisa do bubblewrap) ou desligue o isolamento em Configurações.";

/** The project's isolation on a machine: undefined when it is off. `able` says whether the agent can do it. */
export async function isolationOf(c: Pick<Client, "query">, projectId: string, machineId: string): Promise<{ able: boolean; must: boolean; extra: string[] } | undefined> {
  const r = (
    await c.query<{ isolation: unknown; able: boolean }>(
      `SELECT settings->'isolation' AS isolation, coalesce((SELECT info->>'isolate' = 'true' FROM machines WHERE id = $2), false) AS able
         FROM projects WHERE id = $1`,
      [projectId, machineId],
    )
  ).rows[0];
  const s = IsolationSettings.safeParse(r?.isolation);
  return s.success && s.data.enabled ? { able: r!.able, must: !s.data.auto, extra: s.data.folders } : undefined;
}

/** What a call to the machine is limited to: everything a step does there, and only commands for a page (which runs Auto Pilot's own git). */
export interface Limits {
  isolate?: Isolation;
  commandsOnly?: boolean;
}

/** The project's folder is chosen, and a deploy is this machine's own command: neither belongs to what is limited. */
const OUTSIDE = new Set(["workspace", "deploy"]);
export const limitOf = (l: Limits | undefined, op: string) => (!l?.isolate || OUTSIDE.has(op) || (l.commandsOnly && op !== "exec") ? undefined : l.isolate);
