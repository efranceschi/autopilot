/**
 * The project's terminal: one command at a time, from the Terminal tab of
 * the project's panel. It runs on the project's agent, in the project's folder,
 * under the agent's stricter sandbox (see apps/agent terminal.go). Only who
 * manages the project may use it; every command is audited.
 */
import type { Db } from "../db/db.js";
import type { Relay } from "../relay.js";
import { audit } from "../steps-repo.js";
import { MachineError } from "./machine.js";
import { offlineMessage, projectRemote } from "./workspace.js";

export interface TerminalResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export class TerminalError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The agent wants a person to approve this command first (a risky command). */
    readonly needsApproval = false,
  ) {
    super(message);
  }
}

/** The agent's words for a command that needs a person's approval. */
const APPROVAL = "needs a person's approval";

// Lines that assign a credential-looking variable, and URLs with a password in them.
const SECRET_LINE = /^(\s*(?:export\s+)?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|KEY|PRIVATE|CREDENTIAL|AUTH)[A-Za-z0-9_]*\s*[=:]\s*)(.*)$/gim;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s@/]+)(@)/gi;
// Tokens that say what they are by how they start, wherever they appear.
const KNOWN_TOKEN = /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[abprs]-|AKIA)[A-Za-z0-9_-]{16,}/g;

/** Hides the values of credentials in the output, before it leaves the agent's side of the server. */
export function maskSecrets(text: string): string {
  return text.replace(SECRET_LINE, (_m, head: string, value: string) => (value.trim() ? `${head}•••` : _m)).replace(URL_PASSWORD, "$1•••$3").replace(KNOWN_TOKEN, "•••");
}

export async function runTerminal(
  db: Db,
  relay: Relay,
  projectId: string,
  command: string,
  approved: boolean,
  userId: string,
): Promise<TerminalResult> {
  const remote = await projectRemote(db, relay, projectId, AbortSignal.timeout(30_000)).catch((e) => {
    throw new TerminalError(409, e instanceof MachineError ? `O agente não conseguiu abrir a pasta: ${e.message.slice(0, 200)}` : "O agente não respondeu.");
  });
  if ("offline" in remote) throw new TerminalError(409, offlineMessage(remote));
  let res: TerminalResult;
  try {
    res = (await remote.machine.call(
      "terminal_run",
      { command, cwd: remote.cwd, approved, timeoutMs: 600_000 },
      { signal: AbortSignal.timeout(610_000) },
    )) as TerminalResult;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes(APPROVAL)) throw new TerminalError(409, "Este comando precisa da sua confirmação.", true);
    if (e instanceof MachineError && e.denied) throw new TerminalError(403, message);
    throw new TerminalError(502, `O agente não conseguiu rodar o comando: ${message.slice(0, 300)}`);
  }
  await db.tx(projectId, (c) =>
    audit(c, projectId, "terminal.run", {
      userId,
      target: projectId,
      detail: { command: command.slice(0, 300), code: res.code, durationMs: res.durationMs },
    }),
  );
  return {
    ...res,
    stdout: maskSecrets(res.stdout),
    stderr: maskSecrets(res.stderr),
  };
}
