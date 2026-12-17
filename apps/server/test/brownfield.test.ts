import { posix } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runs: { prompt: string; tools: string[] }[] = [];
vi.mock("../src/runner/claude.js", () => ({
  runClaude: async (_ctx: unknown, prompt: string, _schema: unknown, o: { tools: string[] }) => {
    runs.push({ prompt, tools: o.tools });
    const existing = prompt.includes("ALREADY HAS CODE");
    const diagrams = [{ kind: "architecture", title: "Loja", subtitle: "", edges: [], layers: [{ id: "app", label: "App", nodes: [{ id: "api", label: "API", kind: "service", tech: "Node 22", fields: [] }] }] }];
    if (prompt.startsWith("You draw the diagrams")) {
      const data = { kind: "data", title: "Loja — dados", subtitle: "", edges: [], layers: [{ id: "d", label: "Vendas", nodes: [{ id: "order", label: "Pedido", kind: "entity", tech: "", fields: ["PK id uuid"] }] }] };
      return { output: { diagrams: [...diagrams, data], basis: "planned" } };
    }
    return { output: { title: "Loja", brief_markdown: "# Brief", has_ui: true, codebase_markdown: existing ? "# Código\nNode 22" : "", content_markdown: "# Doc", ...(existing || prompt.includes("## Diagrams") ? { diagrams } : {}) } };
  },
}));

const { hasExistingCode, lifecycleExecutors } = await import("../src/runner/lifecycle-executors.js");

function fakeCtx(files: string[]) {
  const written: Record<string, string> = {};
  const logs: string[] = [];
  const ctx: any = {
    step: { id: "s1", projectId: "p", type: "interview", input: { idea: "Adicionar exportação CSV", language: "pt-BR", autoAnswer: false } },
    cwd: "/ws/loja",
    path: posix,
    signal: new AbortController().signal,
    emit: (_k: string, t: string) => logs.push(t),
    machine: {
      id: "m",
      call: async (op: string, args: any) => {
        if (op === "glob") return { files: files.map((f) => posix.join(args.path, f)), truncated: false };
        if (op === "write_file") {
          written[args.path] = args.content;
          return { sha256: "", size: 0 };
        }
        throw new Error(`unexpected ${op}`);
      },
    },
  };
  return { ctx, written, logs };
}

describe("brownfield interview", () => {
  beforeEach(() => {
    runs.length = 0;
  });

  it("tells an existing project from a new one, ignoring what Auto Pilot writes itself", async () => {
    expect(await hasExistingCode(fakeCtx([]).ctx)).toBe(false);
    expect(await hasExistingCode(fakeCtx([".gitignore", "docs/brief.md", "docs/prd.md"]).ctx)).toBe(false);
    expect(await hasExistingCode(fakeCtx(["docs/brief.md", "package.json"]).ctx)).toBe(true);
    expect(await hasExistingCode(fakeCtx(["docs/manual.md"]).ctx)).toBe(true);
    expect(await hasExistingCode(fakeCtx(["docs/diagrams/architecture.drawio", "docs/diagrams/data-model.drawio"]).ctx)).toBe(false);
    expect(await hasExistingCode(fakeCtx([".cache/pip/http-v2/a.body", ".env", "src/__pycache__/x.pyc", "lib/.DS_Store"]).ctx)).toBe(false);
    const broken = fakeCtx([]).ctx;
    broken.machine.call = async () => {
      throw new Error("offline");
    };
    expect(await hasExistingCode(broken)).toBe(false);
  });

  it("studies the code before asking, and exports the survey to docs/codebase.md", async () => {
    const { ctx, written, logs } = fakeCtx(["package.json", "src/index.ts"]);
    await lifecycleExecutors.interview(ctx);
    expect(runs[0]!.prompt).toMatch(/ALREADY HAS CODE/);
    expect(runs[0]!.prompt).toMatch(/NEVER ask what the code already answers/);
    expect(runs[0]!.prompt).toMatch(/at most 2 rounds/);
    expect(logs.join("\n")).toMatch(/projeto existente/);
    expect(written["/ws/loja/docs/brief.md"]).toBe("# Brief\n");
    expect(written["/ws/loja/docs/codebase.md"]).toBe("# Código\nNode 22\n");
    // The study of the code also brings the diagrams of the system as it is, drawn as draw.io files.
    expect(runs[0]!.prompt).toMatch(/## Diagrams\nAlso return `diagrams`/);
    expect(runs[0]!.prompt).toMatch(/AS IT IS in the code/);
    expect(written["/ws/loja/docs/diagrams/architecture.drawio"]).toMatch(/^<mxfile host="Auto Pilot"[\s\S]*id="api"/);
  });

  it("interviews from the idea when the folder is empty", async () => {
    const { ctx, written } = fakeCtx([]);
    await lifecycleExecutors.interview(ctx);
    expect(runs[0]!.prompt).not.toMatch(/ALREADY HAS CODE/);
    expect(runs[0]!.prompt).toMatch(/at most 4 rounds/);
    expect(runs[0]!.prompt).not.toMatch(/## Diagrams/);
    expect(Object.keys(written)).toEqual(["/ws/loja/docs/brief.md"]);
  });

  it("the architecture comes with the diagrams of the system; other documents do not", async () => {
    const { ctx, written } = fakeCtx([]);
    ctx.step.type = "write_artifact";
    ctx.step.input = { kind: "architecture", language: "pt-BR", sources: [] };
    await lifecycleExecutors.write_artifact(ctx);
    expect(runs[0]!.prompt).toMatch(/## Diagrams/);
    expect(runs[0]!.prompt).toMatch(/as the documents describe it/);
    expect(Object.keys(written).sort()).toEqual(["/ws/loja/docs/architecture.md", "/ws/loja/docs/diagrams/architecture.drawio"]);
    ctx.step.input = { kind: "prd", language: "pt-BR", sources: [] };
    await lifecycleExecutors.write_artifact(ctx);
    expect(runs[1]!.prompt).not.toMatch(/## Diagrams/);
    // The architecture draws everything but the user's flow; the UX draws only the flow.
    expect(runs[0]!.prompt).toMatch(/`states` \(only when/);
    expect(runs[0]!.prompt).not.toMatch(/`flow` \(only when/);
    ctx.step.input = { kind: "ux", language: "pt-BR", sources: [] };
    await lifecycleExecutors.write_artifact(ctx);
    expect(runs[2]!.prompt).toMatch(/`flow` \(only when people use the product\)/);
    expect(runs[2]!.prompt).not.toMatch(/`architecture` \(always\)/);
    // The kinds drawn only on demand never come with a document.
    for (const r of runs) expect(r.prompt).not.toMatch(/`sequence`:|`components`:|`dataflow`:/);
  });

  it("draws only the diagrams a person asked for, from the code when there is code", async () => {
    const { ctx, written } = fakeCtx(["src/server.ts"]);
    ctx.step.type = "draw_diagrams";
    ctx.step.input = { kinds: ["data", "sequence"], language: "pt-BR", sources: [] };
    const r: any = await lifecycleExecutors.draw_diagrams(ctx);
    const p = runs[0]!.prompt;
    expect(p).toMatch(/The workspace has code: study it/);
    expect(p).toMatch(/AS IT IS in the code/);
    expect(p).toMatch(/`data` \(only when there are entities\)/);
    expect(p).not.toMatch(/`architecture` \(always\)/);
    expect(p).not.toMatch(/`deploy` \(only when/);
    expect(p).toMatch(/`sequence`: the most critical operation/);
    expect(p).toMatch(/Return only these kinds: `data`, `sequence`/);
    expect(runs[0]!.tools).toEqual(["Read", "Glob", "Grep"]);
    // Claude also sent the architecture: only the kind asked for is kept and exported.
    expect(r.output.diagrams.map((d: any) => d.kind)).toEqual(["data"]);
    expect(r.output.basis).toBe("built");
    expect(Object.keys(written)).toEqual(["/ws/loja/docs/diagrams/data-model.drawio"]);
  });
});

