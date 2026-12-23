/**
 * Permission callback of a run. Questions go to the web page (or, with
 * autoAnswer, get the first option, which the prompts make the recommended
 * one). Reads go through anywhere: the machine keeps them inside its allowed
 * folders and away from secret files. So do commands that only look, in any
 * step. Writes inside the workspace and safe commands (when the step allows
 * Bash) go through too. Only what can do harm needs a person: a write outside
 * the workspace, a risky command, or a command that changes something in a
 * step that does not run commands.
 */
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { commandRisk, isReadOnlyCommand, isRiskyCommand, type Question } from "@auto-pilot/protocol";
import type { PermissionRisk, StepContext } from "./executor.js";
import { commandOf, httpKey, outsideWrites } from "./own-tools.js";
import { shortName, type RunState } from "./remote-tools.js";

export { isRiskyCommand };

const READ_TOOLS = new Set(["read", "glob", "grep", "explore", "inspect", "git"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const ALWAYS = new Set(["process"]);
const PROJECT_TOOLS = new Set(["run_tests", "run_check", "start_service", "run_script"]);
const DENIED = "Denied by the project owner in Auto Pilot.";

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
    })),
  }));
}

export function makeCanUseTool(ctx: StepContext, state: RunState, opts: { autoAnswer?: boolean; allowBash?: boolean } = {}): CanUseTool {
  const root = state.root;
  const inside = (p: string) => {
    const full = ctx.path.isAbsolute(p) ? ctx.path.normalize(p) : ctx.path.join(root, p);
    const rel = ctx.path.relative(root, full);
    return rel === "" || (!rel.startsWith("..") && !ctx.path.isAbsolute(rel));
  };
  return async (toolName, input): Promise<PermissionResult> => {
    if (toolName === "AskUserQuestion") {
      const questions = toQuestions(input);
      if (opts.autoAnswer) {
        const answers = Object.fromEntries(questions.map((q) => [q.question, q.options[0]?.label ?? ""]));
        ctx.emit("log", `answered by policy: ${JSON.stringify(answers)}`);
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
      const outside = outsideWrites(input);
      if (!outside.length) return { behavior: "allow" };
      const ok = await ctx.askPermission(name, outside.join("\n").slice(0, 2000), { title: "Altera dados em um endereço fora desta máquina", command: outside[0]!.slice(0, 300), level: "medium" });
      if (ok) state.approved.add(httpKey(input));
      return ok ? { behavior: "allow" } : { behavior: "deny", message: DENIED };
    }
    const command = commandOf(name, input);
    // Without a command of its own the call runs the project's, which the machine checks too.
    if (name && PROJECT_TOOLS.has(name) && command === null && opts.allowBash) return { behavior: "allow" };
    const danger = command !== null ? commandRisk(command, [root, ctx.cwd]) : null;
    if (command !== null && !danger && (opts.allowBash || isReadOnlyCommand(command))) return { behavior: "allow" };
    const risk: PermissionRisk = danger
      ? { title: danger.title, command: danger.command, level: danger.level }
      : command !== null
        ? { title: "Esta etapa não deveria rodar comandos", level: "low" }
        : name && WRITE_TOOLS.has(name)
          ? { title: "Altera um arquivo fora da pasta do projeto", level: "medium" }
          : { title: "Usa uma ferramenta fora do previsto para esta etapa", level: "low" };
    const ok = await ctx.askPermission(name ?? toolName, permissionDetail(name, input), risk);
    if (ok && command !== null) state.approved.add(command);
    return ok ? { behavior: "allow" } : { behavior: "deny", message: DENIED };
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
