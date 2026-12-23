import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { GateInput, type Finding, type SourceDoc, type StepEnvelope } from "@auto-pilot/protocol";
import { fixGroups, PER_TASK } from "../src/lifecycle/fix-groups.js";
import { AUDIT_PARALLEL, runAudits } from "../src/runner/auditors.js";
import { MANIFEST } from "../src/runner/construction-executors.js";
import { cited, documentsBlock, INLINE_DOCS, outline } from "../src/runner/doc-index.js";
import type { StepContext } from "../src/runner/executor.js";
import { modelChoice, STRATEGIES } from "../src/tuning.js";

const doc = (kind: string, content: string) => ({ kind, version: 2, content }) as SourceDoc;
const prd = doc("prd", ["# PRD", "", "## Stories", "", "### US-01 Sign in", "A person signs in.", "", "### US-02 Export", "A person exports.", "", "```", "# not a heading", "```", "x".repeat(INLINE_DOCS)].join("\n"));

function ctx(written: Map<string, string> = new Map(), events: string[] = []): StepContext {
  return {
    step: { stepId: "s", attempt: 1, projectId: "p", type: "qa_gate", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } } as unknown as StepEnvelope,
    machine: { call: async (op: string, a: { path: string; content?: string }) => (op === "write_file" && written.set(a.path, a.content!), {}) } as never,
    path: posix,
    cwd: "/w",
    signal: new AbortController().signal,
    emit: (kind, text) => events.push(`${kind} ${text}`),
    askQuestions: async () => ({ answers: {} }),
    askPermission: async () => false,
  };
}

describe("documents on demand", () => {
  it("keeps small documents in the prompt", async () => {
    const written = new Map<string, string>();
    const out = await documentsBlock(ctx(written), "/w/t", "Project documents", [doc("prd", "# PRD\nshort")]);
    expect(out).toContain("short");
    expect(written.size).toBe(0);
  });

  it("writes big ones to files and sends their index, the same text for every folder", async () => {
    const written = new Map<string, string>();
    const a = await documentsBlock(ctx(written), "/w/one", "Project documents", [prd]);
    expect(written.get("/w/one/.autopilot/docs/prd.md")).toBe(prd.content);
    expect(a).toContain(".autopilot/docs/prd.md (prd, version 2)");
    expect(a).toContain("5: ### US-01 Sign in");
    expect(a).not.toContain("A person signs in");
    expect(a).not.toContain("not a heading");
    expect(await documentsBlock(ctx(), "/w/two", "Project documents", [prd])).toBe(a);
  });

  it("brings the items the work names, and only those", () => {
    const out = cited([prd], "Build the export of US-02.");
    expect(out).toContain("A person exports.");
    expect(out).not.toContain("A person signs in.");
    expect(cited([prd], "no id here")).toBe("");
  });

  it("lists shallower headings only when there are too many", () => {
    const long = `# A\n${Array.from({ length: 10 }, (_, i) => `## B${i}\n### C${i}`).join("\n")}`;
    expect(outline(long, 15)).not.toContain("###");
    expect(outline(long, 15)).toContain("## B9");
  });
});

describe("fix tasks of a gate", () => {
  const f = (id: string, dimension: string, severity: Finding["severity"], file?: string): Finding => ({ id, dimension, severity, artifact: "code" as const, section: "", title: id, detail: "d", suggestion: "s", ...(file ? { file } : {}) });

  it("puts the words in one task, the mediums in one and the serious ones by auditor and file", () => {
    const groups = fixGroups([
      f("SPC-1", "spec", "high", "a.ts:3"),
      f("SEC-1", "security", "critical", "b.ts"),
      f("SPC-2", "spec", "high", "c.ts"),
      f("COD-1", "code_quality", "high", "a.ts:40"),
      f("DOC-1", "docs", "high"),
      f("CPY-1", "copy", "medium"),
      f("COD-2", "code_quality", "medium"),
      f("COD-3", "code_quality", "low"),
    ]);
    expect(groups.map((g) => g.findings.map((x) => x.id))).toEqual([["SPC-1", "COD-1", "SPC-2"], ["SEC-1"], ["COD-2"], ["DOC-1", "CPY-1"]]);
    expect(groups[1]!.title).toBe("Corrigir SEC-1: SEC-1");
    expect(fixGroups(Array.from({ length: PER_TASK + 2 }, (_, i) => f(`SPC-${i}`, "spec", "high"))).map((g) => g.findings.length)).toEqual([PER_TASK, 2]);
  });

  it("keeps the usual model for a fix of words only", () => {
    const step = (dims: string[], attempt = 1) => ({ type: "implement_task" as const, attempt, input: { task: { kind: "fix", findings: dims.map((dimension) => ({ dimension })) }, raised: { model: "strong" } } });
    expect(modelChoice(step(["docs", "copy"]), STRATEGIES.standard)).toMatchObject({ level: "medium", correction: false });
    expect(modelChoice(step(["docs", "spec"]), STRATEGIES.standard)).toMatchObject({ level: "strong" });
    expect(modelChoice(step(["docs"], 2), STRATEGIES.standard)).toMatchObject({ level: "strong", correction: true });
  });
});

describe("gate auditors started only when there is something to look at", () => {
  const input = (dimensions: string[], commands: object = {}) =>
    GateInput.parse({ language: "en", releaseBranch: "r", milestone: { label: "M1", title: "t" }, round: 1, dimensions, tasks: [], sources: [], commands });
  const floor = { findings: [], hard_floor: { build_ok: true, tests_ok: true, secrets_found: false }, exit_check: { passed: true, evidence: "" } };
  const team = () => {
    const ran: string[] = [];
    const running = { now: 0, most: 0 };
    const answered = new Map<string, boolean>();
    const early: string[] = [];
    const claude = (async (_c: StepContext, prompt: string, _s: unknown, o: { model?: string; onReply?: () => void }) => {
      const p = /Ids are ([A-Z0-9]+)-1/.exec(prompt)![1]!;
      ran.push(p);
      if (p === "TST") return { output: floor };
      const model = o.model ?? "";
      if (answered.has(model) && !answered.get(model)) early.push(p);
      if (!answered.has(model)) answered.set(model, false);
      running.most = Math.max(running.most, ++running.now);
      await new Promise((r) => setTimeout(r, 5));
      answered.set(model, true);
      o.onReply?.();
      running.now--;
      return { output: { findings: [] } };
    }) as never;
    return { ran, running, early, claude };
  };

  it("starts each model's followers after its first one was answered", async () => {
    const t = team();
    await runAudits({ ...ctx(), claudeModel: () => "medium" }, t.claude, input(["spec", "security", "code_quality", "operations", "docs", "data"]), "/w", "abc");
    expect(t.ran).toHaveLength(7);
    expect(t.early).toEqual([]);
    expect(t.running.most).toBeLessThanOrEqual(AUDIT_PARALLEL);
  });

  it("leaves out dependencies when no manifest changed, and the interface when nothing starts the app", async () => {
    const t = team();
    const out = (await runAudits(ctx(), t.claude, input(["dependencies", "usability", "visual"]), "/w", "abc", { log: "", files: "", diff: "", depsUntouched: true })).output as { skipped: string[] };
    expect(t.ran).toEqual(["TST"]);
    expect(out.skipped.sort()).toEqual(["dependencies", "usability", "visual"]);
    const u = team();
    await runAudits(ctx(), u.claude, input(["dependencies", "usability"], { run: "make dev" }), "/w", "abc", { log: "", files: "", diff: "" });
    expect(u.ran.sort()).toEqual(["DEP", "TST", "UX"]);
  });

  it("knows the files that declare dependencies", () => {
    for (const f of ["package.json", "apps/x/pnpm-lock.yaml", "go.sum", "requirements-dev.txt", "Cargo.lock", "src/App.csproj", "Dockerfile"]) expect(MANIFEST.test(f), f).toBe(true);
    for (const f of ["src/package.ts", "docs/lock.md", "README.md"]) expect(MANIFEST.test(f), f).toBe(false);
  });
});
