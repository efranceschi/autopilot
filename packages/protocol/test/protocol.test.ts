import { describe, expect, it } from "vitest";
import { AgentMessage, ServerMessage, StepEnvelope, parseFrame } from "../src/index.js";

describe("protocol", () => {
  it("fills step defaults", () => {
    const s = StepEnvelope.parse({ stepId: "s1", attempt: 1, projectId: "p1", type: "echo" });
    expect(s.limits.maxTurns).toBe(30);
    expect(s.input).toEqual({});
  });

  it("refuses unknown step types", () => {
    const r = StepEnvelope.safeParse({ stepId: "s1", attempt: 1, projectId: "p1", type: "bash" });
    expect(r.success).toBe(false);
  });

  it("parses agent frames and rejects garbage without throwing", () => {
    expect(parseFrame(AgentMessage, '{"type":"heartbeat","runningSteps":[]}')).toEqual({
      type: "heartbeat",
      runningSteps: [],
    });
    expect(parseFrame(AgentMessage, "not json")).toBeNull();
    expect(parseFrame(AgentMessage, '{"type":"step.dispatch"}')).toBeNull();
  });

  it("requires 2 to 4 options on a question", () => {
    const ask = {
      type: "step.ask",
      stepId: "s1",
      attempt: 1,
      askId: "a1",
      kind: "question",
      questions: [{ question: "Q?", options: [{ label: "only one" }] }],
    };
    expect(parseFrame(AgentMessage, ask)).toBeNull();
  });

  it("parses server answers", () => {
    const m = parseFrame(ServerMessage, { type: "step.answer", stepId: "s1", askId: "a1", answers: { "Q?": "A" } });
    expect(m?.type).toBe("step.answer");
  });
});
