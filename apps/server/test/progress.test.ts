import { describe, expect, it } from "vitest";
import { ProgressTracker, WordCount, type StepProgress } from "../src/runner/progress.js";

const start = (content_block: { type: string; name?: string }) => ({ type: "content_block_start", content_block });
const json = (partial_json: string) => ({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json } });

describe("what the pages show while Claude thinks or writes", () => {
  it("counts words that come cut in pieces, JSON escapes included", () => {
    const plain = new WordCount();
    for (const p of ["Uma es", "pecificação ", "de UI — ok"]) plain.add(p);
    expect(plain.words).toBe(5);
    const inside = new WordCount();
    for (const p of ["# Tela\\", "nLista de\\n\\nitens"]) inside.add(p, true);
    expect(inside.words).toBe(4);
  });

  it("goes from thinking to writing the document, and stops when the message ends", () => {
    const told: (StepProgress | null)[] = [];
    const t = new ProgressTracker((p) => told.push(p));
    t.thinking();
    t.onEvent({ type: "message_start" });
    t.onEvent(start({ type: "thinking" }));
    expect(told.map((p) => p?.phase)).toEqual(["thinking"]);
    t.onEvent(start({ type: "tool_use", name: "StructuredOutput" }));
    t.onEvent(json("uma tela "));
    t.onEvent(json("com lista"));
    expect(told.at(-1)).toMatchObject({ phase: "writing", words: 4 });
    t.onEvent({ type: "message_stop" });
    expect(told.at(-1)).toBeNull();
  });

  it("does not call a tool's arguments writing", () => {
    const told: (StepProgress | null)[] = [];
    const t = new ProgressTracker((p) => told.push(p));
    t.onEvent({ type: "message_start" });
    t.onEvent(start({ type: "tool_use", name: "mcp__maquina__edit" }));
    t.onEvent(json("um texto longo"));
    expect(told.map((p) => p?.phase)).toEqual(["thinking"]);
  });
});
