/**
 * Planning by hand, on the Backlog board: a person drags items between
 * "Sem release" (the pool) and the releases that have not started yet, and
 * makes new releases by dropping an item on "Nova release".
 *
 * An item is one of two things, shown under one key:
 * - a queued issue (open, standard/intangible/current class), until it is placed
 *   in a release, where it becomes a task (the issue keeps its key on the board,
 *   also when the task goes back to the pool);
 * - a task, in a planned release or in the pool (milestone_id NULL).
 *
 * A dropped item lands in the release's "A organizar" milestone (kind 'loose')
 * unless the person drops it on a milestone. Claude groups the loose items into
 * milestones before the release is built (organize_release). What a person
 * placed is pinned: a replan keeps those releases and pool tasks.
 *
 * Everything runs inside the caller's transaction, with the project locked.
 */
import { OrganizeOutput } from "@auto-pilot/protocol";
import type { z } from "zod";
import type { Client } from "../db/db.js";
import { audit } from "../steps-repo.js";

export class PlanningError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

export type MoveTarget = { pool: true } | { release: number; milestone?: number } | { newRelease: true; title?: string };

/** Title of the loose milestone, as Claude and people see it. */
export const LOOSE_TITLE = "A organizar";

type Source =
  | { kind: "issue"; issue: { id: string; key: string; title: string; description: string; kind: string; class: string; requirements: unknown } }
  | { kind: "task"; task: { id: string; key: string; milestone_id: string | null; issue_id: string | null; release_id: string | null } };

/** What a key (T-012 or I-034) names on the board, if it can still be moved. */
async function resolve(c: Client, projectId: string, key: string): Promise<Source> {
  if (/^I-\d{3,7}$/.test(key)) {
    const issue = (await c.query("SELECT * FROM issues WHERE project_id = $1 AND key = $2", [projectId, key])).rows[0];
    if (!issue) throw new PlanningError("item não encontrado", 404);
    if (issue.status === "open" && ["standard", "intangible", "current"].includes(issue.class)) return { kind: "issue", issue };
    if (!issue.task_id) throw new PlanningError("esta issue não vai para o backlog");
    return resolveTask(c, projectId, "id", issue.task_id);
  }
  if (/^T-\d{3,7}$/.test(key)) return resolveTask(c, projectId, "key", key);
  throw new PlanningError("item inválido", 400);
}

async function resolveTask(c: Client, projectId: string, by: "id" | "key", value: string): Promise<Source> {
  const t = (
    await c.query(
      `SELECT t.id, t.key, t.status, t.milestone_id, t.issue_id, m.release_id, r.status AS release_status, r.start_confirmed_at
         FROM tasks t LEFT JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
        WHERE t.project_id = $1 AND t.${by} = $2`,
      [projectId, value],
    )
  ).rows[0];
  if (!t) throw new PlanningError("item não encontrado", 404);
  if (t.status !== "todo" || (t.milestone_id && (t.release_status !== "planned" || t.start_confirmed_at))) {
    throw new PlanningError("só itens de releases que ainda não começaram podem ser movidos");
  }
  return { kind: "task", task: t };
}

/** Work on a release is going on: started, or told to start and still being organized (hotfixes too). */
const STARTED = "(r.status NOT IN ('planned', 'released') OR (r.status = 'planned' AND (r.start_confirmed_at IS NOT NULL OR r.kind = 'hotfix')))";

export async function releaseUnderWay(c: Client, projectId: string) {
  return !!(await c.query(`SELECT 1 FROM releases r WHERE r.project_id = $1 AND ${STARTED} LIMIT 1`, [projectId])).rowCount;
}

/** The release a person starts next: the first planned one with something in it. An empty one does not hold the project. */
export async function nextPlanned(c: Client, projectId: string) {
  return (
    await c.query(
      `SELECT r.id, r.seq, r.title, r.awaiting_since FROM releases r
        WHERE r.project_id = $1 AND r.status = 'planned' AND r.kind <> 'hotfix' AND r.start_confirmed_at IS NULL
          AND EXISTS (SELECT 1 FROM milestones m JOIN tasks t ON t.milestone_id = m.id WHERE m.release_id = r.id)
        ORDER BY r.seq LIMIT 1`,
      [projectId],
    )
  ).rows[0] as { id: string; seq: number; title: string; awaiting_since: Date | null } | undefined;
}

/** The release being planned, which waits for a person to start it; null when the project does something else. */
export async function awaitingStart(c: Client, projectId: string) {
  const waits = await c.query(
    `SELECT 1 FROM projects p WHERE p.id = $1 AND p.engine = 'waiting'
        AND NOT EXISTS (SELECT 1 FROM checkpoints k WHERE k.project_id = p.id AND k.status = 'open')`,
    [projectId],
  );
  if (!waits.rowCount || (await releaseUnderWay(c, projectId))) return null;
  return (await nextPlanned(c, projectId)) ?? null;
}

/** Everything that waits without a release: requests in the queue and tasks set aside, oldest first. */
export async function poolKeys(c: Client, projectId: string) {
  return (
    await c.query(
      `SELECT key FROM (
         SELECT key, created_at AS at FROM issues WHERE project_id = $1 AND status = 'open' AND requirements IS NOT NULL AND class IN ('standard', 'intangible', 'current')
         UNION ALL
         SELECT t.key, coalesce(i.created_at, now()) FROM tasks t LEFT JOIN issues i ON i.id = t.issue_id WHERE t.project_id = $1 AND t.milestone_id IS NULL) x ORDER BY at, key`,
      [projectId],
    )
  ).rows.map((r) => r.key as string);
}

/** A release that has not started yet (planned, not a hotfix). */
async function plannedRelease(c: Client, projectId: string, seq: number) {
  const r = (await c.query("SELECT id, seq, title, status, kind, start_confirmed_at FROM releases WHERE project_id = $1 AND seq = $2", [projectId, seq])).rows[0];
  if (!r) throw new PlanningError("release não encontrada", 404);
  if (r.status !== "planned" || r.kind === "hotfix" || r.start_confirmed_at) throw new PlanningError(`a release R${seq} já começou: abra uma issue para pedir algo nela`);
  return r as { id: string; seq: number; title: string };
}

/** The release's loose milestone ("A organizar"), made when missing. */
async function looseMilestone(c: Client, projectId: string, releaseId: string) {
  const m = (await c.query("SELECT id FROM milestones WHERE release_id = $1 AND kind = 'loose' LIMIT 1", [releaseId])).rows[0];
  if (m) return m.id as string;
  const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [releaseId])).rows[0].n as number;
  return (
    await c.query("INSERT INTO milestones(project_id, release_id, seq, title, kind) VALUES ($1,$2,$3,$4,'loose') RETURNING id", [projectId, releaseId, seq, LOOSE_TITLE])
  ).rows[0].id as string;
}

/** A new release at the end of the line, made by a person. Returns its number. */
export async function createRelease(c: Client, projectId: string, userId: string | null, title?: string) {
  const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM releases WHERE project_id = $1", [projectId])).rows[0].n as number;
  const plan = (await c.query("SELECT coalesce(max(plan_version), 1) AS v FROM releases WHERE project_id = $1", [projectId])).rows[0].v as number;
  const id = (
    await c.query("INSERT INTO releases(project_id, seq, title, goal, plan_version, pinned) VALUES ($1,$2,$3,'',$4,true) RETURNING id", [
      projectId, seq, title?.trim() || "Nova release", plan,
    ])
  ).rows[0].id as string;
  await audit(c, projectId, "release.created", { userId, target: id, detail: { seq } });
  return { id, seq };
}

/** Moves an item to the pool, to a release (its loose milestone or a given milestone) or to a new release. */
export async function moveItem(c: Client, projectId: string, userId: string | null, key: string, to: MoveTarget) {
  const src = await resolve(c, projectId, key);
  const fromMilestone = src.kind === "task" ? src.task.milestone_id : null;
  const fromRelease = src.kind === "task" ? src.task.release_id : null;
  let release: { id: string; seq: number } | null = null;
  let milestoneId: string | null = null;
  if ("newRelease" in to) {
    release = await createRelease(c, projectId, userId, to.title);
  } else if ("release" in to) {
    release = await plannedRelease(c, projectId, to.release);
  }
  if (release) {
    if ("release" in to && to.milestone !== undefined) {
      const m = (await c.query("SELECT id FROM milestones WHERE release_id = $1 AND seq = $2", [release.id, to.milestone])).rows[0];
      if (!m) throw new PlanningError("marco não encontrado", 404);
      milestoneId = m.id as string;
    } else {
      milestoneId = await looseMilestone(c, projectId, release.id);
    }
  }

  let taskKey = key;
  if (src.kind === "issue") {
    if (milestoneId && release) {
      const i = src.issue;
      if (!i.requirements) throw new PlanningError("este pedido ainda espera respostas: abra-o e responda antes de levá-lo a uma release");
      const n = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM tasks WHERE project_id = $1", [projectId])).rows[0].n as number;
      taskKey = `T-${String(n).padStart(3, "0")}`;
      const taskId = (
        await c.query(
          `INSERT INTO tasks(project_id, milestone_id, key, seq, title, description, class, kind, origin, issue_id, pinned)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) RETURNING id`,
          [projectId, milestoneId, taskKey, n, `${i.key}: ${i.title}`, i.description, i.class === "intangible" ? "intangible" : "standard",
            i.kind === "bug" ? "fix" : "feature", JSON.stringify({ issue: i.key }), i.id],
        )
      ).rows[0].id as string;
      await c.query("UPDATE issues SET status = 'scheduled', task_id = $2, release_id = $3 WHERE id = $1", [i.id, taskId, release.id]);
    }
  } else {
    const t = src.task;
    taskKey = t.key;
    // An issue's task keeps its key in the pool too (keys are never reused); the issue follows it.
    await c.query("UPDATE tasks SET milestone_id = $2, pinned = true WHERE id = $1", [t.id, milestoneId]);
    if (t.issue_id) await c.query("UPDATE issues SET release_id = $2 WHERE id = $1", [t.issue_id, release?.id ?? null]);
  }

  // The loose milestone it left goes away when empty; both releases are now the person's.
  if (fromMilestone && fromMilestone !== milestoneId) {
    await c.query("DELETE FROM milestones m WHERE m.id = $1 AND m.kind = 'loose' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.milestone_id = m.id)", [fromMilestone]);
  }
  await c.query("UPDATE releases SET pinned = true WHERE id = ANY($1::uuid[])", [[fromRelease, release?.id].filter(Boolean)]);
  await pruneDependencies(c, projectId);
  await audit(c, projectId, "backlog.moved", { userId, target: projectId, detail: { key, to: release ? `R${release.seq}` : "pool" } });
  return { key: taskKey, release: release?.seq ?? null };
}

/**
 * Dependencies that can no longer be met in build order are dropped: a task never
 * waits for one in the pool or in a release built after its own.
 */
async function pruneDependencies(c: Client, projectId: string) {
  const rows = (
    await c.query(
      `SELECT t.id, t.key, t.depends_on, r.seq AS release_seq, r.status AS release_status
         FROM tasks t LEFT JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
        WHERE t.project_id = $1 AND t.status <> 'done'`,
      [projectId],
    )
  ).rows as { id: string; key: string; depends_on: string[]; release_seq: number | null; release_status: string | null }[];
  const where = new Map(rows.map((r) => [r.key, r.release_seq]));
  for (const r of rows) {
    if (!r.depends_on?.length) continue;
    const keep = r.depends_on.filter((k) => {
      if (!where.has(k)) return true; // done (or unknown): nothing to wait for
      const dep = where.get(k);
      return r.release_seq !== null && dep !== null && dep !== undefined && dep <= r.release_seq;
    });
    if (keep.length !== r.depends_on.length) await c.query("UPDATE tasks SET depends_on = $2 WHERE id = $1", [r.id, JSON.stringify(keep)]);
  }
}

/** Renames a release that has not started. */
export async function renameRelease(c: Client, projectId: string, userId: string | null, seq: number, title: string) {
  const r = await plannedRelease(c, projectId, seq);
  await c.query("UPDATE releases SET title = $2, pinned = true WHERE id = $1", [r.id, title.trim()]);
  await audit(c, projectId, "release.renamed", { userId, target: r.id, detail: { seq, title } });
}

/** Removes a release that has not started; its items go back to the pool. */
export async function deleteRelease(c: Client, projectId: string, userId: string | null, seq: number) {
  const r = await plannedRelease(c, projectId, seq);
  const tasks = (
    await c.query("SELECT t.key FROM tasks t JOIN milestones m ON m.id = t.milestone_id WHERE m.release_id = $1 ORDER BY t.seq", [r.id])
  ).rows.map((x) => x.key as string);
  for (const key of tasks) await moveItem(c, projectId, userId, key, { pool: true });
  await c.query("UPDATE issues SET release_id = NULL WHERE release_id = $1", [r.id]);
  await c.query("DELETE FROM releases WHERE id = $1", [r.id]);
  await audit(c, projectId, "release.deleted", { userId, target: r.id, detail: { seq, items: tasks.length } });
}

/** The input of organize_release for a release with loose items, or null when there is nothing to organize. */
export async function organizeInput(c: Client, projectId: string, releaseId: string, language: string, sources: object[], preset?: string) {
  const rel = (await c.query("SELECT seq, title, goal FROM releases WHERE id = $1", [releaseId])).rows[0];
  const tasks = (
    await c.query(
      `SELECT t.key, t.title, t.description, t.estimate FROM tasks t JOIN milestones m ON m.id = t.milestone_id
        WHERE m.release_id = $1 AND m.kind = 'loose' ORDER BY t.priority DESC, t.seq`,
      [releaseId],
    )
  ).rows;
  if (!rel || !tasks.length) return null;
  const milestones = (
    await c.query("SELECT title, goal FROM milestones WHERE release_id = $1 AND kind <> 'loose' ORDER BY seq", [releaseId])
  ).rows;
  return {
    language,
    ...(preset ? { preset } : {}),
    autoAnswer: true,
    release: { seq: rel.seq, title: rel.title, goal: rel.goal },
    milestones,
    tasks: tasks.map((t) => ({ key: t.key, title: t.title, description: t.description.slice(0, 8000), estimate: t.estimate })),
    sources,
  };
}

/**
 * Claude's grouping of a release's loose items: new milestones after the ones it
 * has, with goal and exit check; the items Claude left out go to the last one.
 * Without an answer (the step failed) the loose items become one milestone.
 */
export async function applyOrganize(c: Client, projectId: string, releaseId: string, out: z.infer<typeof OrganizeOutput> | null) {
  const loose = (await c.query("SELECT id FROM milestones WHERE release_id = $1 AND kind = 'loose' LIMIT 1", [releaseId])).rows[0]?.id as string | undefined;
  if (!loose) return;
  const rel = (await c.query("SELECT title, goal FROM releases WHERE id = $1", [releaseId])).rows[0];
  const keys = (await c.query("SELECT key FROM tasks WHERE milestone_id = $1 ORDER BY priority DESC, seq", [loose])).rows.map((r) => r.key as string);
  const groups = (out?.milestones ?? [])
    .map((m) => ({ ...m, tasks: m.tasks.filter((k) => keys.includes(k)) }))
    .filter((m) => m.tasks.length);
  const placed = new Set<string>();
  for (const g of groups) g.tasks = g.tasks.filter((k) => (placed.has(k) ? false : (placed.add(k), true)));
  const left = keys.filter((k) => !placed.has(k));
  if (!groups.length) groups.push({ title: rel.title, goal: rel.goal, exit_check: "Cada item está feito e coberto por teste", tasks: [] });
  groups[groups.length - 1]!.tasks.push(...left);

  let seq = (await c.query("SELECT coalesce(max(seq), 0) AS n FROM milestones WHERE release_id = $1 AND kind <> 'loose'", [releaseId])).rows[0].n as number;
  // The loose milestone may sit before the new seqs: move it out of the way first.
  await c.query("UPDATE milestones SET seq = 10000 + seq WHERE id = $1", [loose]);
  for (const g of groups) {
    seq++;
    const id = (
      await c.query("INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [
        projectId, releaseId, seq, g.title, g.goal, g.exit_check || "Cada item está feito e coberto por teste",
      ])
    ).rows[0].id as string;
    await c.query("UPDATE tasks SET milestone_id = $2 WHERE project_id = $1 AND key = ANY($3::text[])", [projectId, id, g.tasks]);
  }
  for (const d of out?.depends_on ?? []) {
    if (!keys.includes(d.key)) continue;
    const on = d.on.filter((k) => k !== d.key && keys.includes(k));
    if (on.length) await c.query("UPDATE tasks SET depends_on = (SELECT jsonb_agg(DISTINCT x) FROM jsonb_array_elements(depends_on || $3::jsonb) x) WHERE project_id = $1 AND key = $2", [projectId, d.key, JSON.stringify(on)]);
  }
  await c.query("DELETE FROM milestones WHERE id = $1", [loose]);
  await breakCycles(c, releaseId);
  await audit(c, projectId, "release.organized", { target: releaseId, detail: { milestones: groups.length, byClaude: !!out } });
}

/**
 * A task may only wait for tasks of its own milestone or of earlier ones (the
 * engine builds milestones in order); anything else, or a cycle, is dropped.
 */
async function breakCycles(c: Client, releaseId: string) {
  const rows = (
    await c.query("SELECT t.id, t.key, t.depends_on, m.seq FROM tasks t JOIN milestones m ON m.id = t.milestone_id WHERE m.release_id = $1 ORDER BY m.seq, t.seq", [releaseId])
  ).rows as { id: string; key: string; depends_on: string[]; seq: number }[];
  const seqOf = new Map(rows.map((r) => [r.key, r.seq]));
  const deps = new Map(rows.map((r) => [r.key, (r.depends_on ?? []).filter((k) => !seqOf.has(k) || seqOf.get(k)! <= r.seq)]));
  // Inside a milestone, keep an edge only when it points to a task placed before (no cycles).
  const order = new Map(rows.map((r, i) => [r.key, i]));
  for (const r of rows) {
    const keep = deps.get(r.key)!.filter((k) => !seqOf.has(k) || seqOf.get(k)! < r.seq || order.get(k)! < order.get(r.key)!);
    if (keep.length !== (r.depends_on ?? []).length) await c.query("UPDATE tasks SET depends_on = $2 WHERE id = $1", [r.id, JSON.stringify(keep)]);
  }
}
