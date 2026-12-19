import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The browser's merge of one conflicting stretch (public/js/merge.js), loaded as the page loads it.
const src = readFileSync(new URL("../public/js/merge.js", import.meta.url), "utf8");
const { mergeBoth, mergeSuggest } = new Function(`${src}; return { mergeBoth, mergeSuggest };`)() as {
  mergeBoth: (seg: Seg, first?: "ours" | "theirs") => { lines: string[]; clash: boolean };
  mergeSuggest: (seg: Seg) => string | null;
};
type Seg = { ours: string[]; base: string[] | null; theirs: string[] };

describe("joining both sides of a conflict", () => {
  it("keeps both entries added under the same heading, the heading once", () => {
    const seg = { base: ["### Fixed"], ours: ["### Fixed", "- T-745: a", "- T-774: b"], theirs: ["### Fixed", "- T-720: c"] };
    expect(mergeBoth(seg)).toEqual({ lines: ["### Fixed", "- T-745: a", "- T-774: b", "- T-720: c"], clash: false });
    expect(mergeBoth(seg, "theirs").lines).toEqual(["### Fixed", "- T-720: c", "- T-745: a", "- T-774: b"]);
    expect(mergeSuggest(seg)).toBe("both");
  });

  it("puts lines both added at the same place one after the other", () => {
    const seg = { base: [], ours: ["a"], theirs: ["b"] };
    expect(mergeBoth(seg)).toEqual({ lines: ["a", "b"], clash: false });
    expect(mergeSuggest(seg)).toBe("both");
  });

  it("applies changes to different lines of the stretch, each once", () => {
    const seg = { base: ["x = 1", "y = 2"], ours: ["x = 10", "y = 2"], theirs: ["x = 1", "y = 20"] };
    expect(mergeBoth(seg)).toEqual({ lines: ["x = 10", "y = 20"], clash: false });
  });

  it("keeps a line one side deleted and the other did not touch out", () => {
    const seg = { base: ["a", "b", "c"], ours: ["a", "c"], theirs: ["a", "b", "c", "d"] };
    expect(mergeBoth(seg)).toEqual({ lines: ["a", "c", "d"], clash: false });
  });

  it("flags lines both sides changed differently, and keeps both for a person to look", () => {
    const seg = { base: ["DOIS"], ours: ["DOIS local"], theirs: ["DOIS remoto"] };
    expect(mergeBoth(seg)).toEqual({ lines: ["DOIS local", "DOIS remoto"], clash: true });
    expect(mergeSuggest(seg)).toBe(null);
  });

  it("takes the one side that changed, and the same change once", () => {
    expect(mergeSuggest({ base: ["a"], ours: ["a"], theirs: ["b"] })).toBe("theirs");
    expect(mergeSuggest({ base: ["a"], ours: ["b"], theirs: ["b"] })).toBe("ours");
    expect(mergeBoth({ base: ["a"], ours: ["b"], theirs: ["b"] })).toEqual({ lines: ["b"], clash: false });
  });

  it("without the base, puts the sides one after the other", () => {
    expect(mergeBoth({ base: null, ours: ["a"], theirs: ["b"] })).toEqual({ lines: ["a", "b"], clash: true });
  });
});
