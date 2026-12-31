import type { Db } from "./db/db.js";
import type { Haiku } from "./runner/explain.js";
import type { ModelProviders } from "./model-provider.js";
import { projectStrategy } from "./tuning.js";

/** SQL: the last release published, where a bug opened now most likely came from. */
export const LAST_RELEASED = "(SELECT id FROM releases WHERE project_id = $1 AND status = 'released' ORDER BY released_at DESC NULLS LAST, seq DESC LIMIT 1)";

const RELEASES = 12;

/**
 * Which release a bug came from, as the small model sees it: from what each one delivered. It only replaces
 * the suggestion the bug was opened with (the last release); a person confirms it. Best effort: no provider,
 * a single release or a reply that names none leaves the suggestion as it is.
 */
export async function suggestOrigin({ db, credentials, haiku }: { db: Db; credentials: ModelProviders; haiku: Haiku }, projectId: string, userId: string, issueId: string): Promise<number | null> {
  const found = await db.tx(projectId, async (c) => {
    const issue = (await c.query("SELECT key, title, description, created_at FROM issues WHERE id = $1 AND project_id = $2 AND kind = 'bug' AND NOT origin_confirmed", [issueId, projectId])).rows[0];
    if (!issue) return null;
    const releases = (
      await c.query(
        `SELECT r.id, r.seq, r.title, r.goal,
                (SELECT coalesce(json_agg(json_build_object('title', t.title, 'summary', left(coalesce(t.summary, ''), 300)) ORDER BY t.seq), '[]')
                   FROM tasks t JOIN milestones m ON m.id = t.milestone_id WHERE m.release_id = r.id AND t.status = 'done') AS tasks
           FROM releases r WHERE r.project_id = $1 AND r.status = 'released' AND r.released_at <= $2 ORDER BY r.released_at DESC, r.seq DESC LIMIT ${RELEASES}`,
        [projectId, issue.created_at],
      )
    ).rows as { id: string; seq: number; title: string; goal: string; tasks: { title: string; summary: string }[] }[];
    return { issue, releases, model: (await projectStrategy(c, projectId)).models.summary || undefined };
  });
  if (!found || found.releases.length < 2) return null;
  const credential = await credentials.forUser(userId);
  if (!credential) return null;
  let text: string | null;
  try {
    text = await haiku(credential.env, originPrompt(found.issue, found.releases), credential.observe, credential.model?.(found.model));
  } finally {
    await credential.dispose();
  }
  const seq = Number(/"release"\s*:\s*"?R?(\d+)/.exec(text ?? "")?.[1]);
  const release = found.releases.find((r) => r.seq === seq);
  if (!release) return null;
  await db.tx(projectId, (c) => c.query("UPDATE issues SET origin_release_id = $2 WHERE id = $1 AND NOT origin_confirmed", [issueId, release.id]));
  return seq;
}

export function originPrompt(issue: { key: string; title: string; description: string }, releases: { seq: number; title: string; goal: string; tasks: { title: string; summary: string }[] }[]) {
  return [
    "A bug was reported in a software project. Say which release most likely introduced it, from what each one delivered: the one whose work touched the part that fails. When nothing points to one, answer null.",
    'Reply with JSON only: {"release": 3} or {"release": null}.',
    `<bug key="${issue.key}">\n${issue.title}\n${issue.description.slice(0, 4000)}\n</bug>`,
    ...releases.map((r) => `<release number="${r.seq}">\n${r.title}. ${r.goal}\n${r.tasks.slice(0, 40).map((t) => `- ${t.title}${t.summary ? `: ${t.summary.replace(/\s+/g, " ")}` : ""}`).join("\n").slice(0, 5000)}\n</release>`),
  ].join("\n");
}
