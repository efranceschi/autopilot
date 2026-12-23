/**
 * The project's own commands behind run_tests and run_check: which one tests,
 * lints or builds, how to narrow a test command to some files, and what a test
 * run's output says.
 */
import type { posix } from "node:path";

/** Reads a file of the project; null when there is none. */
export type ReadProject = (rel: string) => Promise<string | null>;
export type Check = "lint" | "types" | "build" | "install";
export type Runner = "pytest" | "vitest" | "jest" | "go";

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
export const shellQuote = quote;

type Package = { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; packageManager?: string };
async function packageJson(read: ReadProject): Promise<Package | null> {
  const t = await read("package.json");
  if (!t) return null;
  try {
    return JSON.parse(t) as Package;
  } catch {
    return null;
  }
}

async function packageManager(read: ReadProject, pkg: Package) {
  const named = /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager ?? "")?.[1];
  if (named) return named;
  if (await read("pnpm-lock.yaml")) return "pnpm";
  if (await read("yarn.lock")) return "yarn";
  if ((await read("bun.lock")) !== null) return "bun";
  return "npm";
}

/** How the project runs a Python tool: through uv or poetry when it uses them. */
async function pythonPrefix(read: ReadProject) {
  if ((await read("uv.lock")) !== null) return "uv run ";
  if ((await read("poetry.lock")) !== null) return "poetry run ";
  return "";
}

/** The command that runs the whole suite; null when the files do not say. */
export async function findTestCommand(read: ReadProject): Promise<string | null> {
  const py = (await read("pyproject.toml")) ?? "";
  if (/\[tool\.pytest|pytest/.test(py) || (await read("pytest.ini")) !== null || /\[tool:pytest\]/.test((await read("setup.cfg")) ?? "")) return `${await pythonPrefix(read)}pytest`;
  const pkg = await packageJson(read);
  if (pkg?.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return `${await packageManager(read, pkg)} test`;
  if ((await read("go.mod")) !== null) return "go test ./...";
  if ((await read("Cargo.toml")) !== null) return "cargo test";
  return null;
}

/**
 * What to narrow when the project's test command is a script of its own, which
 * takes no list of tests: its unit test runner, with the same exports.
 */
export async function narrowable(suite: string, read: ReadProject): Promise<string> {
  if (await testRunner(suite, read)) return suite;
  if (/\b(docker|podman|ssh|kubectl)\b/.test(suite) || !/(^|\s)(make\s|\S+\.sh(\s|$)|(npm|pnpm|yarn|bun)\s)/.test(suite)) return suite;
  let unit = await findTestCommand(read);
  if (!unit || !(await testRunner(unit, read))) {
    const pkg = await packageJson(read);
    const has = (n: string) => !!(pkg?.devDependencies?.[n] ?? pkg?.dependencies?.[n]);
    unit = has("vitest") ? "npx vitest run" : has("jest") ? "npx jest" : null;
  }
  if (!unit) return suite;
  const exports = suite.split(/\s*&&\s*/).filter((p) => /^export\s+\w+=\S*$/.test(p));
  return [...exports, unit].join(" && ");
}

/** The project's command for a check; null when the files do not say. */
export async function findCheck(check: Check, read: ReadProject, build?: string): Promise<string | null> {
  if (check === "build" && build?.trim()) return build.trim();
  const pkg = await packageJson(read);
  const scripts = pkg?.scripts ?? {};
  const names: Record<Check, string[]> = { lint: ["lint", "check:lint"], types: ["typecheck", "type-check", "check:types", "types", "tsc"], build: ["build"], install: [] };
  if (pkg) {
    const pm = await packageManager(read, pkg);
    if (check === "install") return `${pm} install`;
    const s = names[check].find((n) => scripts[n]);
    if (s) return `${pm} run ${s}`;
    if (check === "types" && (await read("tsconfig.json")) !== null) return "npx tsc --noEmit";
  }
  const make = (await read("Makefile")) ?? "";
  const target = (check === "install" ? ["install", "deps"] : names[check]).find((n) => new RegExp(`^${n}\\s*:(?!=)`, "m").test(make));
  if (target) return `make ${target}`;
  const py = await read("pyproject.toml");
  const uv = (await read("uv.lock")) !== null;
  if (py !== null || (await read("requirements.txt")) !== null) {
    const run = await pythonPrefix(read);
    if (check === "install") return uv ? "uv sync" : run ? "poetry install" : (await read("requirements.txt")) !== null ? "python3 -m pip install -r requirements.txt" : "python3 -m pip install -e .";
    if (check === "lint" && (/ruff/.test(py ?? "") || (await read("ruff.toml")) !== null)) return `${run}ruff check .`;
    if (check === "types" && (/\[tool\.mypy|mypy/.test(py ?? "") || (await read("mypy.ini")) !== null)) return `${run}mypy .`;
    if (check === "types" && /pyright/.test(py ?? "")) return `${run}pyright`;
  }
  if ((await read("go.mod")) !== null) return { lint: "go vet ./...", types: "go vet ./...", build: "go build ./...", install: "go mod download" }[check];
  if ((await read("Cargo.toml")) !== null) return { lint: "cargo clippy", types: "cargo check", build: "cargo build", install: "cargo fetch" }[check];
  return null;
}

/**
 * What makes a fresh copy ready when nobody said it yet: the install the files
 * point to, exactly as locked. Null when they do not say, or when it could
 * reach outside the copy (a make target, the machine's Python).
 */
export async function findSetup(read: ReadProject): Promise<string | null> {
  const found = await findCheck("install", read);
  if (!found || /^(make|python3) /.test(found)) return null;
  if (found === "npm install" && (await read("package-lock.json"))) return "npm ci";
  if (found === "pnpm install" && (await read("pnpm-lock.yaml"))) return "pnpm install --frozen-lockfile";
  return found;
}

const RUNNERS: [Runner, RegExp][] = [
  ["pytest", /(^|\s|\/)(pytest|py\.test)(?=\s|$)/],
  ["vitest", /(^|\s|\/)vitest(?=\s|$)/],
  ["jest", /(^|\s|\/)jest(?=\s|$)/],
  ["go", /(^|\s)go test(?=\s|$)/],
];
const runnerOf = (cmd: string) => RUNNERS.find(([, re]) => re.test(cmd))?.[0] ?? null;
/** A word that names tests to run: what the narrower list takes the place of. */
const TARGET = /^(\.|\.\/\S*|[\w.-]*tests?[\w./-]*|\S+\.(py|[jt]sx?)(::\S+)?)$/;

/** Options whose next word is their value, not a test. */
const TAKES_VALUE = /^(-[pckmnoWt]|--(rootdir|root|dir|config|confcutdir|cov-config|project|ignore|deselect|override-ini|env-file|reporter|setupFiles))$/;

export interface Narrow {
  /** Test files or folders, relative to the project. */
  files?: string[];
  /** Files whose tests must be found by the runner itself (vitest related, jest --findRelatedTests). */
  related?: string[];
  /** Only the tests whose name matches. */
  name?: string;
}

/**
 * The project's test command narrowed to some files or a name; null when it
 * cannot be done with certainty (a script of many commands, an unknown runner).
 */
export async function narrowTests(command: string, want: Narrow, read: ReadProject, path: typeof posix): Promise<string | null> {
  const parts = command.trim().split(/\s*&&\s*/);
  if (/[\n;|`"'<>]|\$\(/.test(command)) return null;
  let dir = "";
  let found: { i: number; dir: string; runner: Runner; script: boolean } | null = null;
  for (const [i, part] of parts.entries()) {
    const cd = /^cd\s+(\S+)$/.exec(part);
    if (cd) {
      dir = path.join(dir, cd[1]!);
      continue;
    }
    let runner = runnerOf(part);
    let script = false;
    const m = /(?:^|\s)(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(test\S*)$/.exec(part);
    if (!runner && m) {
      const pkg = await packageJson((rel) => read(path.join(dir, rel)));
      const body = pkg?.scripts?.[m[1]!] ?? "";
      if (/&&|;|\|/.test(body)) return null;
      runner = runnerOf(body);
      script = true;
    }
    if (!runner) continue;
    if (found) return null;
    found = { i, dir, runner, script };
  }
  if (!found) return null;
  const { runner, script } = found;
  const here = (f: string) => (found!.dir ? path.relative(found!.dir, f) : f);
  const files = (want.files ?? []).map(here);
  const related = (want.related ?? []).map(here);
  if ([...files, ...related].some((f) => f.startsWith("..") || f.startsWith("-"))) return null;
  let part = parts[found.i]!;
  let extra: string[] = [];
  if (runner === "go") {
    if (related.length) return null;
    const dirs = [...new Set(files.map((f) => (f.endsWith(".go") ? path.dirname(f) : f)).map((d) => (d === "." ? "." : `./${d.replace(/^\.\//, "")}`)))];
    if (dirs.length) part = part.split(/\s+/).filter((w, i) => i < 2 || !/^\.(\/|$)/.test(w)).join(" ");
    extra = [...(want.name ? ["-run", want.name] : []), ...(dirs.length ? dirs : [])];
    if (want.name && !dirs.length) {
      // The packages come last: the name goes before them.
      return parts.map((p, i) => (i === found!.i ? p.replace(/go test/, `go test -run ${quote(want.name!)}`) : p)).join(" && ");
    }
  } else {
    if (files.length && !script) {
      const words = part.split(/\s+/);
      const at = words.findIndex((w) => /(^|\/)(pytest|py\.test|vitest|jest)$/.test(w));
      part = words.filter((w, i) => i <= at || TAKES_VALUE.test(words[i - 1]!) || !TARGET.test(w)).join(" ");
    }
    if (related.length) {
      if (runner === "jest") extra.push("--findRelatedTests", ...related, ...files);
      else if (runner === "vitest" && !script && /vitest(\s+run)?(\s|$)/.test(part)) {
        part = part.replace(/vitest(\s+run)?/, `vitest related --run ${[...related, ...files].map(quote).join(" ")}`);
      } else return null;
    } else extra.push(...files);
    if (want.name) extra.push(runner === "pytest" ? "-k" : "-t", want.name);
  }
  const dashes = script && extra.length && /(^|\s)npm\s/.test(part) ? " --" : "";
  parts[found.i] = `${part}${dashes}${extra.length ? ` ${extra.map(quote).join(" ")}` : ""}`;
  return parts.join(" && ");
}

/** The runner a command (or the script it calls) uses. */
export async function testRunner(command: string, read: ReadProject): Promise<Runner | null> {
  const direct = runnerOf(command);
  if (direct) return direct;
  const m = /(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(test\S*)/.exec(command);
  return m ? runnerOf((await packageJson(read))?.scripts?.[m[1]!] ?? "") : null;
}

export const isTestFile = (f: string) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$|_test\.go$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)__tests__\/.+\.[cm]?[jt]sx?$/.test(f);
/** A test that needs the app, a browser or other services, as its folder or name says in any language. */
export const isSlowTest = (f: string) => /(^|[/._-])(e2e|end[-_]?to[-_]?end|integration|integracao|playwright|cypress|selenium)([/._-]|$)/i.test(f);
export const isCode = (f: string) => /\.(py|go|[cm]?[jt]sx?|vue|svelte)$/.test(f);

/** The word a test would use to import a file: its name, or its folder's when the name says nothing. */
export function moduleWord(f: string) {
  const parts = f.replace(/\.[^./]+$/, "").split("/");
  const last = parts.pop()!.replace(/\.(d|module)$/, "");
  return /^(__init__|__main__|index|main|mod)$/.test(last) ? (parts.pop() ?? null) : last;
}

export interface TestReport {
  passed: number;
  failed: number;
  skipped: number;
  /** Each failing test with its message, when the runner prints one. */
  failures: { name: string; message?: string }[];
}

/** Reads what a test run printed; null when it is not a runner known here. */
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
    // go: the reason comes in the next line, further in.
    const why = /^\s*--- SKIP/.test(line) && /^\s+\S+:\d+: /.test(lines[i + 1] ?? "") ? ` ${lines[i + 1]!.trim()}` : "";
    seen.add(`${line.trim()}${why}`.slice(0, 300));
  }
  return [...seen];
}

export function readTests(output: string): TestReport | null {
  const t = plainText(output);
  const r: TestReport = { passed: 0, failed: 0, skipped: 0, failures: [] };
  let known = false;
  const count = (line: string) => {
    for (const [, n, word] of line.matchAll(/(\d+) (passed|failed|errors?|skipped|todo|xfailed|xpassed|deselected)/g)) {
      if (word === "passed" || word === "xpassed") r.passed += Number(n);
      else if (word === "failed" || word!.startsWith("error")) r.failed += Number(n);
      else if (word !== "deselected") r.skipped += Number(n);
    }
    known = true;
  };
  const add = (name: string, message?: string) => {
    if (!r.failures.some((f) => f.name === name)) r.failures.push({ name, ...(message ? { message: message.trim() } : {}) });
  };
  for (const line of t.split("\n")) {
    let m: RegExpExecArray | null;
    // pytest: "=== 2 failed, 10 passed in 3.2s ===", or without the bars with -q.
    if (/^(=+ )?\d+ (passed|failed|error|skipped|deselected|xfailed)[^=]* in [\d.:]+/.test(line) || /^=+ no tests ran/.test(line)) count(line);
    else if ((m = /^(?:FAILED|ERROR) (\S.*?)(?: - (.*))?$/.exec(line)) && /::|\.py/.test(m[1]!)) add(m[1]!, m[2]);
    // vitest: "      Tests  1 failed | 3 passed (4)"; jest: "Tests:       1 failed, 3 passed, 4 total".
    else if (/^\s*Tests:?\s+\d+ (passed|failed|skipped|todo)/.test(line)) count(line);
    else if ((m = /^\s*FAIL\s+(\S+ > .+)$/.exec(line))) add(m[1]!);
    else if ((m = /^\s+● (.+)$/.exec(line)) && !/^Console$/.test(m[1]!)) add(m[1]!);
    // go
    else if ((m = /^\s*--- (FAIL|PASS|SKIP): (\S+)/.exec(line))) {
      known = true;
      if (m[1] === "FAIL") (r.failed++, add(m[2]!));
      else if (m[1] === "PASS") r.passed++;
      else r.skipped++;
    } else if (/^ok\s+\S+\s+([\d.]+s|\(cached\))/.test(line) || /^FAIL\s+\S+\s+(\[|[\d.]+s)/.test(line)) known = true;
  }
  // Any other tool: lines that are only a count ("  2 failed", "  12 passed (30.1s)").
  if (!known) for (const line of t.split("\n")) if (/^\s*\d+ (passed|failed|skipped|errors?)(\s*\(.*\)|\s+in\s.*|\s*,.*)?\s*$/.test(line)) count(line);
  return known ? r : null;
}
