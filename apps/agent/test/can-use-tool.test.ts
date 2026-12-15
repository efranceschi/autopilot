import { describe, expect, it } from "vitest";
import { makeCanUseTool, toQuestions } from "../src/claude-executor.js";
import type { StepContext } from "../src/executor.js";

function ctx(over: Partial<StepContext> = {}): StepContext {
  return {
    step: { stepId: "s", attempt: 1, projectId: "p", type: "write_prd", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } },
    cwd: "/work/p",
    signal: new AbortController().signal,
    emit: () => {},
    askQuestions: async () => ({ answers: {} }),
    askPermission: async () => false,
    ...over,
  };
}
const opts = { signal: new AbortController().signal } as never;

describe("canUseTool bridge", () => {
  it("routes AskUserQuestion to the web and returns the answers in the tool input", async () => {
    const seen: unknown[] = [];
    const can = makeCanUseTool(
      ctx({ askQuestions: async (qs) => (seen.push(qs), { answers: { "Público?": "Equipes" } }) }),
    );
    const input = { questions: [{ question: "Público?", header: "Público", multiSelect: false, options: [{ label: "Equipes", description: "" }, { label: "Pessoas", description: "" }] }] };
    const r = await can("AskUserQuestion", input, opts);
    expect(r).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Público?": "Equipes" } } });
    expect(seen).toHaveLength(1);
  });

  it("allows reads inside the workspace without asking", async () => {
    const can = makeCanUseTool(ctx({ askPermission: async () => { throw new Error("should not ask"); } }));
    expect(await can("Read", { file_path: "/work/p/README.md" }, opts)).toEqual({ behavior: "allow" });
    expect(await can("Grep", { pattern: "x" }, opts)).toEqual({ behavior: "allow" });
  });

  it("asks before reading outside the workspace, and denies when refused", async () => {
    const asked: string[] = [];
    const can = makeCanUseTool(ctx({ askPermission: async (tool) => (asked.push(tool), false) }));
    const r = await can("Read", { file_path: "/work/p/../other/secret.txt" }, opts);
    expect(r?.behavior).toBe("deny");
    expect(asked).toEqual(["Read"]);
  });

  it("asks before any other tool", async () => {
    const can = makeCanUseTool(ctx({ askPermission: async () => true }));
    expect(await can("Bash", { command: "ls" }, opts)).toEqual({ behavior: "allow" });
  });

  it("normalises malformed questions", () => {
    expect(toQuestions({ questions: [{ question: 1, options: "x" }] })).toEqual([
      { question: "1", header: "", multiSelect: false, options: [] },
    ]);
    expect(toQuestions({})).toEqual([]);
  });
});
