/**
 * After a milestone's gate runs out of rounds, the next try may run with a stronger model or with more effort.
 * Only with the project's automatic adjustment off (course.ts): a person chooses it on the decision card, and it
 * holds for that milestone's corrections only (a pattern across milestones is strategy-advice.ts's business).
 */
import { loadCourse } from "../course.js";
import { nextEffort } from "../strategy-advice.js";
import { higherEffort, higherModel, nextModel, projectStrategy } from "../tuning.js";

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

export interface RaiseOffer {
  /** What the milestone's corrections run with today. */
  now: { model: string; effort: string };
  /** One step up, or null when it is already at the top. */
  model: string | null;
  effort: string | null;
  recommended: "raise_model" | "raise_effort";
}

/** What can still go up for the milestone behind a checkpoint ("gate:<id>"); null when nothing can, or it is not a gate. */
export async function raiseOffer(c: Queryable, projectId: string, stage: string): Promise<RaiseOffer | null> {
  if (!stage.startsWith("gate:")) return null;
  const ms = (await c.query("SELECT raised_model, raised_effort FROM milestones WHERE id = $1 AND project_id = $2", [stage.slice(5), projectId])).rows[0];
  // With the automatic adjustment on, the corrections already went up by themselves (course.ts).
  if (!ms || (await loadCourse(c, projectId)).config.on) return null;
  const strategy = await projectStrategy(c, projectId);
  const now = { model: higherModel(ms.raised_model, strategy.models.build), effort: higherEffort(ms.raised_effort, strategy.effort) };
  const model = nextModel(now.model);
  const effort = nextEffort(now.effort);
  if (!model && !effort) return null;
  return { now, model, effort, recommended: model ? "raise_model" : "raise_effort" };
}
