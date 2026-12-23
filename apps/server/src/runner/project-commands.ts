/**
 * What a test run's output says, read by the words every tool uses (passed,
 * failed, skipped) and not by the tool, and other small things about files.
 */
const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
export const shellQuote = quote;

/** The word a test would use to import a file: its name, or its folder's when many files of the project (`all`) have that name. */
export function moduleWord(f: string, all: readonly string[] = []) {
  const stem = (x: string) => x.split("/").pop()!.replace(/(?<=.)\.[^./]+$/, "");
  const mine = stem(f);
  const folders = f.split("/").slice(0, -1);
  return folders.length && all.filter((x) => stem(x) === mine).length >= 3 ? folders.at(-1)! : mine;
}

export interface TestReport {
  passed: number;
  failed: number;
  skipped: number;
  /** Each failing test with its message, when the runner prints one. */
  failures: { name: string; message?: string }[];
}

// eslint-disable-next-line no-control-regex
export const plainText = (output: string) => output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");

/** What a line about a skipped test looks like, whatever the runner; also a grep pattern, to look in a long log. */
export const SKIP_WORDS = "skip|ignored|disabled|pending|↓|○";
const SKIPPED = /\bskip(ped)?\b|\b(ignored|disabled|pending)\b|^\s*[↓○]\s/i;
/** Totals ("3 skipped, 10 passed"), and tests that ran and only have the word in their name. */
const NOT_ONE = /\d+ (passed|failed|passing|failing)\b|^\s*(Tests?|Test Files|Test Suites|Suites)\b.*\d|^\s*#?\s*(skip(ped)?|ignored|disabled|pending)\W*\d+\s*$|^[=\s]*\d+ (skipped|pending|ignored|disabled)\b[^:]*$|^\s*[✓✔√×✗✘]|^\s*PASS|\bPASSED\b/i;

/** The lines of a test run's output that name a skipped test, with the reason when the runner prints it. */
export function skippedTests(output: string): string[] {
  const lines = plainText(output).split("\n");
  const seen = new Set<string>();
  for (const [i, line] of lines.entries()) {
    if (!SKIPPED.test(line) || NOT_ONE.test(line)) continue;
    // The reason may come in the next line, further in, after its place in the code.
    const why = /^\s*--- SKIP/.test(line) && /^\s+\S+:\d+: /.test(lines[i + 1] ?? "") ? ` ${lines[i + 1]!.trim()}` : "";
    seen.add(`${line.trim()}${why}`.slice(0, 300));
  }
  return [...seen];
}

const PASSED = /^(passed|passing|xpassed|succeeded|successes)$/;
const FAILED = /^(failed|failing|failures?|errors?)$/;
const SKIPPED_WORD = /^(skipped|pending|todo|ignored|disabled|xfailed)$/;
const WORDS = "passed|passing|xpassed|succeeded|successes|failed|failing|failures?|errors?|skipped|pending|todo|ignored|disabled|xfailed";
/** "3 failed" and "Failures: 3". */
const COUNT = new RegExp(`(\\d+) (?:(?:tests?|examples?|specs?) )?(${WORDS})\\b|\\b(${WORDS}): ?(\\d+)`, "gi");
const ALONE = new RegExp(`^\\s*\\d+ (?:${WORDS})(?:\\s*\\(.*\\))?\\s*$`, "i");
/** A total: made of counts, with little around them ("Tests  1 failed | 3 passed (4)", "=== 2 passed in 1s ==="). */
const TOTAL = new RegExp(`^[\\s=#*-]*(?:[\\w ]{0,30}[:.]?\\s*)?(?:[A-Z]+\\.\\s*)?(?:(?:\\d+ (?:tests?|examples?|specs?)(?: (?:run|completed))?|(?:tests? run|total): ?\\d+)[,;|\\s]+)?(?:\\d+ (?:(?:tests?|examples?|specs?) )?(?:${WORDS})\\b|(?:${WORDS}): ?\\d+)(?=\\s*(?:$|[,;|(.=]|in\\b|and\\b))`, "i");
const FAILURE = /^\s*(?:-{3}\s*)?(?:(?:FAIL(?:ED|URE)?|ERROR)(?::\s*|\s+)|not ok \d*\s*-?\s*|[✗✘×●]\s+)(\S.*)$/;

/** Reads what a test run printed; null when it does not say how many passed or failed. */
export function readTests(output: string): TestReport | null {
  const r: TestReport = { passed: 0, failed: 0, skipped: 0, failures: [] };
  const lines = plainText(output).split("\n");
  const label = (l: string) => l.slice(0, l.search(/\d/)).split(":")[0]!.trim().toLowerCase();
  const totals = lines.filter((l) => l.length < 400 && TOTAL.test(l));
  const last = totals.at(-1);
  // Lines of a single count add up to one total; else the last total, and the others of its kind (one per package).
  const chosen = last === undefined ? [] : ALONE.test(last) ? totals.filter((l) => ALONE.test(l)) : totals.filter((l) => !ALONE.test(l) && label(l) === label(last));
  for (const line of chosen) {
    for (const [, a, word, word2, b] of line.matchAll(COUNT)) {
      const n = Number(a ?? b);
      const w = (word ?? word2)!.toLowerCase();
      if (PASSED.test(w)) r.passed += n;
      else if (FAILED.test(w)) r.failed += n;
      else if (SKIPPED_WORD.test(w)) r.skipped += n;
    }
  }
  for (const line of lines) {
    const said = FAILURE.exec(line)?.[1];
    // A total is no test, and neither is what only gives a time or a place in the tool.
    if (!said || TOTAL.test(line) || /^(\[|\d+\s*$)|\t[\d.]+s$/.test(said)) continue;
    const [, name, message] = /^(.+?)(?: - (.*)| \([\d.]+ ?m?s\))?$/.exec(said.trim())!;
    if (name && !r.failures.some((f) => f.name === name)) r.failures.push({ name, ...(message?.trim() ? { message: message.trim() } : {}) });
  }
  if (chosen.length) return r;
  // Without a total, only the marks that can be nothing but a failed test count: a tool's own error is not one.
  r.failed = lines.filter((l) => /^\s*(--- FAIL|not ok \d|[✗✘×] )/.test(l)).length;
  r.passed = lines.filter((l) => /^\s*(--- PASS|ok \d+\b|[✓✔] )/.test(l)).length;
  return r.failed || r.passed ? r : null;
}
