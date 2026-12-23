/**
 * A task and a gate work in a fresh copy of the repository, without what git
 * leaves out (installed dependencies, generated code), so tests there are
 * skipped or fail. The project's own setup command, in whatever language it
 * is, puts that in place before Claude starts. A person sets the command, or
 * it is learned: from the project's files, and from what the first task had to
 * run besides that.
 */
import type { StepContext } from "./executor.js";
import { git } from "./git.js";
import { findSetup } from "./project-commands.js";
import { runToEnd } from "./suite.js";
import { SETUP_TITLE } from "./suite-command.js";

/** The command the project's files point to, while the project has none of its own. */
export function guessSetup(ctx: StepContext, dir: string): Promise<string | null> {
  return findSetup(async (rel) => {
    try {
      return (await ctx.machine.call("read_file", { path: ctx.path.join(dir, rel), maxBytes: 5_000_000 }, { signal: ctx.signal })).content;
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      return null;
    }
  });
}

/** True when the command ran and left the copy ready. A failure stops nothing: Claude can still do it. */
export async function prepareFolder(ctx: StepContext, dir: string, command: string | undefined): Promise<boolean> {
  // An agent that does not follow commands would need a time limit.
  if (!command?.trim() || !ctx.follow) return false;
  try {
    const clean = !(await git(ctx, dir, "status", "--porcelain"));
    const r = await runToEnd(ctx, dir, command.trim(), SETUP_TITLE);
    if (clean && (await git(ctx, dir, "status", "--porcelain"))) {
      // It touched files git keeps: they would end up in the task's commit.
      await git(ctx, dir, "reset", "-q", "--hard");
      await git(ctx, dir, "clean", "-fdq");
      ctx.emit("log", "o preparo do ambiente mudou arquivos do repositório: essas mudanças foram desfeitas");
    }
    return r.ok;
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.emit("log", `o preparo do ambiente fica com a IA: ${(e as Error).message.slice(0, 300)}`);
    return false;
  }
}

export const ASK_SETUP = (ran?: string) =>
  "setup_command: this folder is a fresh copy of the repository, without the files git ignores. If you had to run something before it could build or be tested (install the dependencies from the lock file, generate code...), give that command, or a short script, exactly as it worked, to run in every new copy. Whatever the project's language. Leave it empty when nothing was needed. Do not include the build or the tests, nor anything that changes files git keeps." +
  (ran ? ` Auto Pilot already ran this here, and it worked:\n\n${ran}\n\nIf that was enough, leave setup_command empty; if you needed more, give the whole script, this included.` : "");
