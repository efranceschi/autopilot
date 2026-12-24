/**
 * What happens to the findings of a document review between its rounds: which
 * documents each one changes, which ones still count, what a person decided
 * about them, and what changed since the round before.
 */
import type { DocKind, OpenFinding, ReviewFinding } from "@auto-pilot/protocol";
import type { Stage } from "./flow.js";

type ReviewStage = Extract<Stage, { kind: "review" }>;

/** A person's word about one finding: how to fix it, or that it does not matter. */
export interface FindingChoice {
  id: string;
  note?: string | undefined;
  dismiss?: boolean | undefined;
}

/**
 * The documents a review may send back, sources first, so what depends on them is revised after them.
 * The brief is left out: it is what the person answered, not something to rewrite.
 */
export function fixable(stage: ReviewStage): DocKind[] {
  return [...stage.sources.filter((k) => k !== "brief"), ...stage.docs];
}

export const concerns = (f: Pick<OpenFinding, "artifact" | "also">, kind: DocKind) => f.artifact === kind || (f.also ?? []).includes(kind);

/**
 * A round's findings as they are kept. Each one points only at documents that can change; one the person dismissed
 * goes away; a note the person wrote stays with its finding until it is fixed. When the round only `verifies` the one
 * before, a new problem in text that did not change is kept as advice, unless it is critical: it does not count.
 */
export function settleFindings(found: readonly ReviewFinding[], o: { kinds: readonly DocKind[]; fallback: DocKind; previous: readonly OpenFinding[]; dismissed: readonly OpenFinding[]; verifies: boolean }): OpenFinding[] {
  const kept = found.filter((f) => !o.dismissed.some((d) => d.id === f.repeats));
  const unique = new Set(kept.map((f) => f.id)).size === kept.length;
  return kept.map(({ repeats, unchanged, ...f }, i) => {
    const known = o.previous.find((p) => p.id === repeats);
    const artifact = (o.kinds as readonly string[]).includes(f.artifact) ? f.artifact : o.fallback;
    const advisory = o.verifies && f.severity !== "critical" && (known ? !!known.advisory : unchanged);
    return {
      ...f,
      // The person's choices name findings by id, so a round never has the same one twice.
      id: unique ? f.id : `F-${i + 1}`,
      artifact,
      also: [...new Set(f.also)].filter((k) => o.kinds.includes(k) && k !== artifact),
      ...(known?.note ? { note: known.note } : {}),
      ...(advisory ? { advisory } : {}),
    };
  });
}

/** The findings that count for the score. */
export const counted = (findings: readonly OpenFinding[]) => findings.filter((f) => !f.advisory);

/** Takes a choice only the person can make, and they have not made it yet. */
const asksPerson = (f: OpenFinding) => !f.advisory && !f.note && f.severity !== "low" && !!f.question && (f.options?.length ?? 0) > 1;

/** The findings to put to the person as soon as they appear; the author fixes the others alone. */
export const questions = (findings: readonly OpenFinding[]) => findings.filter(asksPerson);

/** What a decision shows, one at a time: the open questions or, when the rounds ran out without any, what still fails the review. */
export function toDecide(findings: readonly OpenFinding[]): OpenFinding[] {
  const open = counted(findings);
  const groups = [questions(findings), open.filter((f) => f.severity === "critical" || f.severity === "high"), open.filter((f) => f.severity !== "low"), open];
  return groups.find((g) => g.length) ?? [];
}

/** The documents to revise: those with a finding that costs points or that the person wrote about; all under review when there is none. */
export function toRevise(stage: ReviewStage, findings: readonly OpenFinding[], present: readonly DocKind[]): DocKind[] {
  const due = counted(findings).filter((f) => f.severity !== "low");
  const noted = findings.filter((f) => f.note);
  const kinds = fixable(stage).filter((k) => present.includes(k) && [...due, ...noted].some((f) => concerns(f, k)));
  return kinds.length ? kinds : stage.docs.filter((k) => present.includes(k));
}

/** Applies the person's choices: what stays open, with their notes, and what they dismissed, under ids of its own. */
export function applyChoices(findings: readonly OpenFinding[], dismissed: readonly OpenFinding[], choices: readonly FindingChoice[]) {
  const by = new Map(choices.map((c) => [c.id, c]));
  const out = findings.filter((f) => by.get(f.id)?.dismiss);
  return {
    open: findings
      .filter((f) => !by.get(f.id)?.dismiss)
      .map((f): OpenFinding => {
        const said = by.get(f.id)?.note;
        if (said === undefined) return f;
        // An empty note takes back the one of an earlier round: the suggestion holds again.
        const { note: _, ...rest } = f;
        return said.trim() ? { ...rest, note: said.trim() } : rest;
      }),
    dismissed: [...dismissed, ...out.map((f, i) => ({ ...f, id: `D-${dismissed.length + i + 1}` }))],
    dismissedIds: out.map((f) => f.id),
  };
}

/** The most a round is told about what changed in one document. */
const MAX_CHANGES = 40_000;

/** The lines that left a document and the ones that came in, under their headings. */
export function lineChanges(before: string, after: string): string {
  const lines = (s: string) => s.split("\n").map((l) => l.trimEnd());
  const only = (a: string[], b: string[], sign: string) => {
    const left = new Map<string, number>();
    for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
    const out: string[] = [];
    let heading = "";
    let shown = "";
    for (const l of a) {
      if (/^#{1,6}\s/.test(l)) heading = l;
      const n = left.get(l) ?? 0;
      if (n) {
        left.set(l, n - 1);
        continue;
      }
      if (!l) continue;
      if (heading !== shown && l !== heading) out.push(`@@ ${heading}`);
      shown = heading;
      out.push(`${sign} ${l}`);
    }
    return out;
  };
  const a = lines(before);
  const b = lines(after);
  const text = [...only(a, b, "-"), ...only(b, a, "+")].join("\n");
  return text.length > MAX_CHANGES ? `${text.slice(0, MAX_CHANGES)}\n(cut: compare the rest yourself)` : text;
}
