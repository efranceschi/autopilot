/**
 * Stores the diagrams that came with the architecture (as planned) or with the
 * study of an existing project (as built): the latest model of each kind and
 * the draw.io file the server drew from it.
 */
import { AUTO_DIAGRAM_KINDS, type DiagramKind, type DiagramModel } from "@auto-pilot/protocol";
import type { Client } from "../db/db.js";
import { toDrawio } from "../diagrams/drawio.js";
import { audit } from "../steps-repo.js";

/** `scope`: the kinds this run was asked for (by default, the ones drawn without asking); a kind outside it is left as it is. */
export async function storeDiagrams(
  c: Client,
  projectId: string,
  stepId: string,
  basis: "planned" | "built",
  diagrams: DiagramModel[] | undefined,
  scope: readonly DiagramKind[] = AUTO_DIAGRAM_KINDS,
) {
  diagrams = diagrams?.filter((d) => scope.includes(d.kind));
  if (!diagrams?.length) return;
  const language = (await c.query("SELECT language FROM projects WHERE id = $1", [projectId])).rows[0]?.language ?? "pt-BR";
  const kinds: string[] = [];
  for (const d of diagrams) {
    if (kinds.includes(d.kind)) continue;
    kinds.push(d.kind);
    await c.query(
      `INSERT INTO diagrams(project_id, kind, title, subtitle, basis, model, drawio, step_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (project_id, kind) DO UPDATE SET version = diagrams.version + 1, title = EXCLUDED.title, subtitle = EXCLUDED.subtitle,
         basis = EXCLUDED.basis, model = EXCLUDED.model, drawio = EXCLUDED.drawio, step_id = EXCLUDED.step_id, updated_at = now()`,
      [projectId, d.kind, d.title, d.subtitle, basis, JSON.stringify(d), toDrawio(d, language), stepId],
    );
  }
  // A kind the system no longer has (no entities, nowhere to run) is not kept out of date.
  await c.query("DELETE FROM diagrams WHERE project_id = $1 AND kind = ANY($2) AND NOT (kind = ANY($3))", [projectId, [...scope], kinds]);
  await audit(c, projectId, "diagrams.drawn", { target: stepId, detail: { kinds, basis } });
}
