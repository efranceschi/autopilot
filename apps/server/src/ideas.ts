/**
 * What a person shows instead of only writing: the pictures pasted in a request, and the
 * ideas tried as a clickable prototype before they become one. An idea is drawn by a
 * write_mockup step of its own (stage "idea"), so it never moves the project.
 */
import { MockupPages } from "@auto-pilot/protocol";
import type { Client } from "./db/db.js";

/** Pictures in one request; the page shrinks each one before sending it. */
export const MAX_IMAGES = 6;
export const IMAGE_BYTES = 3_000_000;
/** Pictures sent and never used in a request go away after a day. */
const LOOSE_HOURS = 24;
const LOOSE_MAX = 60;

export interface Picture {
  mime: string;
  data: Buffer;
}

/** The type of a picture by its first bytes, whatever its name says; null when it is not one we show. */
export function pictureType(b: Buffer): string | null {
  if (b.length < 12) return null;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (/^GIF8[79]a/.test(b.toString("latin1", 0, 6))) return "image/gif";
  return null;
}

/** Keeps a picture for a request still being written; null when too many wait already. */
export async function keepImage(c: Client, projectId: string, userId: string, p: Picture) {
  await c.query("DELETE FROM request_images WHERE project_id = $1 AND issue_id IS NULL AND idea_id IS NULL AND created_at < now() - make_interval(hours => $2)", [projectId, LOOSE_HOURS]);
  const waiting = (await c.query("SELECT count(*)::int AS n FROM request_images WHERE project_id = $1 AND created_by = $2 AND issue_id IS NULL AND idea_id IS NULL", [projectId, userId])).rows[0].n as number;
  if (waiting >= LOOSE_MAX) return null;
  return (await c.query("INSERT INTO request_images(project_id, mime, data, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [projectId, p.mime, p.data, userId])).rows[0].id as string;
}

/** The pictures of a request being written or of an idea, in the order given. */
export async function imagesById(c: Client, projectId: string, ids: string[]): Promise<Picture[]> {
  if (!ids.length) return [];
  return (await c.query("SELECT mime, data FROM request_images WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY array_position($2::uuid[], id)", [projectId, ids])).rows as Picture[];
}
export async function imageIds(c: Client, of: { issue: string } | { idea: string }): Promise<string[]> {
  const [column, id] = "issue" in of ? ["issue_id", of.issue] : ["idea_id", of.idea];
  return (await c.query(`SELECT id FROM request_images WHERE ${column} = $1 ORDER BY created_at, id LIMIT ${MAX_IMAGES}`, [id])).rows.map((r) => r.id as string);
}

/** The person's own pictures, still loose, now belong to the idea. */
export async function giveImages(c: Client, projectId: string, userId: string, ids: string[], ideaId: string) {
  await c.query("UPDATE request_images SET idea_id = $4 WHERE project_id = $1 AND created_by = $2 AND id = ANY($3::uuid[]) AND issue_id IS NULL AND idea_id IS NULL", [projectId, userId, ids, ideaId]);
}

/** A request takes its pictures and, when it came from an idea, everything the idea has. False when that idea was decided already or is still being drawn. */
export async function attachToIssue(c: Client, projectId: string, userId: string, issueId: string, from: { images?: string[]; ideaId?: string }) {
  if (from.ideaId) {
    const filed = await c.query(
      `UPDATE ideas i SET status = 'filed', issue_id = $3
        WHERE i.project_id = $1 AND i.id = $2 AND i.status = 'open' AND EXISTS (SELECT 1 FROM idea_versions v WHERE v.idea_id = i.id)
          AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.project_id = $1 AND s.stage = 'idea' AND s.stage_meta->>'ideaId' = i.id::text AND (s.state IN ('queued','dispatched','waiting') OR (s.state = 'succeeded' AND s.stage_meta->>'version' IS NULL)))`,
      [projectId, from.ideaId, issueId],
    );
    if (!filed.rowCount) return false;
    await c.query("UPDATE request_images SET issue_id = $2 WHERE idea_id = $1", [from.ideaId, issueId]);
  }
  if (from.images?.length)
    await c.query("UPDATE request_images SET issue_id = $4 WHERE project_id = $1 AND created_by = $2 AND id = ANY($3::uuid[]) AND issue_id IS NULL AND idea_id IS NULL", [projectId, userId, from.images, issueId]);
  return true;
}

/** What a request shows besides its text: its pictures and the prototype it came from. */
export async function shownWith(c: Client, issueId: string) {
  const idea = (await c.query("SELECT i.id, v.version, v.content FROM ideas i JOIN idea_versions v ON v.idea_id = i.id WHERE i.issue_id = $1 ORDER BY v.version DESC LIMIT 1", [issueId])).rows[0] as
    | { id: string; version: number; content: string }
    | undefined;
  return { images: await imageIds(c, { issue: issueId }), idea: idea ?? null };
}

const LAST_STEP = `LEFT JOIN LATERAL (SELECT s.id, s.state || CASE WHEN s.state = 'succeeded' THEN coalesce(':' || (s.stage_meta->>'version'), '') ELSE '' END AS state, s.stage_meta->>'request' AS request FROM steps s
   WHERE s.project_id = i.project_id AND s.stage = 'idea' AND s.stage_meta->>'ideaId' = i.id::text ORDER BY s.created_at DESC LIMIT 1) s ON true`;
/** drawing: a version is on its way; failed: the last one did not come; ready: there is one to try. */
// A drawing that ended counts as on its way until its version is written (the step then says which: "succeeded:2");
// version 0 is one that could not be used.
const stateOf = (step: string | null) => (step && ["queued", "dispatched", "waiting", "succeeded"].includes(step) ? "drawing" : step && /^succeeded:[1-9]/.test(step) ? "ready" : "failed");

/** The ideas still being tried, for the Backlog. */
export async function openIdeas(c: Client, projectId: string) {
  return (
    await c.query(
      `SELECT i.id, coalesce(v.title, left(i.text, 120)) AS title, coalesce(v.version, 0) AS version, s.state AS step
         FROM ideas i LEFT JOIN LATERAL (SELECT title, version FROM idea_versions WHERE idea_id = i.id ORDER BY version DESC LIMIT 1) v ON true ${LAST_STEP}
        WHERE i.project_id = $1 AND i.status = 'open' ORDER BY i.created_at LIMIT 100`,
      [projectId],
    )
  ).rows.map(({ step, ...r }) => ({ ...r, state: stateOf(step) })) as { id: string; title: string; version: number; state: string }[];
}

/** An idea with the conversation about it: each version, what was asked for it and the answer. */
export async function ideaTalk(c: Client, projectId: string, ideaId: string) {
  const i = (
    await c.query(`SELECT i.id, i.text, i.kind, i.status, s.id AS "stepId", s.state AS step, s.request FROM ideas i ${LAST_STEP} WHERE i.project_id = $1 AND i.id = $2`, [projectId, ideaId])
  ).rows[0];
  if (!i) return null;
  const versions = (await c.query("SELECT version, title, summary, request, changes, data, created_at FROM idea_versions WHERE idea_id = $1 ORDER BY version", [ideaId])).rows;
  const state = stateOf(i.step);
  return {
    id: i.id as string,
    text: i.text as string,
    kind: i.kind as string | null,
    status: i.status as string,
    state,
    stepId: i.stepId as string | null,
    pending: state === "ready" ? "" : ((i.request as string | null) ?? ""),
    images: await imageIds(c, { idea: ideaId }),
    versions: versions.map((v) => ({
      version: v.version as number,
      title: v.title as string,
      createdAt: v.created_at as Date,
      request: v.request as string,
      answer: (v.changes || v.summary) as string,
      screens: MockupPages.parse(v.data).screens.map(({ id, title }) => ({ id, title })),
    })),
  };
}

/** The last version whole, for whoever draws the next one. */
export async function lastDrawing(c: Client, ideaId: string) {
  const v = (await c.query("SELECT version, content, data FROM idea_versions WHERE idea_id = $1 ORDER BY version DESC LIMIT 1", [ideaId])).rows[0];
  return v ? { version: v.version as number, content: v.content as string, ...MockupPages.parse(v.data) } : null;
}
export async function ideaPages(c: Client, projectId: string, ideaId: string, version: number): Promise<MockupPages | null> {
  const data = (await c.query("SELECT data FROM idea_versions WHERE project_id = $1 AND idea_id = $2 AND version = $3", [projectId, ideaId, version])).rows[0]?.data;
  return data ? MockupPages.parse(data) : null;
}
