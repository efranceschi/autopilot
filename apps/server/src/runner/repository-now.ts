/**
 * The state of the repository, written into the prompt of a task: what every
 * run used to ask git for in its first calls.
 */
import type { StepContext } from "./executor.js";
import { git } from "./git.js";

/** The most of the diff of an earlier attempt that goes in the prompt. */
const DIFF_CHARS = 20_000;
const LINES = 60;

const firstLines = (s: string, n = LINES) => {
  const all = s.trimEnd().split("\n");
  return all.length > n ? `${all.slice(0, n).join("\n")}\n… ${all.length - n} more` : all.join("\n");
};

/** Outside any fence the text itself may close. */
const block = (s: string) => {
  const fence = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${s}\n${fence}`;
};

export async function repositoryNow(ctx: StepContext, dir: string, o: { branch: string; release: string; start: string; kept: boolean }): Promise<string> {
  const ask = (...args: string[]) => git(ctx, dir, ...args).catch(() => "");
  const [status, log, folder, done, stat, diff] = await Promise.all([
    ask("status", "--short"),
    ask("log", "--oneline", "-8", o.start),
    ask("ls-tree", "--name-only", "HEAD"),
    ...(o.kept ? [ask("log", "--oneline", `${o.start}..HEAD`), ask("diff", "--stat", `${o.start}...HEAD`), ask("diff", `${o.start}...HEAD`)] : []),
  ]);
  if (!log) return "";
  return [
    "## The repository now",
    `Read just before you started, so do not ask git for it again. Branch ${o.branch}, from ${o.release}. ${status!.trim() ? `Not committed:\n${block(firstLines(status!))}` : "Nothing uncommitted."}`,
    `Last commits of ${o.release}:\n${block(log)}`,
    folder ? `Top folder:\n${block(firstLines(folder))}` : "",
    done ? `Commits of the earlier attempt:\n${block(firstLines(done))}` : "",
    diff ? (diff.length <= DIFF_CHARS ? `What it changed:\n${block(diff)}` : `What it changed (the diff is too big to be here; ask for the files that matter):\n${block(firstLines(stat ?? ""))}`) : "",
  ].filter(Boolean).join("\n\n");
}
