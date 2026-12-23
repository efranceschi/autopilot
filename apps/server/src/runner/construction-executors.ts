/**
 * Executors for construction: implement a task in its own worktree and merge
 * it into the release branch; run a milestone's QA gate; write the release
 * review; publish an approved release (merge into the base branch and tag).
 *
 * Claude does the creative part (code, tests, review); everything git is decided
 * here, on the server, and runs on the machine as plain git commands, so a run
 * can never push or rewrite history.
 */
import {
  DeployInput,
  FinalizeInput,
  GateInput,
  GateOutput,
  ImplementClaudeOutput,
  ImplementInput,
  OrganizeInput,
  OrganizeOutput,
  ReleaseReviewClaudeOutput,
  ReleaseReviewInput,
} from "@auto-pilot/protocol";
import { closeIssue, GitHubError, mergePr, openOrUpdatePr, prStatus, pushRef } from "./github.js";
import { catchUpBase } from "./repo-sync.js";
import type { z } from "zod";
import { addUsage, type Executor, type StepContext, type StepUsage } from "./executor.js";
import {
  addWorktree,
  resumeWorktree,
  keepWork,
  changedFiles,
  commitDocs,
  commitWorktree,
  currentBranch,
  diff,
  dirtyFiles,
  ensureBranch,
  ensureRepo,
  git,
  GitError,
  gitInput,
  abortWorktreeMerge,
  filesWithMarkers,
  finishWorktreeMerge,
  head,
  mergeInto,
  mergeIntoWorktree,
  removeWorktree,
  deleteBranches,
  pruneOwnBranches,
  withLock,
  worktreeDir,
} from "./git.js";
import { MAX_COMMAND, MAX_DIFF, commandLines } from "@auto-pilot/protocol";
import { BALANCED_STRATEGY } from "../tuning.js";
import { LANGUAGE, MARKDOWN_DOC, docsBlock, findingsBlock, runClaude } from "./lifecycle-executors.js";
import { ROLE_TEXT, type TestScope } from "./tool-texts.js";
import { decisionsBlock, runAudits, type GateChanges } from "./auditors.js";
import { ASK_SETUP, guessSetup, prepareFolder } from "./setup.js";
import { checkSuite, reader } from "./suite.js";
import { cited, documentsBlock, onDemand } from "./doc-index.js";
import { asksForSuite } from "./suite-command.js";
import { findTestCommand } from "./project-commands.js";
import { repositoryNow } from "./repository-now.js";

type Runner = typeof runClaude;

function commandsBlock(c: { build?: string; test?: string }) {
  const lines = commandLines(c);
  return lines.length ? `## Project commands\n${lines.join("\n")}` : "No build/test commands are known yet: find them from the project files.";
}

/** A task tests what it touched, with the fast tests; the whole suite, with the slow ones, runs once, at the milestone's gate. */
const TARGETED_TESTS =
  "Run only the unit tests of what you changed: the test files you wrote and the ones that cover the files you touched (narrow the project's test command to them). The whole suite and the slow tests (end-to-end, integration, browser) run at the milestone's gate, not here: of those, run only a file that you wrote or changed. When a criterion asks for the result of the whole suite or pipeline, do everything else and say in your summary that the gate runs it.";
/** For the task that exists because the suite fails. */
const SUITE_TESTS =
  "This task is to make the build or the test suite pass. Run what failed first, alone, and fix it; run the whole suite once, at the end, to confirm.";

/** What the gate sends back most often, checked while the task still has everything at hand. */
const CHECK_BEFORE_DONE = [
  "Before you finish, check what the gate sends back most often:",
  "- each acceptance criterion has a test that would fail without your code;",
  "- README and CHANGELOG say what the code does now: the same commands, variables, routes and names;",
  "- the same thing has the same name on every screen, message and document. Use the word the project already uses.",
].join("\n");

/** What two milestones in a row were sent back for becomes a rule of the project. */
function recurringBlock(recurring: z.infer<typeof ImplementInput>["recurring"]) {
  if (!recurring.length) return "";
  return `## Rules of this project (its last milestones were sent back for these)\nDo not repeat them in what you change:\n${recurring.map((r) => `- ${r.dimension}: ${r.titles.join("; ")}`).join("\n")}`;
}

/** For a task whose own text asks for the suite's result. */
const SUITE_ASKED =
  "This task asks for the result of the whole suite: run it once, at the end, when everything else is done. Until then, run only the unit tests of what you changed.";

/** What a task may test: the whole suite only when making it pass, or giving its result, is the task. */
function taskScopes(task: z.infer<typeof ImplementInput>["task"], asked: boolean): TestScope[] {
  return task.suite || asked ? ["changed", "paths", "all"] : ["changed", "paths"];
}

function parseInput<T extends z.ZodType>(schema: T, ctx: StepContext): z.infer<T> {
  const r = schema.safeParse(ctx.step.input);
  if (!r.success) throw new Error(`invalid input: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message ?? ""}`);
  return r.data;
}



function resolvePrompt(input: z.infer<typeof ImplementInput>, files: string[]) {
  const { task } = input;
  return [
    `You are the implementer of Auto Pilot. You built task ${task.key} (${task.title}) in this folder, a git worktree of the project.`,
    `Meanwhile other tasks were integrated into ${input.releaseBranch}, and bringing that branch in left merge conflicts in:`,
    files.map((f) => `- \`${f}\``).join("\n"),
    "Each file has diff3 markers (<<<<<<< ours = this task, ||||||| base, ======= , >>>>>>> theirs = the release). Resolve every one by keeping both sides' intent: the other tasks' work must survive alongside this task's. Remove every marker.",
    "Then run the build and the tests and fix what the merge broke, in any file.",
    "Do not commit, abort the merge, change branches or touch git config: the agent finishes the merge.",
    "Return a short summary of how you resolved each file and which tests you ran with their result, as 2-5 Markdown bullet points.",
    task.description ? `## Task ${task.key}\n${task.description}` : "",
    TARGETED_TESTS,
    commandsBlock(input.commands),
    LANGUAGE(input.language),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function implementExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(ImplementInput, ctx);
    const ws = ctx.cwd;
    const { task } = input;
    const branch = `task/${task.key}`;
    // A new release starts from the remote's latest base, when getting there is a fast-forward.
    if ((await git(ctx, ws, "rev-parse", "--verify", "-q", `refs/heads/${input.releaseBranch}`).catch(() => null)) === null) {
      await catchUpBase(ctx, ws, input.baseBranch, (m) => ctx.emit("log", m));
    }
    const { dir, base, start, dirtyBefore, kept } = await withLock(ctx, ws, async () => {
      const base = await ensureRepo(ctx, ws, input.baseBranch);
      await commitDocs(ctx, ws, base, "Documentos do projeto (Auto Pilot)");
      await ensureBranch(ctx, ws, input.releaseBranch, base);
      const dirtyBefore = new Set(await dirtyFiles(ctx, ws));
      const { dir, kept } = await resumeWorktree(ctx, ws, task.key, input.releaseBranch, branch);
      let start = await head(ctx, ws, `refs/heads/${input.releaseBranch}`);
      if (kept) {
        ctx.emit("log", `${task.key}: continua do trabalho de uma tentativa anterior`);
        // The release may have moved on since. A conflict is left for the end, when the task is integrated.
        if ((await mergeIntoWorktree(ctx, dir, start, `${task.key}: traz ${input.releaseBranch}`)).length) {
          await abortWorktreeMerge(ctx, dir);
          start = await git(ctx, dir, "merge-base", start, "HEAD");
        }
      }
      return { dir, base, start, dirtyBefore, kept };
    });
    let integrated = false;
    try {
      const known = input.commands.setup?.trim();
      const guess = known ? undefined : ((await guessSetup(ctx, dir)) ?? undefined);
      const ready = await prepareFolder(ctx, dir, known || guess);
      /** Without a command of the project: the ones that worked in this copy, in order. */
      const worked = new Set(!known && ready && guess ? [guess] : []);
      const now = await repositoryNow(ctx, dir, { branch, release: input.releaseBranch, start, kept });
      const suite = input.commands.test?.trim() || (await findTestCommand(reader(ctx, dir))) || undefined;
      const asked = !task.suite && asksForSuite([task.title, task.description, ...task.acceptance].join("\n"), suite);
      const named = [task.title, task.description, ...task.acceptance, findingsBlock(task.findings)].join("\n");
      // The same for every task of the milestone, apart from the items each one names.
      const documents = await documentsBlock(ctx, dir, "Project documents", input.sources);
      const prompt = [
        `You are the implementer of Auto Pilot. Build task ${task.key} of milestone ${input.milestone.label} (${input.milestone.title}).`,
        input.milestone.goal ? `Milestone goal: ${input.milestone.goal}` : "",
        `## Task ${task.key}: ${task.title}`,
        task.description,
        task.acceptance.length ? `Acceptance criteria:\n${task.acceptance.map((a) => `- ${a}`).join("\n")}` : "",
        task.kind === "fix" ? findingsBlock(task.findings) : "",
        kept
          ? `An earlier attempt at this task was interrupted and its work is already in this folder, committed (see "The repository now"): keep what is right, fix what is not and do only what is missing.`
          : "",
        "Work only in the current folder (a git worktree of the project). Follow the architecture and the existing code style.",
        now,
        ready ? "The project's setup command already ran in this folder, so its dependencies are in place: run it again only if you change them." : "",
        ...(input.preset === "prototype"
          ? [
              "This is a PROTOTYPE: speed over polish. Take the simplest way that works; skip edge cases, hardening and refactors.",
              "Write a few tests for the main happy path only and run them, plus the build, until they pass.",
              "Keep a short README with how to run it. No CHANGELOG.",
            ]
          : [
              "Write automated tests for the acceptance criteria and run them, plus the build, until they pass.",
              task.suite ? SUITE_TESTS : asked ? SUITE_ASKED : TARGETED_TESTS,
              "Keep the docs in step with what you changed: the README (purpose, setup, how to run and test, environment variables) and CHANGELOG.md (a line under \"## Unreleased\" naming the task key). Create them if they do not exist.",
              CHECK_BEFORE_DONE,
            ]),
        "Do not commit, push, change branches or touch git config: the agent commits your work.",
        "Return a short summary of what you changed and which tests you ran with their result, as 2-5 Markdown bullet points (`inline code` for files and commands).",
        known ? "" : ASK_SETUP(ready ? guess : undefined),
        recurringBlock(input.recurring),
        onDemand(input.sources) ? cited(input.sources, named) : "",
        decisionsBlock(input.decisions),
        commandsBlock(input.commands),
        LANGUAGE(input.language),
      ]
        .filter(Boolean)
        .join("\n\n");
      const r = await claude(ctx, prompt, ImplementClaudeOutput, {
        tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
        autoAnswer: input.autoAnswer,
        cwd: dir,
        allowBash: true,
        commands: input.commands,
        testScopes: taskScopes(task, asked),
        changedSince: start,
        testsMustPass: true,
        installed: (command) => worked.add(command),
        context: documents,
        role: [ROLE_TEXT.implement, task.kind === "fix" ? ROLE_TEXT.fix : ""].filter(Boolean).join(" "),
      });
      const said = r.output as z.infer<typeof ImplementClaudeOutput>;
      const out = { ...said, setup_command: known ? "" : said.setup_command?.trim() || [...worked].join("\n").slice(0, MAX_COMMAND) };
      // The task works in its worktree; a change that still reached the person's checkout would block the release later.
      const escaped = (await dirtyFiles(ctx, ws).catch(() => [])).filter((f) => !dirtyBefore.has(f));
      if (escaped.length) ctx.emit("log", `aviso: a pasta do projeto ganhou alterações fora de commit durante ${task.key}: ${escaped.slice(0, 10).join(", ")}`);
      await withLock(ctx, ws, () => commitWorktree(ctx, dir, `${task.key}: ${task.title}`));
      let usage: StepUsage | undefined = r.usage;
      // Tasks run side by side: when the release moved on and touched the same
      // lines, the task brings the release into its own worktree and Claude, who
      // knows what the task is for, resolves the conflict there. Only what it
      // cannot settle reaches a person.
      let from = start;
      /** How many times the task catches up with a release that keeps moving before a person is asked. */
      const maxConflictRounds = (ctx.modelStrategy ?? BALANCED_STRATEGY).escalation.conflictRounds;
      for (let round = 1; ; round++) {
        const step = await withLock(ctx, ws, async () => {
          try {
            const merged = await mergeInto(ctx, ws, input.releaseBranch, branch, `Integra ${task.key}: ${task.title}`);
            // The task's own changes, from the release it last caught up with: what a person reviews.
            return { merged, files: await changedFiles(ctx, dir, from, "HEAD"), patch: await diff(ctx, dir, `${from}..HEAD`, MAX_DIFF) };
          } catch (e) {
            if (!(e instanceof GitError) || round > maxConflictRounds) throw e;
            const release = await head(ctx, ws, `refs/heads/${input.releaseBranch}`);
            const conflicted = await mergeIntoWorktree(ctx, dir, release, `${task.key}: traz ${input.releaseBranch}`);
            return { release, conflicted, error: e };
          }
        });
        if ("merged" in step && step.merged !== undefined) {
          const files = step.files ?? [];
          ctx.emit("log", `${task.key} integrated into ${input.releaseBranch} at ${step.merged.slice(0, 10)} (${files.length} file(s))`);
          integrated = true;
          return { output: { ...out, commit: step.merged, files, diff: step.patch, baseBranch: base }, usage };
        }
        from = step.release;
        if (!step.conflicted.length) continue; // merged cleanly in the worktree: try again
        ctx.emit("log", `${task.key}: conflito com ${input.releaseBranch} em ${step.conflicted.slice(0, 10).join(", ")}; o Cap. Tom vai resolver`);
        const fix = await claude(ctx, resolvePrompt(input, step.conflicted), ImplementClaudeOutput, {
          tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
          autoAnswer: input.autoAnswer,
          cwd: dir,
          allowBash: true,
          commands: input.commands,
          testScopes: taskScopes(task, asked),
          changedSince: step.release,
          testsMustPass: true,
        });
        usage = addUsage(usage, fix.usage);
        const left = await filesWithMarkers(ctx, dir, step.conflicted);
        if (left.length) {
          await abortWorktreeMerge(ctx, dir);
          ctx.emit("log", `${task.key}: o conflito continua em ${left.slice(0, 10).join(", ")}`);
          throw step.error;
        }
        await withLock(ctx, ws, () => finishWorktreeMerge(ctx, dir, `${task.key}: traz ${input.releaseBranch}`));
      }
    } finally {
      // Also after the step was stopped, when its signal refuses new calls.
      const after = { machine: ctx.machine, path: ctx.path };
      await withLock(after, ws, async () => {
        if (!integrated) {
          // The worktree goes only once its work is safe on the task's branch.
          try {
            if (await keepWork(after, dir, branch, `${task.key}: trabalho em andamento`)) ctx.emit("log", `${task.key}: trabalho guardado para a próxima tentativa`);
          } catch (e) {
            ctx.emit("log", `${task.key}: o trabalho ficou só na pasta ${dir}: ${(e as Error).message.slice(0, 300)}`);
            return;
          }
        }
        await removeWorktree(after, ws, dir);
        // Its work lives on in the release: the branch would only pile up. One waiting on a conflict stays.
        if (integrated) await deleteBranches(after, ws, [branch]);
      });
    }
  };
}

/** After a release is published its branch and the task branches merged into it have nothing left to give. */
async function tidyAfterRelease(ctx: StepContext, ws: string, base: string, releaseBranch: string) {
  try {
    await deleteBranches(ctx, ws, [releaseBranch]);
    const gone = await pruneOwnBranches(ctx, ws, { base, keepReleases: null });
    if (gone.length) ctx.emit("log", `${gone.length} branch(es) de tarefa já integradas foram apagadas`);
  } catch (e) {
    ctx.emit("log", `limpeza de branches não concluída: ${(e as Error).message}`);
  }
}

/** A diff up to this size goes in each auditor's prompt; a bigger one goes to a file they read. */
const INLINE_DIFF = 30_000;
/** The most of a diff that is saved for the auditors. */
const GATE_DIFF = 1_500_000;

/** Files that declare or lock third-party packages, in the ecosystems we know of. */
export const MANIFEST =
  /(^|\/)(package\.json|[^/]*\.lock|[^/]*-lock\.(json|ya?ml)|go\.(mod|sum)|requirements[^/]*\.(txt|in)|pyproject\.toml|Pipfile|setup\.(py|cfg)|environment\.ya?ml|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|[^/]*\.(csproj|fsproj|vbproj|gemspec)|packages\.config|Directory\.Packages\.props|composer\.json|mix\.exs|pubspec\.yaml|Package\.(swift|resolved)|Podfile|conanfile\.(txt|py)|vcpkg\.json|deno\.jsonc?|bun\.lockb|[^/]*\.tf|[^/]*[Dd]ockerfile[^/]*)$/;

/** True only when it can be told: the project declares dependencies somewhere we know and the changes touched none. */
async function dependenciesUntouched(ctx: StepContext, dir: string, range: string) {
  try {
    const names = async (...args: string[]) => (await git(ctx, dir, ...args)).split("\n");
    if ((await names("diff", "--name-only", "--no-renames", range)).some((n) => MANIFEST.test(n))) return false;
    return (await names("ls-files")).some((n) => MANIFEST.test(n));
  } catch {
    return false;
  }
}

/** The milestone's commits, files and diff, collected once for the whole team. Without them the auditors use git themselves. */
async function gateChanges(ctx: StepContext, dir: string, base: string): Promise<GateChanges | undefined> {
  try {
    const range = `${base}..HEAD`;
    const log = await git(ctx, dir, "log", "--no-color", "--oneline", "-n", "200", range);
    const files = await git(ctx, dir, "diff", "--no-color", "--stat=200", "--stat-count=400", range);
    const patch = await diff(ctx, dir, range, GATE_DIFF);
    const depsUntouched = await dependenciesUntouched(ctx, dir, range);
    if (patch.length <= INLINE_DIFF) return { log, files, diff: patch, depsUntouched };
    // Inside the worktree, so it goes away with it; .autopilot/ never shows in git.
    const folder = ctx.path.join(dir, ".autopilot");
    const diffFile = ctx.path.join(folder, "gate.diff");
    await ctx.machine.call("mkdir", { path: folder }, { signal: ctx.signal });
    await ctx.machine.call("write_file", { path: diffFile, content: patch }, { signal: ctx.signal });
    return { log, files, diffFile, depsUntouched };
  } catch (e) {
    ctx.emit("log", `diff do gate não preparado: ${(e as Error).message.slice(0, 300)}`);
    return undefined;
  }
}

export function gateExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(GateInput, ctx);
    const ws = ctx.cwd;
    const { dir, baseBranch } = await withLock(ctx, ws, async () => {
      const baseBranch = await ensureRepo(ctx, ws, input.baseBranch);
      await ensureBranch(ctx, ws, input.releaseBranch, baseBranch);
      return { dir: await addWorktree(ctx, ws, `gate-${input.milestone.label}`, input.releaseBranch), baseBranch };
    });
    try {
      const base = input.baseCommit ?? (await git(ctx, ws, "merge-base", baseBranch, input.releaseBranch));
      // A team of auditors, each with its own focus and model, side by side on the same worktree.
      await prepareFolder(ctx, dir, input.commands.setup?.trim() || ((await guessSetup(ctx, dir)) ?? undefined));
      const changes = await gateChanges(ctx, dir, base);
      const suite = await checkSuite(ctx, dir, input.commands);
      const documents = await documentsBlock(ctx, dir, "Project documents", input.sources);
      return await runAudits(ctx, claude, input, dir, base, changes, suite, documents);
    } finally {
      await withLock(ctx, ws, () => removeWorktree(ctx, ws, worktreeDir(ctx, ws, `gate-${input.milestone.label}`)));
    }
  };
}

export function releaseReviewExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(ReleaseReviewInput, ctx);
    const ws = ctx.cwd;
    const name = `release-R${input.release.seq}`;
    const { dir, baseBranch } = await withLock(ctx, ws, async () => {
      const baseBranch = await ensureRepo(ctx, ws, input.baseBranch);
      await ensureBranch(ctx, ws, input.releaseBranch, baseBranch);
      return { dir: await addWorktree(ctx, ws, name, input.releaseBranch), baseBranch };
    });
    try {
      const prompt = [
        `You write the release review of release R${input.release.seq} (${input.release.title}) for the person who approves it.`,
        `The current folder is the release branch. Read the code, the history (\`git log ${baseBranch}..HEAD\`) and the tests; do not edit files.`,
        "Sections: what the release delivers against the PRD (story by story: delivered, partial, missing); quality (the gates below);",
        "risks and known issues; how to try it (commands); how to roll back.",
        "Under risks, also list known vulnerabilities of the dependencies: run the ecosystem's audit tool if it is installed (npm audit, pnpm audit, pip-audit, govulncheck...) and say which one you ran, or that none was available.",
        `review_markdown: ${MARKDOWN_DOC} summary is 3-6 Markdown bullet points.`,
        input.previousVersion
          ? `The previous version is ${input.previousVersion}: propose the next semantic version (minor for new features, patch for fixes only).`
          : "This is the first release: propose 0.1.0, or 1.0.0 only if the PRD's must-have stories are all delivered.",
        input.rejection ? `The approver rejected the previous review with: "${input.rejection}". Say how each point was handled.` : "",
        LANGUAGE(input.language),
        `## Milestones\n${input.milestones.map((m) => `- ${m.label} ${m.title}: ${m.gate}`).join("\n")}`,
        docsBlock("PRD", input.sources),
      ]
        .filter(Boolean)
        .join("\n\n");
      const r = await claude(ctx, prompt, ReleaseReviewClaudeOutput, { tools: ["Read", "Glob", "Grep", "Bash"], autoAnswer: true, cwd: dir, allowBash: true });
      if (!input.github) return r;
      // The release goes to GitHub as a pull request: the team reviews it there and CI runs on it.
      const out = r.output as z.infer<typeof ReleaseReviewClaudeOutput>;
      const pr = await withLock(ctx, ws, async () => {
        await pushRef(ctx, ws, input.releaseBranch);
        return openOrUpdatePr(ctx, ws, {
          base: baseBranch,
          head: input.releaseBranch,
          title: `Release R${input.release.seq}: ${input.release.title} (v${out.version})`,
          body: `${out.review_markdown}\n\n---\n_Aberto pelo Auto Pilot. A aprovação da release no Auto Pilot faz o merge deste PR._`,
        });
      }).catch((e) => {
        throw e instanceof GitHubError ? new Error(`Não foi possível abrir o PR no GitHub. ${e.message}`) : e;
      });
      ctx.emit("log", `pull request #${pr.number}: ${pr.url}`);
      return { ...r, output: { ...out, pr } };
    } finally {
      await withLock(ctx, ws, () => removeWorktree(ctx, ws, worktreeDir(ctx, ws, name)));
    }
  };
}

/**
 * Merges the approved release into the base branch and tags it. No Claude
 * involved. The person's checkout is touched only when it is on the base
 * branch, and then only if it has no uncommitted changes to tracked files;
 * otherwise the merge is made without a checkout.
 */
export const finalizeExecutor: Executor = async (ctx) => {
  const input = parseInput(FinalizeInput, ctx);
  if (input.github) return finalizeOnGitHub(ctx, input, input.github.pr);
  const ws = ctx.cwd;
  return withLock(ctx, ws, async () => {
    const base = await ensureRepo(ctx, ws, input.baseBranch);
    const tag = `v${input.version}`;
    const message = `Release ${tag}`;
    if ((await currentBranch(ctx, ws)) === base) {
      await commitDocs(ctx, ws, base, "Documentos do projeto (Auto Pilot)");
      const dirty = await dirtyFiles(ctx, ws);
      if (dirty.length) {
        throw new Error(
          `A pasta do projeto tem alterações não salvas em ${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? "…" : ""}. Em "Resolver alterações", guarde, salve num commit ou descarte e continue.`,
        );
      }
      await git(ctx, ws, "merge", "--no-ff", "-q", "-m", message, input.releaseBranch);
    } else {
      // The person is working on another branch: merge into the base branch without a checkout.
      const t = await head(ctx, ws, `refs/heads/${base}`);
      const tree = (
        await git(ctx, ws, "merge-tree", "--write-tree", t, input.releaseBranch).catch(() => {
          throw new Error(
            `A release conflita com mudanças que chegaram em ${base} depois que ela começou. Integre ${base} em ${input.releaseBranch} no terminal da máquina do agente e clique em Continuar.`,
          );
        })
      ).split("\n")[0]!;
      const commit = await git(ctx, ws, "commit-tree", tree, "-p", t, "-p", await head(ctx, ws, `refs/heads/${input.releaseBranch}`), "-m", message);
      await git(ctx, ws, "update-ref", `refs/heads/${base}`, commit, t);
    }
    const mainCommit = await head(ctx, ws, `refs/heads/${base}`);
    // The release review goes into the tag message, so `git show v1.2.0` explains the release.
    await gitInput(ctx, ws, input.notes ? `${message}\n\n${input.notes.slice(0, 50_000)}` : message, "tag", "-a", tag, "-F", "-", mainCommit);
    ctx.emit("log", `released ${tag} at ${mainCommit.slice(0, 10)} on ${base}`);
    await tidyAfterRelease(ctx, ws, base, input.releaseBranch);
    return { output: { tag, mainCommit } };
  });
};

/**
 * Publishes through the release's pull request: CI must have passed, GitHub
 * merges it (branch protection and required reviews apply), and the tag is
 * made on GitHub's merge commit and pushed. The local base branch follows
 * when that is a fast-forward and does not touch the person's work.
 */
async function finalizeOnGitHub(ctx: StepContext, input: z.infer<typeof FinalizeInput>, n: number) {
  const ws = ctx.cwd;
  const why = (e: unknown) => (e instanceof GitHubError ? new Error(`GitHub: ${e.message}`) : e);
  return withLock(ctx, ws, async () => {
    const base = await ensureRepo(ctx, ws, input.baseBranch);
    let st = await prStatus(ctx, ws, n).catch((e) => { throw why(e); });
    if (st.state === "CLOSED") throw new Error(`O PR #${n} foi fechado no GitHub sem merge. Reabra-o e continue.`);
    if (st.state === "OPEN") {
      await pushRef(ctx, ws, input.releaseBranch).catch((e) => { throw why(e); });
      st = await prStatus(ctx, ws, n).catch((e) => { throw why(e); });
      if (st.checks.failed) throw new Error(`O CI falhou no PR #${n} (${st.checks.failedNames.slice(0, 5).join(", ")}). Corrija e continue.`);
      if (st.checks.pending) throw new Error(`O CI ainda está rodando no PR #${n}. Continue quando ele terminar.`);
      await mergePr(ctx, ws, n).catch((e) => {
        throw new Error(`O GitHub não aceitou o merge do PR #${n}: ${(e as Error).message}. Resolva no GitHub e continue.`);
      });
      st = await prStatus(ctx, ws, n).catch((e) => { throw why(e); });
    }
    if (!st.mergeCommit) throw new Error(`O PR #${n} não informou o commit do merge.`);
    await git(ctx, ws, "fetch", "-q", "origin", base);
    const merged = st.mergeCommit;
    // Follow GitHub on the local base branch only by fast-forward, and never over uncommitted work.
    const local = await head(ctx, ws, `refs/heads/${base}`);
    const ff = (await git(ctx, ws, "merge-base", "--is-ancestor", local, merged).then(() => true, () => false));
    if (ff) {
      if ((await currentBranch(ctx, ws)) !== base) await git(ctx, ws, "update-ref", `refs/heads/${base}`, merged, local);
      else if (!(await dirtyFiles(ctx, ws)).length) await git(ctx, ws, "merge", "--ff-only", "-q", merged);
      else ctx.emit("log", `${base} local não foi atualizado: há alterações não salvas no checkout`);
    } else ctx.emit("log", `${base} local não acompanhou o merge do PR: ela tem commits que o remoto não tem (use Juntar na Visão geral)`);
    const tag = `v${input.version}`;
    const message = `Release ${tag}`;
    // A retry keeps the tag it already made (a new tag object could not be pushed over the old one).
    const tagged = await git(ctx, ws, "rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`).catch(() => null);
    if (tagged !== merged) await gitInput(ctx, ws, input.notes ? `${message}\n\n${input.notes.slice(0, 50_000)}` : message, "tag", "-a", "-f", tag, "-F", "-", merged);
    await pushRef(ctx, ws, `refs/tags/${tag}`).catch((e) => { throw why(e); });
    for (const i of input.closeIssues) {
      await closeIssue(ctx, ws, i.number, `Resolvida na release ${tag} (PR #${n}), como ${i.key} no Auto Pilot.`).catch((e) =>
        ctx.emit("log", `issue #${i.number} not closed: ${(e as Error).message}`),
      );
    }
    ctx.emit("log", `released ${tag} at ${merged.slice(0, 10)} via PR #${n}`);
    await tidyAfterRelease(ctx, ws, base, input.releaseBranch);
    return { output: { tag, mainCommit: merged } };
  });
}

/**
 * Groups the items a person dropped in a release into milestones, like the plan
 * would: each with a goal and a verifiable exit check, ordered by dependency.
 */
export function organizeExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(OrganizeInput, ctx);
    const prompt = [
      `You organize release R${input.release.seq} (${input.release.title}) of the plan. A person chose the items below for it; do not add, drop or rewrite any.`,
      "Group them into milestones built one after the other: each milestone delivers something testable, has a goal and an exit_check (a verifiable condition).",
      "Few milestones: one is fine for a few related items; split only where an order or a different area makes it clearer.",
      "Put every task key in exactly one milestone, in the order they should be built. depends_on lists, per key, the keys of this release it needs first.",
      input.milestones.length ? `The release already has these milestones, which yours follow:\n${input.milestones.map((m) => `- ${m.title}: ${m.goal}`).join("\n")}` : "",
      "You may read the workspace (Read, Glob, Grep) to understand the code; do not create or edit files.",
      LANGUAGE(input.language),
      input.release.goal ? `## Release goal\n${input.release.goal}` : "",
      `## Items\n${input.tasks.map((t) => `- ${t.key}${t.estimate ? ` (${t.estimate})` : ""}: ${t.title}${t.description ? `\n  ${t.description.replace(/\s+/g, " ").slice(0, 600)}` : ""}`).join("\n")}`,
      docsBlock("Sources", input.sources),
    ]
      .filter(Boolean)
      .join("\n\n");
    return claude(ctx, prompt, OrganizeOutput, { tools: ["Read", "Glob", "Grep"], autoAnswer: true });
  };
}

/** Asks the machine to deploy; what runs is configured only on the machine. */
export const deployExecutor: Executor = async (ctx) => {
  const parsed = DeployInput.safeParse(ctx.step.input);
  if (!parsed.success) throw new Error("invalid deploy input");
  ctx.emit("status", `deploying ${parsed.data.tag}`);
  const output = await ctx.machine.call("deploy", { projectKey: ctx.step.projectId, path: ctx.cwd, ...parsed.data }, { signal: ctx.signal });
  return { output };
};

export function constructionExecutors(claude: Runner = runClaude) {
  return {
    implement_task: implementExecutor(claude),
    qa_gate: gateExecutor(claude),
    release_review: releaseReviewExecutor(claude),
    finalize_release: finalizeExecutor,
    organize_release: organizeExecutor(claude),
  };
}
