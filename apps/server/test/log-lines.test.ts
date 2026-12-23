import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EVENT_TAIL } from "../src/steps-repo.js";

// Which lines of a running step the page is missing (public/js/log-lines.js), loaded as the page loads it.
const src = readFileSync(new URL("../public/js/log-lines.js", import.meta.url), "utf8");
const { missingLines, LOG_TAIL } = new Function(`${src}; return { missingLines, LOG_TAIL };`)() as { missingLines: (s: object) => string | null; LOG_TAIL: number };
const step = (seqs: number[], over = {}) => ({ events: seqs.map((seq) => ({ seq })), eventCount: seqs.length, ...over });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("a running step's lines on the page", () => {
  it("sees a line lost while the step was loading, even when the counts agree", () => {
    expect(missingLines(step(range(0, 9)))).toBeNull();
    expect(missingLines(step([0, 1, 4, 5]))).toBe("0:2");
    // The start of the log, with more live lines than a list brings.
    expect(missingLines(step(range(12, 60)))).toBe("12:0");
    expect(missingLines(step([], { eventCount: 3 }))).toBe("all");
    expect(missingLines(step([]))).toBeNull();
  });

  it("takes a long log's late start and an old one's gaps as they are", () => {
    expect(LOG_TAIL).toBe(EVENT_TAIL);
    expect(missingLines(step(range(50, 49 + EVENT_TAIL)))).toBeNull();
    expect(missingLines(step([3, 90, 91], { eventsDropped: 80 }))).toBeNull();
  });
});
