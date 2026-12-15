import { describe, expect, it } from "vitest";
import { z } from "zod";
import { outputSchema, toolSummary } from "../src/runner/claude.js";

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
  });
});
