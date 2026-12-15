/**
 * Runs Claude (Agent SDK) on the server for one step. The session's own file
 * and shell tools are off; the remote tools (remote-tools.ts) do that work on
 * the step's machine. The session starts in an empty folder of the server and
 * loads no settings from disk.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { StepContext } from "./executor.js";
import { makeCanUseTool } from "./permissions.js";
import { REMOTE_TOOL_NAMES, RunState, remoteName, remoteTools } from "./remote-tools.js";

export interface ClaudeRunOptions {
  /** Claude Code tool names: Read, Write, Edit, Glob, Grep, Bash, AskUserQuestion. */
  tools: string[];
  autoAnswer: boolean;
  /** Folder on the machine Claude works in (default: the step's workspace). */
  cwd?: string;
  /** Lets Bash run without asking, except risky commands. */
  allowBash?: boolean;
}

/** Built-in tools that touch the local disk or shell: never offered. */
const LOCAL_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "LSP", "Monitor", "EnterWorktree", "ExitWorktree"];

/** Project instructions from the machine (CLAUDE.md), when there are any. */
async function projectInstructions(ctx: StepContext, root: string) {
  try {
    const r = await ctx.machine.call("read_file", { path: ctx.path.join(root, "CLAUDE.md"), maxBytes: 200_000 }, { signal: ctx.signal });
    return r.content.trim();
  } catch {
    return "";
  }
}

export function systemPrompt(root: string, platform: string, instructions: string) {
  return [
    "You are a software engineer working through Auto Pilot. The project lives on a remote machine; your tools act there.",
    `Workspace on the machine: ${root} (platform: ${platform}). Use absolute paths inside it, or paths relative to it.`,
    "Read a file before you edit or overwrite it. Do not use git to commit, push or change branches unless the task says so.",
    instructions ? `## Project instructions (CLAUDE.md)\n${instructions}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Runs Claude with a structured output and returns it validated. */
export async function runClaude(ctx: StepContext, prompt: string, output: z.ZodType, o: ClaudeRunOptions) {
  const abortController = new AbortController();
  ctx.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  ctx.emit("status", "starting Claude");
  const root = o.cwd ?? ctx.cwd;
  const state = new RunState(root);
  const { server } = remoteTools(ctx, state, o.tools);
  const builtins = o.tools.filter((t) => !(t in REMOTE_TOOL_NAMES));
  const scratch = await mkdtemp(join(tmpdir(), "autopilot-run-"));
  try {
    const platform = ctx.path.sep === "\\" ? "win32" : "posix";
    const run = query({
      prompt,
      options: {
        cwd: scratch,
        maxTurns: ctx.step.limits.maxTurns,
        abortController,
        permissionMode: "default",
        tools: builtins,
        disallowedTools: LOCAL_TOOLS,
        toolAliases: Object.fromEntries(Object.entries(REMOTE_TOOL_NAMES).map(([native, short]) => [native, remoteName(short)])),
        mcpServers: { [server.name]: server },
        strictMcpConfig: true,
        canUseTool: makeCanUseTool(ctx, state, { autoAnswer: o.autoAnswer, allowBash: o.allowBash }),
        outputFormat: { type: "json_schema", schema: z.toJSONSchema(output) as Record<string, unknown> },
        settingSources: [],
        systemPrompt: systemPrompt(root, platform, await projectInstructions(ctx, root)),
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
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
