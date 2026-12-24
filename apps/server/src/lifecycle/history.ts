/**
 * What Auto Pilot kept of a project's past, in plain lines, for whoever learns
 * from it: what people decided, what the tests of the milestones sent back, the
 * bugs people reported and what stopped tasks.
 */
import type { Client } from "../db/db.js";
import { maskSecrets } from "../runner/terminal.js";

const line = (s: unknown, max: number) => maskSecrets(String(s ?? "").replace(/\s+/g, " ").trim()).slice(0, max);

export async function projectHistory(c: Client, projectId: string, max = 16_000): Promise<string> {
  const rows = async (sql: string) => (await c.query(sql, [projectId])).rows as Record<string, any>[];
  const parts: [string, string[]][] = [
    [
      "What people answered when asked to decide",
      (await rows("SELECT stage, decision, note FROM checkpoints WHERE project_id = $1 AND status = 'decided' AND NOT decided_by_policy AND coalesce(note, '') <> '' ORDER BY decided_at DESC LIMIT 30"))
        .map((r) => `- ${r.stage} (${r.decision}): ${line(r.note, 400)}`),
    ],
    [
      "What the milestones' tests sent back, the most frequent first",
      (
        await rows(
          `SELECT f->>'title' AS title, max(f->>'dimension') AS dimension, max(f->>'suggestion') AS suggestion, count(*)::int AS n
             FROM gates g, jsonb_array_elements(g.findings) f WHERE g.project_id = $1 AND f->>'severity' <> 'low'
            GROUP BY 1 ORDER BY n DESC, max(g.created_at) DESC LIMIT 40`,
        )
      ).map((r) => `- ${r.dimension}: ${line(r.title, 200)}${r.n > 1 ? ` (${r.n} times)` : ""}. ${line(r.suggestion, 200)}`),
    ],
    [
      "Bugs people reported",
      (await rows("SELECT key, title, status FROM issues WHERE project_id = $1 AND kind = 'bug' ORDER BY created_at DESC LIMIT 30")).map((r) => `- ${r.key} (${r.status}): ${line(r.title, 200)}`),
    ],
    [
      "Requests people turned down",
      (await rows("SELECT key, title FROM issues WHERE project_id = $1 AND status = 'rejected' AND kind <> 'bug' ORDER BY created_at DESC LIMIT 15")).map((r) => `- ${r.key}: ${line(r.title, 200)}`),
    ],
    [
      "Tasks that stopped, and why",
      (await rows("SELECT key, title, blocked_reason FROM tasks WHERE project_id = $1 AND coalesce(blocked_reason, '') <> '' ORDER BY seq DESC LIMIT 15"))
        .map((r) => `- ${r.key} "${line(r.title, 120)}": ${line(r.blocked_reason, 250)}`),
    ],
  ];
  const text = parts.filter(([, l]) => l.length).map(([t, l]) => `### ${t}\n${l.join("\n")}`).join("\n\n");
  return text.length > max ? `${text.slice(0, text.lastIndexOf("\n", max))}\n…` : text;
}
