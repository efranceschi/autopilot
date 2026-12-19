/** A run's file changes as log lines, and git's per-file status joined with its line counts. */
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { changeEvent, lineCounts } from "../src/runner/change-event.js";
import { mergeStatus } from "../src/runner/git.js";

describe("change lines", () => {
  it("counts the lines an edit added and removed", () => {
    expect(lineCounts("a\nb\nc", "a\nB\nc")).toEqual({ add: 1, del: 1 });
    expect(lineCounts("a\nc", "a\nb\nc")).toEqual({ add: 1, del: 0 });
    expect(lineCounts("a\nb\nc", "a")).toEqual({ add: 0, del: 2 });
    expect(lineCounts("", "x\ny")).toEqual({ add: 2, del: 0 });
    expect(lineCounts("x\ny\nz", "z\nx")).toEqual({ add: 1, del: 2 });
  });

  it("turns an edit, a new file and a rewrite into lines for the story", () => {
    const root = "/w/T-001";
    const edit = changeEvent("edit", { file_path: "/w/T-001/src/a.py", old_string: "x = 1\n", new_string: "x = 2\ny = 3\n" }, "Editado /w/T-001/src/a.py (1 substituição(ões)).", root, posix);
    expect(edit).toEqual({ p: "src/a.py", k: "edit", o: "x = 1\n", n: "x = 2\ny = 3\n", a: 2, d: 1 });
    const many = changeEvent("edit", { file_path: "/w/T-001/a", old_string: "a", new_string: "b", replace_all: true }, "Editado /w/T-001/a (3 substituição(ões)).", root, posix);
    expect(many).toMatchObject({ x: 3, a: 3, d: 3 });
    expect(changeEvent("write", { file_path: "/w/T-001/n.ts", content: "1\n2\n" }, "Criado /w/T-001/n.ts (4 bytes).", root, posix)).toEqual({ p: "n.ts", k: "new", n: "1\n2\n", a: 2, d: 0 });
    expect(changeEvent("write", { file_path: "/w/T-001/n.ts", content: "1\n" }, "Gravado /w/T-001/n.ts (2 bytes).", root, posix)).toEqual({ p: "n.ts", k: "write", a: 0, d: 0 });
    // Outside the run's folder: the whole path.
    expect(changeEvent("edit", { file_path: "/etc/x", old_string: "a", new_string: "b" }, "", root, posix)?.p).toBe("/etc/x");
    // Long sides are cut, and say so.
    const big = changeEvent("edit", { file_path: "/w/T-001/a", old_string: "a".repeat(7000), new_string: "b" }, "", root, posix)!;
    expect(big.o!.length).toBe(6000);
    expect(big.cut).toBe(true);
    expect(changeEvent("read", { file_path: "/w/T-001/a" }, "", root, posix)).toBeNull();
  });

  it("joins git's status and line counts by file", () => {
    const status = ["M", "src/a.ts", "A", "b.ts", "D", "c.ts", "R087", "old.ts", "new.ts", ""].join("\0");
    const counts = ["3\t1\tsrc/a.ts", "5\t0\tb.ts", "0\t7\tc.ts", "2\t2\t", "old.ts", "new.ts", "-\t-\timg.png", ""].join("\0");
    expect(mergeStatus(status, counts)).toEqual([
      { path: "src/a.ts", status: "M", add: 3, del: 1 },
      { path: "b.ts", status: "A", add: 5, del: 0 },
      { path: "c.ts", status: "D", add: 0, del: 7 },
      { path: "new.ts", from: "old.ts", status: "R", add: 2, del: 2 },
    ]);
  });
});
