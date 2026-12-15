/**
 * Executors for the lifecycle step types. Each one validates its input with
 * the protocol schema, runs Claude Code (Agent SDK) with a structured output,
 * validates the output with the same schema the server uses, and exports the
 * document to docs/ in the project's workspace.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { LIFECYCLE_IO, type Finding, type LifecycleStepType, type SourceDoc } from "@auto-pilot/protocol";
import { z } from "zod";
import { makeCanUseTool } from "./claude-executor.js";
import type { Executor, StepContext } from "./executor.js";

const DOC_TITLES: Record<string, string> = {
  brief: "Brief (resultado da entrevista)",
  prd: "PRD",
  architecture: "Arquitetura",
  ux: "Especificação de UX (fluxos)",
  ui: "Especificação de UI",
  plan: "Plano (releases, marcos e tarefas)",
};

export function docsBlock(title: string, docs: readonly SourceDoc[]) {
  if (!docs.length) return "";
  return [`## ${title}`, ...docs.map((d) => `<document kind="${d.kind}" version="${d.version}">\n${d.content}\n</document>`)].join("\n\n");
}

export function findingsBlock(findings: readonly Finding[]) {
  if (!findings.length) return "";
  return [
    "## Findings to address",
    ...findings.map((f) => `- [${f.id}] ${f.severity} / ${f.dimension} / ${f.section || "-"}: ${f.title}\n  ${f.detail}\n  Suggestion: ${f.suggestion}`),
  ].join("\n");
}

export const LANGUAGE = (lang: string) => `Write every human-readable text in the language "${lang}".`;

const WRITE_GUIDE: Record<string, string> = {
  prd: [
    "Write the Product Requirements Document from the brief.",
    "Sections: vision and problem; personas; user stories grouped by priority (must/should/could) each with an id (US-01...) and",
    "testable acceptance criteria (Given/When/Then, ids AC-01...); non-functional requirements (security, performance, accessibility, privacy);",
    "out of scope; risks and open assumptions. Set has_ui to true when the product has any user interface.",
  ].join(" "),
  architecture: [
    "Write the architecture document for the PRD: context and constraints; components and their responsibilities;",
    "data model; interfaces/APIs; technology choices with the reason for each (as short ADRs); security model;",
    "deployment and environments; observability; testing strategy; how each must-have story is supported.",
  ].join(" "),
  ux: [
    "Write the UX specification: information architecture, the main user flows step by step (one per must-have story),",
    "states (empty, loading, error, success), navigation, and accessibility requirements (WCAG 2.2 AA).",
  ].join(" "),
  ui: [
    "Write the UI specification from the UX flows: screens and their components, layout, visual tokens",
    "(color, type, spacing), component states and responsive behaviour, and accessibility details (contrast, focus, labels).",
  ].join(" "),
};

const REVIEW_GUIDE: Record<string, string> = {
  prd: "You are the requirements reviewer. Check the PRD against the brief.",
  design: "You are the design reviewer. Check the architecture and the UX/UI specifications against the PRD.",
  plan: "You are the plan reviewer. Check the plan against the PRD and the architecture.",
};

const DIMENSION_HELP: Record<string, string> = {
  spec: "covers every requirement of its sources, nothing contradicts them",
  clarity: "unambiguous, a developer could build from it without asking",
  testability: "every acceptance criterion / exit check can be verified by a test",
  scope: "the MVP is focused; what is out of scope is explicit",
  consistency: "terms, ids and decisions agree within and across documents",
  feasibility: "can be built with the chosen technology and constraints",
  security: "authentication, authorization, data protection and secrets are handled",
  a11y: "accessibility (WCAG 2.2 AA) is designed in",
  sequencing: "tasks and milestones are ordered by dependency and deliver value early",
  sizing: "tasks are small (S/M), milestones are a few days of work",
  risk: "the riskiest parts are tackled early and have a fallback",
};

function prompt(type: LifecycleStepType, input: any): string {
  switch (type) {
    case "interview":
      return [
        "You are the product discovery interviewer of Auto Pilot, a development harness.",
        `Interview the product owner about the idea below with the AskUserQuestion tool, in at most ${input.maxRounds} rounds.`,
        "Each round asks up to 4 questions; every question has 2-4 options and the FIRST option is the one you recommend (end its label with ' (Recomendado)').",
        "Cover: the problem and who has it; the MVP scope; platforms and whether there is a user interface; data, integrations and accounts;",
        "constraints (security, compliance, budget, deadlines); how success is measured. Skip what the idea already answers. Stop early when you know enough.",
        "Then write the brief: the idea restated, the answers, the decisions taken, and open points.",
        "Do not create or edit files.",
        LANGUAGE(input.language),
        "",
        "## Idea",
        input.idea,
      ].join("\n");
    case "write_artifact":
    case "write_plan": {
      const kind = type === "write_plan" ? "plan" : input.kind;
      const guide =
        type === "write_plan"
          ? [
              "Write the implementation plan: releases, each with milestones, each with tasks. The first release is the smallest useful product.",
              "Every milestone has a goal and an exit_check (a verifiable condition). Every task is small (S or M; L only when unavoidable), has a description,",
              "testable acceptance criteria and depends_on listing titles of earlier tasks it needs. Use class 'current' for tasks of the first milestone,",
              "'standard' for later ones and 'intangible' for polish. plan_markdown presents the same plan for people.",
            ].join(" ")
          : WRITE_GUIDE[kind];
      const revising = input.previous
        ? [
            `This is a revision of version ${input.previous.version}. Keep what is good and change what the findings or the change request ask; apply every critical and high finding.`,
            docsBlock("Current version", [input.previous]),
            findingsBlock(input.findings ?? []),
            input.changeRequest ? `## Change request from the product owner\n${input.changeRequest}` : "",
          ]
        : [];
      return [
        `You are the author of the ${DOC_TITLES[kind]} in Auto Pilot.`,
        guide,
        "You may read files of the workspace (existing code or docs) with Read, Glob and Grep. Do not create or edit files: return the document in the structured output.",
        "summary is 3-6 lines for the person who will approve it.",
        LANGUAGE(input.language),
        ...revising,
        docsBlock("Sources", input.sources ?? []),
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    case "review_artifact":
      return [
        REVIEW_GUIDE[input.target],
        `This is round ${input.round}. Report findings only; never rewrite the documents.`,
        "Judge these dimensions:",
        ...input.dimensions.map((d: string) => `- ${d}: ${DIMENSION_HELP[d] ?? d}`),
        "Severity: critical = blocks building or is unsafe; high = will cause wrong or missing behaviour; medium = should be fixed; low = polish.",
        "Each finding names its dimension, the artifact kind that must change, the section, what is wrong (detail) and a concrete suggestion. Ids are F-1, F-2...",
        "Do not invent problems: a document that is good gets few or no findings. Check that previous findings were fixed; repeat them only if they were not.",
        LANGUAGE(input.language),
        docsBlock("Documents under review", input.artifacts),
        docsBlock("Sources", input.sources ?? []),
        input.previousFindings?.length ? findingsBlock(input.previousFindings).replace("Findings to address", "Findings of the previous round") : "",
      ]
        .filter(Boolean)
        .join("\n\n");
  }
}

export interface ClaudeRunOptions {
  tools: string[];
  autoAnswer: boolean;
  /** Folder Claude works in (default: the step's workspace). */
  cwd?: string;
  /** Lets Bash run without asking (inside the OS sandbox when available), except risky commands. */
  allowBash?: boolean;
}

/** Runs Claude with a structured output and returns it validated. */
export async function runClaude(ctx: StepContext, text: string, output: z.ZodType, o: ClaudeRunOptions) {
  const abortController = new AbortController();
  ctx.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  ctx.emit("status", "starting Claude Code");
  const cwd = o.cwd ?? ctx.cwd;
  const run = query({
    prompt: text,
    options: {
      cwd,
      maxTurns: ctx.step.limits.maxTurns,
      abortController,
      permissionMode: "default",
      tools: o.tools,
      canUseTool: makeCanUseTool(ctx, { autoAnswer: o.autoAnswer, root: cwd, allowBash: o.allowBash }),
      outputFormat: { type: "json_schema", schema: z.toJSONSchema(output) as Record<string, unknown> },
      settingSources: [],
      ...(o.allowBash ? { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } } : {}),
    },
  });
  for await (const msg of run) {
    if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "text" && block.text.trim()) ctx.emit("assistant_text", block.text);
        if (block.type === "tool_use") ctx.emit("tool_use", block.name);
      }
    } else if (msg.type === "result") {
      const usage = { costUsd: msg.total_cost_usd, durationMs: msg.duration_ms, turns: msg.num_turns };
      if (msg.subtype !== "success") throw Object.assign(new Error(`Claude run ended with ${msg.subtype}`), { usage });
      const parsed = output.safeParse(msg.structured_output);
      if (!parsed.success) throw Object.assign(new Error(`structured output invalid: ${parsed.error.issues[0]?.message ?? ""}`), { usage });
      return { output: parsed.data as Record<string, unknown>, usage };
    }
  }
  throw new Error("Claude run ended without a result");
}

/** Writes a document to docs/<name>.md in the workspace (the workspace was checked by the tunnel). */
async function exportDoc(ctx: StepContext, name: string, content: string) {
  const dir = join(ctx.cwd, "docs");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.md`), content.endsWith("\n") ? content : `${content}\n`);
  ctx.emit("log", `exported docs/${name}.md`);
}

function lifecycleExecutor(type: LifecycleStepType): Executor {
  const io = LIFECYCLE_IO[type];
  return async (ctx) => {
    const parsed = io.input.safeParse(ctx.step.input);
    if (!parsed.success) throw new Error(`invalid input for ${type}: ${parsed.error.issues[0]?.message ?? ""}`);
    const input = parsed.data as any;
    const tools = type === "interview" ? ["Read", "Glob", "Grep", "AskUserQuestion"] : ["Read", "Glob", "Grep"];
    const r = await runClaude(ctx, prompt(type, input), io.output, { tools, autoAnswer: input.autoAnswer });
    const o = r.output as any;
    if (type === "interview") await exportDoc(ctx, "brief", o.brief_markdown);
    if (type === "write_artifact") await exportDoc(ctx, input.kind, o.content_markdown);
    if (type === "write_plan") await exportDoc(ctx, "plan", o.plan_markdown);
    return r;
  };
}

export const lifecycleExecutors = {
  interview: lifecycleExecutor("interview"),
  write_artifact: lifecycleExecutor("write_artifact"),
  review_artifact: lifecycleExecutor("review_artifact"),
  write_plan: lifecycleExecutor("write_plan"),
};
