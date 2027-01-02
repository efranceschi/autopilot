/**
 * Import of a project built with the dev-kit plugin (its `.dev/` folder) into
 * Auto Pilot. The dev-kit is being discontinued: the import is offered only
 * until DEVKIT_IMPORT_UNTIL.
 *
 * What the dev-kit keeps (conventions.md §2 of dev-kit 3.x):
 * - `.dev/state.json`: the single source of truth (milestones, tasks, issues,
 *   reviews, checkpoints, planned releases, recorded releases, autonomy);
 * - the documents: brief.md, prd.md (or prd/<epic>.md), architecture.md,
 *   decisions.md (ADRs), facts.md, discovery.md, design/ux-flows.md,
 *   design/ui-spec.md and plan.md.
 *
 * The import is deterministic (no Claude): `parseDevkit` turns the files into
 * a plan of rows and `applyDevkit` writes them in the engine's transaction.
 * Keys (T-001, I-004) stay the same, so commits and notes that cite them still
 * match. The `.dev/` folder is only read, never changed.
 */
import type { Client } from "../db/db.js";
import type { Remote } from "../runner/git.js";
import type { DocKind } from "@auto-pilot/protocol";
import { audit } from "../steps-repo.js";
import { MOCKUP_STAGES, STAGES } from "./flow.js";
import type { Autonomy } from "./autonomy.js";
import type { Preset } from "./scoring.js";

/** Last moment the import is offered: the end of 31/03/2027 in Brasília (UTC-3). */
export const DEVKIT_IMPORT_UNTIL = new Date("2027-04-01T03:00:00Z");
/** The last day it is offered, as people read it. */
export const DEVKIT_IMPORT_LAST_DAY = "2027-03-31";
export const devkitImportOpen = (now = new Date()) => now.getTime() < DEVKIT_IMPORT_UNTIL.getTime();

/** The files of `.dev/` the import reads, relative to it. */
export const DEVKIT_FILES = [
  "state.json",
  "brief.md",
  "discovery.md",
  "prd.md",
  "architecture.md",
  "decisions.md",
  "facts.md",
  "design/ux-flows.md",
  "design/ui-spec.md",
  "plan.md",
] as const;

/** What was read from `.dev/`: state.json parsed, the documents as text (missing ones absent). */
export interface DevkitFiles {
  state: unknown;
  docs: Partial<Record<string, string>>;
  /** prd/<epic>.md, in name order, when the PRD was split by epic. */
  prdParts?: { name: string; content: string }[];
}

export class DevkitImportError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

type TaskStatus = "todo" | "done" | "blocked" | "skipped";

export interface ImportTask {
  key: string;
  seq: number;
  title: string;
  description: string;
  acceptance: string[];
  kind: "feature" | "fix";
  class: "standard" | "expedite" | "intangible";
  dependsOn: string[];
  status: TaskStatus;
  blockedReason: string | null;
  commit: string | null;
  startedAt: string | null;
  doneAt: string | null;
}

export interface ImportMilestone {
  /** The dev-kit id (M3, M5.1), for the audit and tests. */
  ref: string;
  title: string;
  goal: string;
  exitCheck: string;
  closed: boolean;
  tasks: ImportTask[];
}

export interface ImportRelease {
  title: string;
  released: boolean;
  version: string | null;
  tag: string | null;
  releasedAt: string | null;
  milestones: ImportMilestone[];
}

export interface ImportIssue {
  key: string;
  seq: number;
  title: string;
  description: string;
  kind: "bug" | "improvement" | "change";
  severity: "critical" | "high" | "medium" | "low" | null;
  class: "expedite" | "current" | "standard" | "intangible" | "change";
  status: "open" | "scheduled" | "done" | "rejected";
  /** Key of the imported task that does it (scheduled issues). */
  taskKey: string | null;
  createdAt: string | null;
  closedAt: string | null;
}

export interface DevkitImport {
  project: string | null;
  language: string | null;
  autonomy: Autonomy;
  preset: Preset;
  startMode: "idea" | "existing" | "operate";
  hasUi: boolean;
  artifacts: { kind: DocKind; title: string; content: string; data: object }[];
  /** Status of each lifecycle stage after the import (done, skipped or pending). */
  stages: Record<string, "done" | "skipped" | "pending">;
  releases: ImportRelease[];
  issues: ImportIssue[];
}

// ---- reading -------------------------------------------------------------------

/** Whether the folder holds a dev-kit project (its `.dev/state.json`). */
export async function hasDevkit(r: Remote & { cwd: string }) {
  const st = await r.machine.call("stat", { path: r.path.join(r.cwd, ".dev", "state.json") }, { signal: r.signal }).catch(() => null);
  return Boolean(st?.exists && st.type === "file");
}

/** Reads `.dev/` through the project's agent. Missing documents are simply absent. */
export async function readDevkit(r: Remote & { cwd: string }): Promise<DevkitFiles> {
  const dev = r.path.join(r.cwd, ".dev");
  const read = async (rel: string, maxBytes = 4 * 1024 * 1024) => {
    try {
      const f = await r.machine.call("read_file", { path: r.path.join(dev, ...rel.split("/")), maxBytes }, { signal: r.signal });
      return f.content;
    } catch {
      return undefined;
    }
  };
  const raw = await read("state.json", 40 * 1024 * 1024);
  if (raw === undefined) throw new DevkitImportError("Não foi possível ler a pasta .dev do projeto.");
  let state: unknown;
  try {
    state = JSON.parse(raw);
  } catch {
    throw new DevkitImportError("O estado do dev-kit (.dev/state.json) está corrompido.");
  }
  const docs: DevkitFiles["docs"] = {};
  for (const name of DEVKIT_FILES.slice(1)) {
    const content = await read(name);
    if (content !== undefined) docs[name] = content;
  }
  let prdParts: DevkitFiles["prdParts"];
  if (!docs["prd.md"]?.trim()) {
    const list = await r.machine.call("list_dir", { path: r.path.join(dev, "prd") }, { signal: r.signal }).catch(() => null);
    const names = (list?.entries ?? []).filter((e) => e.type === "file" && e.name.endsWith(".md")).map((e) => e.name).sort().slice(0, 50);
    prdParts = [];
    for (const name of names) {
      const content = await read(`prd/${name}`);
      if (content) prdParts.push({ name, content });
    }
  }
  return { state, docs, ...(prdParts?.length ? { prdParts } : {}) };
}

// ---- parsing -------------------------------------------------------------------

const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const isoOrNull = (v: unknown) => {
  const s = strOrNull(v);
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** M3 → [3], M5.1 → [5, 1]: plan order of dev-kit milestone ids. */
function milestoneOrder(a: string, b: string) {
  const na = (a.match(/\d+/g) ?? []).map(Number);
  const nb = (b.match(/\d+/g) ?? []).map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? -1) - (nb[i] ?? -1);
    if (d) return d;
  }
  return a.localeCompare(b);
}

const keyNumber = (key: string) => Number(key.replace(/^\D+/, "").replace(/\D.*$/, "")) || 0;

/** The goal paragraph of each milestone in plan.md: the text between its heading and its first field or task. */
export function milestoneGoals(plan: string | undefined): Map<string, string> {
  const goals = new Map<string, string>();
  if (!plan) return goals;
  let current: string | null = null;
  let lines: string[] = [];
  const flush = () => {
    if (current) goals.set(current, lines.join(" ").replace(/\s+/g, " ").trim());
    current = null;
    lines = [];
  };
  for (const line of plan.split(/\r?\n/)) {
    const head = line.match(/^##\s+(M\d+(?:\.\d+)?)\b/);
    if (head) {
      flush();
      current = head[1]!;
      continue;
    }
    if (!current) continue;
    if (/^#{2,3}\s/.test(line) || /^\s*-\s+[a-z_]+:/.test(line)) {
      flush();
      continue;
    }
    if (line.trim()) lines.push(line.trim());
  }
  flush();
  return goals;
}

/** The dev-kit keeps the exit check as {cmd: [...], e2e: [...], acs: [...]}; older plans as text. */
export function exitCheckText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  const o = obj(v);
  return Object.entries(o)
    .map(([k, x]) => [k, (Array.isArray(x) ? x : [x]).map(str).filter(Boolean)] as const)
    .filter(([, xs]) => xs.length)
    .map(([k, xs]) => (k === "acs" ? `acs: ${xs.join(", ")}` : xs.map((x) => `${k}: ${x}`).join("; ")))
    .join("; ");
}

/** dev-kit presence step → Auto Pilot autonomy (1 asks the most, 4 the least). */
function autonomyOf(autonomy: Record<string, any>): Autonomy {
  const step = str(obj(autonomy.presence).step || autonomy.presence);
  if (step === "assisted") return 2;
  if (step === "milestone") return 3;
  if (step === "unattended" || autonomy.level === "unattended") return 4;
  return 1;
}

/** One document from its parts, the empty ones left out. */
const joinDoc = (...parts: (string | undefined)[]) =>
  parts
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join("\n\n---\n\n");

/** First Markdown heading of a document, as its title. */
const titleOf = (content: string, fallback: string) => content.match(/^#\s+(.+)$/m)?.[1]?.trim().slice(0, 200) || fallback;

/** Turns what was read from `.dev/` into rows for Auto Pilot. Throws DevkitImportError when it is not a dev-kit project. */
export function parseDevkit(files: DevkitFiles): DevkitImport {
  const state = obj(files.state);
  if (!Object.keys(state).length || (!("tasks" in state) && !("milestones" in state) && !("phase" in state) && !("autonomy" in state))) {
    throw new DevkitImportError("A pasta .dev não tem um projeto do dev-kit.");
  }
  const d = files.docs;
  const reviews = obj(state.reviews);
  const checkpoints = obj(state.checkpoints);
  const autonomy = obj(state.autonomy);
  const brownfield = obj(state.brownfield);
  const hasUi = str(obj(reviews.design).verdict) !== "n/a";

  // ---- documents
  const artifacts: DevkitImport["artifacts"] = [];
  const prd = d["prd.md"]?.trim() ? d["prd.md"] : joinDoc(...(files.prdParts ?? []).map((p) => p.content));
  const brief = joinDoc(d["brief.md"], d["discovery.md"] ? `# Código existente\n\n${d["discovery.md"].replace(/^#\s+.+\n/, "")}` : undefined);
  const architecture = joinDoc(d["architecture.md"], d["decisions.md"], d["facts.md"]);
  const add = (kind: DocKind, content: string, fallback: string, data: object = {}) => {
    if (content.trim()) artifacts.push({ kind, title: titleOf(content, fallback), content: content.slice(0, 400_000), data });
  };
  add("brief", brief, "Brief", { has_ui: hasUi, existing: Boolean(d["discovery.md"]), imported: "dev-kit" });
  add("prd", prd ?? "", "Requisitos", { has_ui: hasUi });
  add("architecture", architecture, "Arquitetura");
  if (hasUi) {
    add("ux", d["design/ux-flows.md"] ?? "", "UX");
    add("ui", d["design/ui-spec.md"] ?? "", "UI");
  }
  add("plan", d["plan.md"] ?? "", "Plano");
  const has = new Set(artifacts.map((a) => a.kind));

  // ---- tasks
  const rawTasks = obj(state.tasks);
  const known = new Map<string, Record<string, any>>();
  for (const [key, t] of Object.entries(rawTasks)) if (/^T-\d+$/.test(key) && obj(t).milestone) known.set(key, obj(t));
  // Keys outside Auto Pilot's pattern (T-1, legacy ids) get the next free numbers.
  let nextNumber = Math.max(0, ...[...known.keys()].map(keyNumber));
  const keyOf = new Map<string, string>();
  for (const key of [...known.keys()].sort((a, b) => keyNumber(a) - keyNumber(b))) {
    keyOf.set(key, /^T-\d{3,7}$/.test(key) ? key : `T-${String(++nextNumber).padStart(3, "0")}`);
  }
  const statusOf = (t: Record<string, any>): TaskStatus => {
    const s = str(t.status);
    if (s === "done") return "done";
    if (s === "dropped") return "skipped";
    if (s === "blocked") return "blocked";
    // in_progress: what the dev-kit left half done is built again from the last commit.
    return "todo";
  };
  const taskOf = (devKey: string, t: Record<string, any>): ImportTask => {
    const key = keyOf.get(devKey)!;
    const notes = [
      str(t.test_notes).trim() ? `Testes: ${str(t.test_notes).trim()}` : "",
      arr(t.files).length ? `Arquivos: ${arr(t.files).map(str).join(", ")}` : "",
      str(t.contract).trim() ? `Contrato: ${str(t.contract).trim()}` : "",
    ].filter(Boolean);
    const lane = str(t.lane);
    return {
      key,
      seq: keyNumber(key),
      title: clip(str(t.title).trim() || key, 300),
      description: clip(notes.join("\n"), 8000),
      acceptance: arr(t.acceptance).map((a) => clip(str(a), 1000)).filter(Boolean).slice(0, 30),
      kind: str(t.type) === "fix" ? "fix" : "feature",
      class: lane === "hotfix" ? "expedite" : lane === "cooldown" ? "intangible" : "standard",
      dependsOn: arr(t.deps).map(str).filter((k) => known.has(k) && str(known.get(k)!.status) !== "dropped").map((k) => keyOf.get(k)!),
      status: statusOf(t),
      blockedReason: statusOf(t) === "blocked" ? clip(str(t.blocked_reason).trim() || "bloqueada no dev-kit", 2000) : null,
      commit: strOrNull(t.commit),
      startedAt: isoOrNull(t.started_at),
      doneAt: statusOf(t) === "done" ? isoOrNull(t.done_at) : null,
    };
  };

  // ---- milestones
  const rawMilestones = obj(state.milestones);
  const goals = milestoneGoals(d["plan.md"]);
  const tasksByMilestone = new Map<string, ImportTask[]>();
  for (const [key, t] of known) {
    const m = str(t.milestone);
    if (!tasksByMilestone.has(m)) tasksByMilestone.set(m, []);
    tasksByMilestone.get(m)!.push(taskOf(key, t));
  }
  for (const list of tasksByMilestone.values()) {
    const order = (k: string) => {
      const raw = [...keyOf].find(([, v]) => v === k)?.[0] ?? k;
      const s = known.get(raw)?.seq;
      return typeof s === "number" ? s : 1e6 + keyNumber(k);
    };
    list.sort((a, b) => order(a.key) - order(b.key));
  }
  const milestoneIds = [...new Set([...Object.keys(rawMilestones), ...tasksByMilestone.keys()])].sort(milestoneOrder);
  const milestoneOf = (id: string): ImportMilestone => {
    const m = obj(rawMilestones[id]);
    const gate = str(m.gate);
    return {
      ref: id,
      title: clip(str(m.title).trim() || id, 200),
      goal: clip(goals.get(id) ?? "", 2000),
      exitCheck: clip(exitCheckText(m.exit_check), 2000),
      closed: gate === "passed" || gate === "skipped",
      tasks: tasksByMilestone.get(id) ?? [],
    };
  };

  // ---- releases: the planned ones (3.x), or the recorded ones and the rest (older plans)
  const recorded = arr(state.releases).map(obj).filter((r) => !r.hotfix || arr(r.milestones).length);
  const releaseState = obj(state.release_state);
  const releases: ImportRelease[] = [];
  const placed = new Set<string>();
  const recordFor = (rid: string | null, ms: string[]) =>
    recorded.find((r) => (rid && str(r.release) === rid) || (ms.length && ms.every((m) => arr(r.milestones).map(str).includes(m))));
  const releaseOf = (title: string, ids: string[], rid: string | null): ImportRelease => {
    const rec = recordFor(rid, ids);
    const released = Boolean(rec) || (rid !== null && str(obj(releaseState[rid]).status) === "released");
    for (const id of ids) placed.add(id);
    const milestones = ids.map(milestoneOf).map((m) => (released ? { ...m, closed: true } : m));
    return {
      title: clip(title, 200),
      released,
      version: rec ? strOrNull(rec.version) : null,
      tag: rec ? strOrNull(rec.tag) : null,
      releasedAt: rec ? isoOrNull(rec.at) : null,
      milestones,
    };
  };
  const plan = arr(state.release_plan).map(obj);
  if (plan.length) {
    for (const r of plan) {
      const ids = arr(r.milestones).map(str).filter((m) => milestoneIds.includes(m) && !placed.has(m));
      if (ids.length) releases.push(releaseOf(str(r.title).trim() || str(r.id), ids, str(r.id) || null));
    }
  } else {
    for (const rec of recorded) {
      const ids = arr(rec.milestones).map(str).filter((m) => milestoneIds.includes(m) && !placed.has(m));
      if (ids.length) releases.push(releaseOf(`Versão ${str(rec.version) || releases.length + 1}`, ids, str(rec.release) || null));
    }
  }
  const rest = milestoneIds.filter((m) => !placed.has(m));
  if (rest.length) releases.push(releaseOf(`Release ${releases.length + 1}`, rest, null));
  // A milestone with nothing left and nothing done does not become an empty card.
  for (const r of releases) r.milestones = r.milestones.filter((m) => m.tasks.length || m.closed);
  const kept = releases.filter((r) => r.milestones.length);

  // ---- issues
  const taskKeys = new Set(kept.flatMap((r) => r.milestones.flatMap((m) => m.tasks.map((t) => t.key))));
  const issues: ImportIssue[] = [];
  for (const [key, raw] of Object.entries(obj(state.issues))) {
    if (!/^I-\d{3,7}$/.test(key)) continue;
    const i = obj(raw);
    const type = str(i.type);
    const st = str(i.status);
    const linked = arr(i.tasks).map(str).map((k) => keyOf.get(k)).find((k): k is string => !!k && taskKeys.has(k)) ?? null;
    const closed = st === "done" || st === "wontfix" || st === "duplicate";
    const status: ImportIssue["status"] = st === "done" ? "done" : closed ? "rejected" : (st === "scheduled" || st === "in_progress") && linked ? "scheduled" : "open";
    let cls = (["expedite", "current", "standard", "intangible", "change"] as const).find((c) => c === str(i.class)) ?? "standard";
    // An open hotfix or scope change needs the routing a new report gets; imported, it waits in the backlog.
    if (status === "open" && (cls === "expedite" || cls === "change")) cls = cls === "expedite" ? "current" : "standard";
    const severity = (["critical", "high", "medium", "low"] as const).find((s) => s === str(i.severity)) ?? null;
    const description = [
      str(i.origin_text).trim(),
      str(i.note).trim(),
      arr(i.acceptance).length ? `Critérios:\n${arr(i.acceptance).map((a) => `- ${str(a)}`).join("\n")}` : "",
      arr(i.affects).length ? `Afeta: ${arr(i.affects).map(str).join(", ")}` : "",
      type === "reminder" && i.remind_on ? `Lembrete para ${str(i.remind_on)}` : "",
    ].filter(Boolean);
    issues.push({
      key,
      seq: keyNumber(key),
      title: clip(str(i.title).trim() || key, 300),
      description: clip(description.join("\n\n"), 20_000),
      kind: type === "bug" ? "bug" : type === "change" ? "change" : "improvement",
      severity,
      class: cls,
      status,
      taskKey: status === "scheduled" ? linked : null,
      createdAt: isoOrNull(i.created_at),
      closedAt: closed ? isoOrNull(i.closed_at) : null,
    });
  }
  issues.sort((a, b) => a.seq - b.seq);

  // ---- lifecycle stages
  const operate = brownfield.mode === "maintenance" && !taskKeys.size;
  const building = taskKeys.size > 0;
  const passed = (target: string) => ["pass", "n/a"].includes(str(obj(reviews[target]).verdict));
  const confirmed = (target: string) => str(obj(checkpoints[target]).status) === "confirmed";
  const stages: DevkitImport["stages"] = {};
  const own = (key: string): boolean => {
    switch (key) {
      case "interview": return has.has("brief");
      case "prd": return has.has("prd");
      case "prd_review": return passed("prd");
      case "prd_checkpoint": return confirmed("prd") || (passed("prd") && !obj(checkpoints.prd).status);
      case "architecture": return has.has("architecture");
      case "ux": return has.has("ux");
      case "ui": return has.has("ui");
      case "design_review": return passed("design");
      case "plan": return has.has("plan");
      case "plan_review": return passed("plan");
      case "plan_checkpoint": return confirmed("plan") || (passed("plan") && !obj(checkpoints.plan).status);
      default: return false;
    }
  };
  // A stage counts as done when it has its own evidence or a later document exists (the dev-kit went past it).
  const laterDoc = (i: number) => STAGES.slice(i + 1).some((s) => s.kind === "produce" && has.has(s.doc));
  let open = false;
  STAGES.forEach((s, i) => {
    // The dev-kit has no mockup, and an imported project is past it.
    if (MOCKUP_STAGES.includes(s.key)) return void (stages[s.key] = "skipped");
    if (s.kind === "produce" && s.uiOnly && !hasUi) stages[s.key] = "skipped";
    else if (operate) stages[s.key] = s.key === "interview" && has.has("brief") ? "done" : s.key === "interview" ? "pending" : "skipped";
    else if (building) stages[s.key] = s.kind === "produce" && !has.has(s.doc) ? "skipped" : "done";
    else if (!open && (own(s.key) || laterDoc(i))) stages[s.key] = "done";
    else {
      open = true;
      stages[s.key] = "pending";
    }
  });

  const level = str(autonomy.level);
  return {
    project: strOrNull(state.project),
    language: /^[a-z]{2}(-[A-Z]{2})?$/.test(str(state.language)) ? str(state.language) : null,
    autonomy: autonomyOf(autonomy),
    preset: level === "cautious" ? "premium" : "standard",
    startMode: operate ? "operate" : Object.keys(brownfield).length ? "existing" : "idea",
    hasUi,
    artifacts,
    stages,
    releases: kept,
    issues,
  };
}

// ---- writing ---------------------------------------------------------------------

/** What the import brought, for the audit and the page. */
export interface ImportCounts {
  documents: number;
  releases: number;
  milestones: number;
  tasks: number;
  issues: number;
}

/**
 * Writes the import into a project whose lifecycle has not started (the caller
 * locked it). Leaves the project paused, so a person looks at what came in
 * before anything is built, unless there is nothing left to build.
 */
export async function applyDevkit(c: Client, projectId: string, userId: string, imp: DevkitImport): Promise<ImportCounts> {
  const pending = STAGES.find((s) => imp.stages[s.key] === "pending");
  const unreleased = imp.releases.some((r) => !r.released);
  const phase = pending ? pending.phase : unreleased ? "construction" : "stable";
  const paused = Boolean(pending || unreleased);
  const idea = imp.startMode === "idea" ? "Projeto importado do dev-kit." : "Projeto importado do dev-kit: continuar de onde ele parou.";
  await c.query(
    `UPDATE projects SET idea = $2, autonomy = $3, presence = $4, quality_preset = $5, language = coalesce($6, language), start_mode = $7,
            phase = $8, engine = $9, engine_note = $10, lifecycle_started_at = now(),
            settings = CASE WHEN $11::jsonb IS NULL THEN settings ELSE jsonb_set(settings, '{paused}', $11::jsonb) END - 'strategy'
      WHERE id = $1`,
    [
      projectId, idea, imp.autonomy, imp.autonomy >= 3 ? "unattended" : "supervised", imp.preset, imp.language, imp.startMode,
      phase, paused ? "running" : "done", paused ? null : "Importado do dev-kit. Pronto para issues e hotfixes.",
      paused ? JSON.stringify({ by: userId, at: new Date().toISOString(), now: false }) : null,
    ],
  );
  let seq = 0;
  for (const s of STAGES) {
    await c.query("INSERT INTO project_stages(project_id, stage, seq, status) VALUES ($1,$2,$3,$4)", [projectId, s.key, seq++, imp.stages[s.key] ?? "pending"]);
  }
  for (const a of imp.artifacts) {
    await c.query(
      `INSERT INTO artifacts(project_id, kind, version, title, content, summary, data)
       SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4, '', $5 FROM artifacts WHERE project_id = $1 AND kind = $2`,
      [projectId, a.kind, a.title, a.content, JSON.stringify(a.data)],
    );
  }
  const planVersion = 1;
  const taskId = new Map<string, string>();
  let milestones = 0;
  for (const [ri, r] of imp.releases.entries()) {
    const rseq = ri + 1;
    // Work already done in it: the dev-kit had started this release, so it goes on without asking again.
    const begun = r.released || r.milestones.some((m) => m.closed || m.tasks.some((t) => t.status !== "todo"));
    const releaseId = (
      await c.query(
        `INSERT INTO releases(project_id, seq, title, goal, plan_version, status, version, tag, released_at, started_at, start_confirmed_at)
         VALUES ($1,$2,$3,'',$4,$5,$6,$7,$8,$8, CASE WHEN $9 THEN now() END) RETURNING id`,
        [projectId, rseq, r.title, planVersion, r.released ? "released" : "planned", r.version, r.tag, r.released ? (r.releasedAt ?? new Date().toISOString()) : null, begun],
      )
    ).rows[0].id as string;
    for (const [mi, m] of r.milestones.entries()) {
      milestones++;
      const closed = m.closed;
      const milestoneId = (
        await c.query(
          `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check, status, label, closed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [projectId, releaseId, mi + 1, m.title, m.goal, m.exitCheck, closed ? "closed" : "planned", closed ? `M${rseq}.${mi + 1}` : null, closed ? new Date().toISOString() : null],
        )
      ).rows[0].id as string;
      for (const t of m.tasks) {
        const id = (
          await c.query(
            `INSERT INTO tasks(project_id, milestone_id, key, seq, title, description, acceptance, class, depends_on, status, kind,
                               blocked_reason, commit, started_at, done_at, origin)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
            [
              projectId, milestoneId, t.key, t.seq, t.title, t.description, JSON.stringify(t.acceptance), t.class, JSON.stringify(t.dependsOn),
              t.status, t.kind, t.blockedReason, t.commit, t.startedAt, t.doneAt ?? (t.status === "done" ? new Date().toISOString() : null),
              JSON.stringify({ source: "dev-kit", milestone: m.ref }),
            ],
          )
        ).rows[0].id as string;
        taskId.set(t.key, id);
      }
    }
  }
  for (const i of imp.issues) {
    const tid = i.taskKey ? (taskId.get(i.taskKey) ?? null) : null;
    const issueId = (
      await c.query(
        `INSERT INTO issues(project_id, key, seq, title, description, kind, severity, class, status, task_id, reported_by, created_at, closed_at, requirements)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,coalesce($12::timestamptz, now()),$13,'[]') RETURNING id`,
        [
          projectId, i.key, i.seq, i.title, i.description, i.kind, i.severity, i.class, tid ? i.status : i.status === "scheduled" ? "open" : i.status,
          tid, userId, i.createdAt, i.status === "done" || i.status === "rejected" ? (i.closedAt ?? new Date().toISOString()) : null,
        ],
      )
    ).rows[0].id as string;
    if (tid) await c.query("UPDATE tasks SET issue_id = $2 WHERE id = $1", [tid, issueId]);
  }
  const counts: ImportCounts = {
    documents: imp.artifacts.length,
    releases: imp.releases.length,
    milestones,
    tasks: taskId.size,
    issues: imp.issues.length,
  };
  await audit(c, projectId, "lifecycle.imported_devkit", { userId, target: projectId, detail: { ...counts, phase } });
  return counts;
}
