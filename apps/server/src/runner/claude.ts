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
import { MissingCredentialError, REJECTED_CREDENTIAL } from "../anthropic-credential.js";
import { REMOTE_TOOL_NAMES, RunState, remoteName, remoteTools, shortName } from "./remote-tools.js";

export interface ClaudeRunOptions {
  /** Claude Code tool names: Read, Write, Edit, Glob, Grep, Bash, AskUserQuestion. */
  tools: string[];
  autoAnswer: boolean;
  /** Folder on the machine Claude works in (default: the step's workspace). */
  cwd?: string;
  /** Lets Bash run without asking, except risky commands. */
  allowBash?: boolean;
  /** Model for this run, over the step's own (an auditor's tier). */
  model?: string;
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
    `Workspace on the machine: ${root} (platform: ${platform}). Use absolute paths inside it, or paths relative to it; never change files outside it.`,
    "Read a file before you edit or overwrite it. Do not use git to commit, push or change branches unless the task says so.",
    instructions ? `## Project instructions (CLAUDE.md)\n${instructions}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The JSON Schema Claude Code takes for the structured output. Zod writes a
 * `$schema` of draft 2020-12, which Claude Code's validator does not know
 * ("--json-schema is not a valid JSON Schema: no schema with key or ref ..."),
 * so the process exits before the run starts. The draft key is left out.
 */
export function outputSchema(output: z.ZodType) {
  const { $schema: _draft, ...schema } = z.toJSONSchema(output) as Record<string, unknown>;
  return schema;
}

/** Longest shell command kept in the step log; the screen shows one line and opens the rest on a click. */
const COMMAND_MAX = 8000;

/**
 * What a tool was called with, for the step log (long values cut). A shell command keeps its
 * lines, so the step page can show it whole; anything else is folded into one line.
 */
export function toolSummary(name: string, input: unknown) {
  if (!input || typeof input !== "object") return name;
  const o = input as Record<string, unknown>;
  const main = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.job_id ?? o.description ?? o.prompt;
  if (typeof main !== "string") return name;
  const shell = typeof o.command === "string" && isShell(name);
  const line = shell ? main.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim() : main.replace(/\s+/g, " ").trim();
  const max = shell ? COMMAND_MAX : 200;
  return `${name}${commandTitle(name, o)}: ${line.length > max ? `${line.slice(0, max)}…` : line}`;
}

const isShell = (name: string) => /(^|__)bash$/i.test(name);

/**
 * A command's own description, in brackets after the tool's name ("bash[Roda os testes]: npm test"),
 * so every screen can say what it does without a model call of its own. Empty when there is none.
 */
function commandTitle(name: string, o: Record<string, unknown>) {
  if (name !== "bash" && name !== "Bash") return "";
  const d = typeof o.description === "string" ? o.description.replace(/[\[\]\s]+/g, " ").trim() : "";
  if (!d || d === o.command) return "";
  return `[${d.length > 60 ? `${d.slice(0, 60)}…` : d}]`;
}

/** Claude Code's tools that start a subagent. */
export const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** A short, stable id for a tool call (the last 8 characters of its id). */
export const shortId = (id: string) => id.replace(/[^A-Za-z0-9]/g, "").slice(-8);
/** The tag in front of what a subagent does: "#<id> ", empty for the main agent. */
export const subTag = (parent: string | null | undefined) => (parent ? `#${shortId(parent)} ` : "");
/** A subagent starting: "agent#<id>: <description> (<type>)". */
export function agentSummary(id: string, input: unknown) {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const what = typeof o.description === "string" ? o.description : typeof o.prompt === "string" ? o.prompt : "subagente";
  const type = typeof o.subagent_type === "string" && o.subagent_type !== "general-purpose" ? ` (${o.subagent_type})` : "";
  const line = what.replace(/\s+/g, " ").trim();
  return `agent#${shortId(id)}: ${line.length > 160 ? `${line.slice(0, 160)}…` : line}${type}`;
}

/**
 * One line for the live console of what a tool answered. A command's output was
 * already shown as it printed, so only how it ended is repeated.
 */
export function resultSummary(tool: string, content: string, isError: boolean) {
  const t = content.trim();
  if (tool === "bash") {
    const end = t.split("\n").at(-1) ?? "";
    if (/^Rodando em segundo plano/.test(t)) return t;
    return isError ? `falhou ${/^\(.*\)$/.test(end) ? end : ""}`.trim() : "ok";
  }
  const cut = t.length > 1500 ? `${t.slice(0, 1500)}… (${t.length} caracteres)` : t;
  return isError ? `falhou: ${cut}` : cut || "ok";
}

function resultText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text) : "")).join("\n");
  return "";
}

/** Runs Claude with a structured output and returns it validated. */
export async function runClaude(ctx: StepContext, prompt: string, output: z.ZodType, o: ClaudeRunOptions) {
  const abortController = new AbortController();
  ctx.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  ctx.emit("status", "starting Claude");
  // Claude Code's own stderr: startup errors, crashes and warnings land here.
  let stderrTail = "";
  const stderr = (data: string) => {
    stderrTail = (stderrTail + data).slice(-4000);
    for (const line of data.split("\n")) if (line.trim()) ctx.emit("log", `[claude stderr] ${line.trimEnd()}`);
  };
  const root = o.cwd ?? ctx.cwd;
  const state = new RunState(root);
  // A worktree of Auto Pilot inside the person's checkout: their files stay out of reach.
  if (root !== ctx.cwd && root.startsWith(ctx.cwd + ctx.path.sep)) state.checkout = ctx.cwd;
  const { server } = remoteTools(ctx, state, o.tools);
  const builtins = o.tools.filter((t) => !(t in REMOTE_TOOL_NAMES));
  /** tool_use id → our tool name, to describe each answer. */
  const toolNames = new Map<string, string>();
  const credential = ctx.claudeCredential ? await ctx.claudeCredential() : undefined;
  if (credential === null) throw new MissingCredentialError();
  if (credential) ctx.emit("status", "Anthropic credential: the organization's subscription token");
  const model = o.model ?? ctx.claudeModel?.();
  if (model) ctx.emit("log", `modelo escolhido na administração: ${model}`);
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
        outputFormat: { type: "json_schema", schema: outputSchema(output) },
        stderr,
        env: credential?.env,
        settingSources: [],
        model,
        systemPrompt: systemPrompt(root, platform, await projectInstructions(ctx, root)),
      },
    });
    try {
      for await (const msg of run) {
        credential?.observe?.(msg);
        // What the plan reported, as it came: the top bar's plan usage is read from it.
        if (msg.type === "rate_limit_event") ctx.emit("log", `plan rate limit: ${JSON.stringify(msg.rate_limit_info).slice(0, 1500)}`);
        if (msg.type === "system" && msg.subtype === "init") {
          const mcp = msg.mcp_servers.map((m) => `${m.name}=${m.status}`).join(", ");
          ctx.emit("status", `Claude Code ${msg.claude_code_version} · model ${msg.model} · credential ${msg.apiKeySource} · MCP ${mcp || "none"}`);
          for (const m of msg.mcp_servers) if (m.status !== "connected") ctx.emit("log", `MCP server ${m.name} is ${m.status}: the remote tools may be missing`);
        } else if (msg.type === "system" && msg.subtype === "api_retry") {
          const why = msg.no_response ? `no response in ${msg.no_response.waited_ms} ms` : `HTTP ${msg.error_status ?? "?"} ${msg.error ?? ""}`;
          ctx.emit("log", `API call failed (${why}); retry ${msg.attempt}/${msg.max_retries} in ${Math.round(msg.retry_delay_ms / 1000)} s`);
          // A refused credential does not get better by retrying: fail now, with the way out.
          if (msg.error_status === 401) {
            abortController.abort();
            throw new Error(`${REJECTED_CREDENTIAL}\n\nHTTP 401 ${msg.error ?? ""}`.trim());
          }
        } else if (msg.type === "assistant") {
          if (msg.error) ctx.emit("log", `assistant error: ${msg.error}`);
          // What a subagent does is tagged with the agent's id ("#ab12cd34 read: …"), so the page can group it under that agent.
          const sub = subTag(msg.parent_tool_use_id);
          for (const block of msg.message.content) {
            if (block.type === "text" && block.text.trim()) ctx.emit("assistant_text", sub + block.text);
            if (block.type === "tool_use") {
              const name = shortName(block.name) ?? block.name;
              toolNames.set(block.id, name);
              if (SUBAGENT_TOOLS.has(name)) ctx.emit("tool_use", sub + agentSummary(block.id, block.input));
              else ctx.emit("tool_use", sub + toolSummary(name, block.input));
            }
          }
        } else if (msg.type === "user" && Array.isArray(msg.message.content)) {
          const sub = subTag(msg.parent_tool_use_id);
          for (const block of msg.message.content) {
            if (block.type !== "tool_result") continue;
            const name = toolNames.get(block.tool_use_id) ?? "";
            const isError = block.is_error === true;
            if (SUBAGENT_TOOLS.has(name)) ctx.emit("tool_result", `${sub}agent#${shortId(block.tool_use_id)} ${isError ? `falhou: ${resultText(block.content).slice(0, 500)}` : "ok"}`);
            else ctx.emit("tool_result", sub + resultSummary(name, resultText(block.content), isError));
          }
        } else if (msg.type === "result") {
          const usage = { costUsd: msg.total_cost_usd, durationMs: msg.duration_ms, turns: msg.num_turns };
          ctx.emit("status", `Claude finished: ${msg.subtype} after ${msg.num_turns} turn(s), ${Math.round(msg.duration_ms / 1000)} s, US$ ${msg.total_cost_usd.toFixed(4)}`);
          if (msg.subtype !== "success") {
            const detail = msg.errors?.length ? `: ${msg.errors.join("; ")}` : "";
            for (const d of msg.permission_denials ?? []) ctx.emit("log", `permission denied: ${toolSummary(d.tool_name, d.tool_input)}`);
            throw Object.assign(new Error(`Claude run ended with ${msg.subtype}${detail}`), { usage });
          }
          const parsed = output.safeParse(msg.structured_output);
          if (!parsed.success) {
            ctx.emit("log", `structured output: ${JSON.stringify(msg.structured_output ?? null).slice(0, 2000)}`);
            throw Object.assign(new Error(`structured output invalid: ${parsed.error.issues[0]?.message ?? ""}`), { usage });
          }
          return { output: parsed.data as Record<string, unknown>, usage };
        }
      }
    } catch (e) {
      // The SDK puts only part of stderr in its error; the step's error keeps the tail too.
      const err = e as Error;
      if (stderrTail && !err.message.includes(stderrTail.trim().slice(-200))) err.message = `${err.message}\n--- Claude Code stderr (tail) ---\n${stderrTail.trim()}`;
      if (credentialRejected(err.message) && !err.message.startsWith(REJECTED_CREDENTIAL)) err.message = `${REJECTED_CREDENTIAL}\n\n${err.message}`;
      throw err;
    }
    throw new Error("Claude run ended without a result");
  } finally {
    await credential?.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Claude Code's ways of saying the API refused (or never got) a credential. */
export function credentialRejected(message: string) {
  return /invalid api key|not logged in|please run \/login|authentication_error|oauth token has expired|invalid x-api-key|\b401\b|federation|token exchange/i.test(message);
}
