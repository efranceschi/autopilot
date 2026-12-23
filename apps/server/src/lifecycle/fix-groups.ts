/**
 * A failed gate's findings as fix tasks. A task per finding paid for a fresh
 * copy, its setup, its tests and a merge each time, and tasks side by side on
 * the same file conflicted. So: the words (docs, copy) are one task; the other
 * medium findings are one; the serious ones are grouped by who found them, the
 * same file in the same task, a few at a time.
 */
import type { Finding } from "@auto-pilot/protocol";
import { TEXT_DIMENSIONS } from "../tuning.js";

/** The most serious findings one task takes, so one hard finding does not sink many. */
export const PER_TASK = 5;

export interface FixGroup {
  title: string;
  description: string;
  findings: Finding[];
}

const fileOf = (f: Finding) => (f.file ?? "").replace(/:\d+(?:[-:]\d+)*$/, "");
const list = (all: Finding[]) => all.map((f) => `- ${f.id}: ${f.title}`).join("\n");
const full = (f: Finding) => `${f.detail}\n\nSugestão: ${f.suggestion}`;

function serious(all: Finding[]): FixGroup[] {
  // The same file goes together, with the first auditor that named it.
  const byFile = new Map<string, Finding[]>();
  for (const f of all) {
    const key = fileOf(f) || `\0${f.id}`;
    byFile.set(key, [...(byFile.get(key) ?? []), f]);
  }
  const byAuditor = new Map<string, Finding[]>();
  for (const same of byFile.values()) byAuditor.set(same[0]!.dimension, [...(byAuditor.get(same[0]!.dimension) ?? []), ...same]);
  const groups: Finding[][] = [];
  for (const found of byAuditor.values()) for (let i = 0; i < found.length; i += PER_TASK) groups.push(found.slice(i, i + PER_TASK));
  return groups.map((g) =>
    g.length === 1
      ? { title: `Corrigir ${g[0]!.id}: ${g[0]!.title}`.slice(0, 300), description: full(g[0]!), findings: g }
      : { title: `Corrigir ${g.length} achados do gate: ${g.map((f) => f.id).join(", ")}`.slice(0, 300), description: list(g), findings: g },
  );
}

export function fixGroups(findings: readonly Finding[]): FixGroup[] {
  const open = findings.filter((f) => f.severity !== "low");
  const words = open.filter((f) => TEXT_DIMENSIONS.includes(f.dimension));
  const code = open.filter((f) => !TEXT_DIMENSIONS.includes(f.dimension));
  const out = serious(code.filter((f) => f.severity !== "medium"));
  const mediums = code.filter((f) => f.severity === "medium");
  if (mediums.length) out.push({ title: `Corrigir ${mediums.length} achado(s) médio(s) do gate`, description: list(mediums), findings: mediums });
  if (words.length) out.push({ title: `Corrigir ${words.length} achado(s) de documentação e textos do gate`, description: list(words), findings: words });
  return out;
}
