import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agentSummary, outputSchema, subTag, toolSummary } from "../src/runner/claude.js";

describe("Claude run helpers", () => {
  it("leaves out the $schema draft that Claude Code rejects", () => {
    const schema = outputSchema(z.object({ title: z.string(), tags: z.array(z.string()).optional() }));
    expect(schema.$schema).toBeUndefined();
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["title"]);
  });

  it("summarises a tool call in one short line", () => {
    expect(toolSummary("mcp__autopilot__bash", { command: "npm   test\n--run" })).toBe("mcp__autopilot__bash: npm test --run");
    expect(toolSummary("Read", { file_path: "x".repeat(300) })).toHaveLength("Read: ".length + 201);
    expect(toolSummary("TodoWrite", { todos: [] })).toBe("TodoWrite");
    expect(toolSummary("bash_output", { job_id: "j-42" })).toBe("bash_output: j-42");
  });

  it("tags subagents and what they do, so the page can group them", () => {
    expect(agentSummary("toolu_01ABCDEFGH12345678", { description: "Revisar  os testes", subagent_type: "Explore" })).toBe("agent#12345678: Revisar os testes (Explore)");
    expect(agentSummary("toolu_x", { prompt: "faça" , subagent_type: "general-purpose" })).toBe("agent#toolux: faça");
    expect(subTag("toolu_01ABCDEFGH12345678")).toBe("#12345678 ");
    expect(subTag(null)).toBe("");
  });
});
