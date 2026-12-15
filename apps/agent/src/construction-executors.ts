/**
 * Executors for construction: implement a task in its own worktree and merge
 * it into the release branch; run a milestone's QA gate; write the release
 * review; publish an approved release (merge into main and tag).
 *
 * Claude does the creative part (code, tests, review); everything git is done
 * here, by the agent, so a run can never push or rewrite history.
 */
import {
  FinalizeInput,
  GateInput,
  GateOutput,
  ImplementClaudeOutput,
  ImplementInput,
  ReleaseReviewInput,
  ReleaseReviewOutput,
} from "@auto-pilot/protocol";
import { join } from "node:path";
import type { z } from "zod";
import type { Executor, StepContext } from "./executor.js";
import { addWorktree, changedFiles, commitPending, ensureBranch, ensureRepo, git, head, mergeInto, removeWorktree, withLock } from "./git.js";
import { LANGUAGE, docsBlock, findingsBlock, runClaude } from "./lifecycle-executors.js";

type Runner = typeof runClaude;

function commandsBlock(c: { build?: string; test?: string }) {
  const lines = [c.build ? `- build: \`${c.build}\`` : "", c.test ? `- test: \`${c.test}\`` : ""].filter(Boolean);
  return lines.length ? `## Project commands\n${lines.join("\n")}` : "No build/test commands are known yet: find them from the project files.";
}

function parseInput<T extends z.ZodType>(schema: T, ctx: StepContext): z.infer<T> {
  const r = schema.safeParse(ctx.step.input);
  if (!r.success) throw new Error(`invalid input: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message ?? ""}`);
  return r.data;
}

export function implementExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(ImplementInput, ctx);
    const ws = ctx.cwd;
    const { task } = input;
    const branch = `task/${task.key}`;
    const dir = await withLock(ws, async () => {
      await ensureRepo(ws);
      await commitPending(ws, "Documentos do projeto (Auto Pilot)");
      await ensureBranch(ws, input.releaseBranch);
      return addWorktree(ws, task.key, input.releaseBranch, branch);
    });
    try {
      const prompt = [
        `You are the implementer of Auto Pilot. Build task ${task.key} of milestone ${input.milestone.label} (${input.milestone.title}).`,
        input.milestone.goal ? `Milestone goal: ${input.milestone.goal}` : "",
        `## Task ${task.key}: ${task.title}`,
        task.description,
        task.acceptance.length ? `Acceptance criteria:\n${task.acceptance.map((a) => `- ${a}`).join("\n")}` : "",
        task.kind === "fix" ? findingsBlock(task.findings) : "",
        "Work only in the current folder (a git worktree of the project). Follow the architecture and the existing code style.",
        "Write automated tests for the acceptance criteria and run them, plus the build, until they pass.",
        "Do not commit, push, change branches or touch git config: the agent commits your work.",
        "Return a short summary of what you changed and which tests you ran with their result.",
        commandsBlock(input.commands),
        LANGUAGE(input.language),
        docsBlock("Project documents", input.sources),
      ]
        .filter(Boolean)
        .join("\n\n");
      const r = await claude(ctx, prompt, ImplementClaudeOutput, {
        tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
        autoAnswer: input.autoAnswer,
        cwd: dir,
        allowBash: true,
      });
      const out = r.output as z.infer<typeof ImplementClaudeOutput>;
      const commit = await withLock(ws, async () => {
        await commitPending(dir, `${task.key}: ${task.title}`);
        const base = await head(ws, `refs/heads/${input.releaseBranch}`);
        const files = await changedFiles(dir, base, "HEAD");
        const merged = await mergeInto(ws, input.releaseBranch, branch, `Integra ${task.key}: ${task.title}`);
        return { merged, files };
      });
      ctx.emit("log", `${task.key} integrated into ${input.releaseBranch} at ${commit.merged.slice(0, 10)} (${commit.files.length} file(s))`);
      return { output: { ...out, commit: commit.merged, files: commit.files }, usage: r.usage };
    } finally {
      await withLock(ws, () => removeWorktree(ws, dir));
    }
  };
}

export function gateExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(GateInput, ctx);
    const ws = ctx.cwd;
    const dir = await withLock(ws, async () => {
      await ensureRepo(ws);
      await ensureBranch(ws, input.releaseBranch);
      return addWorktree(ws, `gate-${input.milestone.label}`, input.releaseBranch);
    });
    try {
      const base = input.baseCommit ?? (await git(ws, "merge-base", "main", input.releaseBranch));
      const prompt = [
        `You are the QA gate of Auto Pilot for milestone ${input.milestone.label} (${input.milestone.title}), round ${input.round}.`,
        "The current folder is the release branch as it is now (a detached worktree). Do not edit files; you only judge.",
        "1. Hard floor: run the build and the whole test suite; report build_ok and tests_ok honestly with the evidence (the commands and the end of their output).",
        `   Look for secrets (keys, tokens, passwords) in the changes: \`git diff ${base}..HEAD\`. secrets_found is true if any real secret is committed.`,
        `2. Exit check of the milestone: "${input.milestone.exit_check || "the milestone goal is met"}". Verify it by running or reading; report passed with evidence.`,
        "3. Review the changes of this milestone for these dimensions and report findings (artifact: \"code\", file with line when you can):",
        ...input.dimensions.map((d) => `   - ${d}`),
        "Severity: critical = unsafe or broken core flow; high = wrong or missing behaviour of an acceptance criterion; medium = should fix; low = polish.",
        input.round > 1 ? "From round 2, report the previous findings that are still there and only new findings of medium or worse." : "",
        "Return the build and test commands you used in commands.",
        commandsBlock(input.commands),
        LANGUAGE(input.language),
        `## Tasks of the milestone\n${input.tasks.map((t) => `- ${t.key} ${t.title}${t.acceptance.length ? `: ${t.acceptance.join("; ")}` : ""}`).join("\n")}`,
        input.previousFindings.length ? findingsBlock(input.previousFindings).replace("Findings to address", "Findings of the previous round") : "",
        docsBlock("Project documents", input.sources),
      ]
        .filter(Boolean)
        .join("\n\n");
      const r = await claude(ctx, prompt, GateOutput, { tools: ["Read", "Glob", "Grep", "Bash"], autoAnswer: true, cwd: dir, allowBash: true });
      return r;
    } finally {
      await withLock(ws, () => removeWorktree(ws, worktreeDir(ws, `gate-${input.milestone.label}`)));
    }
  };
}

export function releaseReviewExecutor(claude: Runner = runClaude): Executor {
  return async (ctx) => {
    const input = parseInput(ReleaseReviewInput, ctx);
    const ws = ctx.cwd;
    const name = `release-R${input.release.seq}`;
    const dir = await withLock(ws, async () => {
      await ensureRepo(ws);
      await ensureBranch(ws, input.releaseBranch);
      return addWorktree(ws, name, input.releaseBranch);
    });
    try {
      const prompt = [
        `You write the release review of release R${input.release.seq} (${input.release.title}) for the person who approves it.`,
        "The current folder is the release branch. Read the code, the history (`git log main..HEAD`) and the tests; do not edit files.",
        "Sections: what the release delivers against the PRD (story by story: delivered, partial, missing); quality (the gates below);",
        "risks and known issues; how to try it (commands); how to roll back.",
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
      return await claude(ctx, prompt, ReleaseReviewOutput, { tools: ["Read", "Glob", "Grep", "Bash"], autoAnswer: true, cwd: dir, allowBash: true });
    } finally {
      await withLock(ws, () => removeWorktree(ws, worktreeDir(ws, name)));
    }
  };
}

/** Merges the approved release into main and tags it. No Claude involved. */
export const finalizeExecutor: Executor = async (ctx) => {
  const input = parseInput(FinalizeInput, ctx);
  const ws = ctx.cwd;
  return withLock(ws, async () => {
    await ensureRepo(ws);
    const branch = (await git(ws, "rev-parse", "--abbrev-ref", "HEAD")).trim();
    if (branch !== "main") throw new Error(`the workspace must be on main to publish a release (it is on ${branch})`);
    await commitPending(ws, "Documentos do projeto (Auto Pilot)");
    const tag = `v${input.version}`;
    await git(ws, "merge", "--no-ff", "-q", "-m", `Release ${tag}`, input.releaseBranch);
    if (input.notes) {
      // The release review goes into the tag message, so `git show v1.2.0` explains the release.
      await git(ws, "tag", "-a", tag, "-m", `Release ${tag}\n\n${input.notes.slice(0, 50_000)}`);
    } else {
      await git(ws, "tag", "-a", tag, "-m", `Release ${tag}`);
    }
    const mainCommit = await head(ws);
    ctx.emit("log", `released ${tag} at ${mainCommit.slice(0, 10)}`);
    return { output: { tag, mainCommit } };
  });
};

const worktreeDir = (ws: string, name: string) => join(ws, ".autopilot", "worktrees", name);

export function constructionExecutors(claude: Runner = runClaude) {
  return {
    implement_task: implementExecutor(claude),
    qa_gate: gateExecutor(claude),
    release_review: releaseReviewExecutor(claude),
    finalize_release: finalizeExecutor,
  };
}
