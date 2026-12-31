/**
 * Permission callback of a run. Questions go to the web page (or, with
 * autoAnswer, get the first option, which the prompts make the recommended
 * one). Reads go through anywhere: the machine keeps them inside its allowed
 * folders and away from secret files. So do commands that only look, in any
 * step. Writes inside the workspace and safe commands (when the step allows
 * Bash) go through too. Only what can do harm needs a person: a write outside
 * the workspace, a risky command, a call to an address outside the machine
 * (even a read: what it asks for can carry data away), or a command that changes something in a
 * step that does not run commands.
 */
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { commandRisk, isReadOnlyCommand, isRiskyCommand, type Question } from "@auto-pilot/protocol";
import { SKETCH_CHARS } from "./asking.js";
import type { PermissionRisk, StepContext } from "./executor.js";
import { asList, commandOf, httpKey, outsideRequests } from "./own-tools.js";
import { shortName, type RunState } from "./remote-tools.js";

export { isRiskyCommand };

const READ_TOOLS = new Set(["read", "glob", "grep", "explore", "inspect", "git"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const ALWAYS = new Set(["process", "read_conventions", "note_convention"]);
const PROJECT_TOOLS = new Set(["run_tests", "run_check", "start_service", "run_script"]);
const DENIED = "Denied by the project owner in Auto Pilot.";
/** An auditor judges; waiting for a person would hold the whole gate for something it can do without. */
const refused = (risk: PermissionRisk) =>
  `Not run: ${risk.title}${risk.command ? ` (${risk.command})` : ""}. Nobody is asked for permission in this step, so do not try it in another form. Get the evidence without that effect: read the code or the configuration, or use a scratch copy inside this folder. If it cannot be checked that way, say so in summary.`;

/** Every path a write names: one file, or each change of a list (and where it moves to). */
function changedPaths(input: Record<string, unknown>, root: string): string[] {
  if (Array.isArray(input.changes)) return input.changes.flatMap((c: any) => [c?.path, c?.to]).filter((p): p is string => typeof p === "string");
  return [typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : root];
}

/** Turns AskUserQuestion input into protocol questions, defensively. */
export function toQuestions(input: Record<string, unknown>): Question[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.map((q: any) => ({
    question: String(q?.question ?? ""),
    header: String(q?.header ?? "").slice(0, 40),
    multiSelect: Boolean(q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o: any) => ({
      label: String(o?.label ?? ""),
      description: String(o?.description ?? ""),
      ...(typeof o?.preview === "string" && o.preview.trim() && o.preview.length <= SKETCH_CHARS ? { preview: o.preview } : {}),
    })),
  }));
}

export function makeCanUseTool(ctx: StepContext, state: RunState, opts: { autoAnswer?: boolean; allowBash?: boolean; neverAsk?: boolean } = {}): CanUseTool {
  const root = state.root;
  const inside = (p: string) => {
    const full = ctx.path.isAbsolute(p) ? ctx.path.normalize(p) : ctx.path.join(root, p);
    const rel = ctx.path.relative(root, full);
    return rel === "" || (!rel.startsWith("..") && !ctx.path.isAbsolute(rel));
  };
  /** Asks a person, or (neverAsk) only the project's standing rules. */
  const permit = async (tool: string, detail: string, risk: PermissionRisk): Promise<PermissionResult> => {
    if (!opts.neverAsk) return (await ctx.askPermission(tool, detail, risk)) ? { behavior: "allow" } : { behavior: "deny", message: DENIED };
    if (await ctx.allowedAlways?.(tool, detail, risk)) return { behavior: "allow" };
    ctx.emit("log", `não executado, sem esperar por permissão: ${detail.split("\n")[0]!.slice(0, 300)}`);
    return { behavior: "deny", message: refused(risk) };
  };
  const decide = async (toolName: string, input: Record<string, unknown>): Promise<PermissionResult> => {
    if (toolName === "AskUserQuestion") {
      const questions = toQuestions(input);
      if (opts.autoAnswer) {
        const answers = Object.fromEntries(questions.map((q) => [q.question, q.options[0]?.label ?? ""]));
        ctx.emit("log", `answered by policy: ${JSON.stringify(answers)}`);
        await ctx.answeredByPolicy?.(questions, answers);
        return { behavior: "allow", updatedInput: { ...input, answers } };
      }
      const { answers } = await ctx.askQuestions(questions);
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    const name = shortName(toolName);
    if (name && ALWAYS.has(name)) return { behavior: "allow" };
    if (name && READ_TOOLS.has(name)) return { behavior: "allow" };
    if (name && WRITE_TOOLS.has(name)) {
      if (changedPaths(input, root).every(inside)) return { behavior: "allow" };
    }
    if (name === "http_request" && opts.allowBash) {
      const outside = outsideRequests(input);
      if (!outside.length) return { behavior: "allow" };
      const write = outside.find((o) => o.writes);
      const known = !write && outside.every((o) => o.site);
      const r = await permit(name, outside.map((o) => o.text).join("\n").slice(0, 2000), {
        title: write ? "Altera dados em um endereço fora desta máquina" : "Acessa um endereço fora desta máquina",
        command: (write ?? outside[0]!).text.slice(0, 300),
        level: "medium",
        sites: known ? [...new Set(outside.map((o) => o.site!))] : [],
      });
      if (r.behavior === "allow") state.approved.add(httpKey(input));
      return r;
    }
    const command = commandOf(name, input);
    // Without a command of its own the call runs the project's, which the machine checks too.
    if (name && PROJECT_TOOLS.has(name) && command === null && opts.allowBash) return { behavior: "allow" };
    const danger = command !== null ? commandRisk(command, [root, ctx.cwd]) : null;
    if (command !== null && !danger && (opts.allowBash || isReadOnlyCommand(command))) return { behavior: "allow" };
    const risk: PermissionRisk = danger
      ? { title: danger.title, command: danger.command, level: danger.level, ...(danger.sites && { sites: danger.sites }) }
      : command !== null
        ? { title: "Esta etapa não deveria rodar comandos", level: "low" }
        : name && WRITE_TOOLS.has(name)
          ? { title: "Altera um arquivo fora da pasta do projeto", level: "medium" }
          : { title: "Usa uma ferramenta fora do previsto para esta etapa", level: "low" };
    const r = await permit(name ?? toolName, permissionDetail(name, input), risk);
    if (r.behavior === "allow" && command !== null) state.approved.add(command);
    return r;
  };
  return async (toolName, given) => {
    // Judged in the shape it will run in.
    const input = ctx.ownTools ? asList(shortName(toolName), given) : given;
    const r = await decide(toolName, input);
    return r.behavior === "allow" && input !== given ? { ...r, updatedInput: input } : r;
  };
}

/** What the person must judge: the command, or the file, not the whole tool input. */
export function permissionDetail(name: string | null, input: Record<string, unknown>) {
  const command = commandOf(name, input);
  if (command !== null) return command.slice(0, 2000);
  if (name === "edit" && Array.isArray(input.changes)) return [...new Set(changedPaths(input, ""))].join("\n").slice(0, 2000);
  if (name && WRITE_TOOLS.has(name) && typeof input.file_path === "string") return input.file_path;
  return JSON.stringify(input).slice(0, 500);
}
