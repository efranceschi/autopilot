/**
 * The real Go agent in tests: paired and running against a test server, or
 * serving operations over stdio as an in-process Machine (same policy, no tunnel).
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Isolation, OpArgs, OpResult, ToolOp } from "@auto-pilot/protocol";
import { MachineError, type Machine } from "../src/runner/machine.js";

const exec = promisify(execFile);

export const AGENT_SRC = fileURLToPath(new URL("../../agent", import.meta.url));
export const AGENT_BIN = join(tmpdir(), "autopilot-agent-test-bin", process.platform === "win32" ? "autopilot-agent.exe" : "autopilot-agent");
export const agentBuilt = () => existsSync(AGENT_BIN);

export interface AgentHandle {
  home: string;
  env: NodeJS.ProcessEnv;
  config: () => any;
  agentId: string;
  /** Runs an agent subcommand (allow, policy, status...). */
  cli: (...args: string[]) => Promise<string>;
  start: () => void;
  stop: () => void;
}

/** Pairs a fresh agent home with a one-time code and allows `root` (created if missing). */
export async function pairAgent(serverUrl: string, code: string, root?: string): Promise<AgentHandle> {
  const home = mkdtempSync(join(tmpdir(), "ap-agent-home-"));
  const env = { ...process.env, AUTOPILOT_AGENT_HOME: home };
  const cli = async (...args: string[]) => (await exec(AGENT_BIN, args, { env })).stdout;
  await cli("pair", serverUrl, code);
  if (root) {
    mkdirSync(root, { recursive: true });
    await cli("allow", root);
  }
  const config = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  let proc: ChildProcess | null = null;
  return {
    home,
    env,
    config,
    agentId: config().agentId,
    cli,
    start() {
      proc = spawn(AGENT_BIN, ["run"], { env, stdio: ["ignore", "ignore", process.env.AGENT_LOG ? "inherit" : "ignore"] });
      proc.unref();
    },
    stop() {
      proc?.kill("SIGKILL");
      proc = null;
    },
  };
}

/** Pairing that fails: rejects with the agent's message. */
export async function pairOnly(serverUrl: string, code: string) {
  const home = mkdtempSync(join(tmpdir(), "ap-agent-home-"));
  try {
    await exec(AGENT_BIN, ["pair", serverUrl, code], { env: { ...process.env, AUTOPILOT_AGENT_HOME: home } });
  } catch (e) {
    throw new Error((e as { stderr?: string }).stderr || (e as Error).message);
  }
}

/** A Machine backed by `autopilot-agent serve-stdio`: the real operations and policy, without a tunnel. */
export function localMachine(roots: string[], extra: Record<string, unknown> = {}): Machine & { close(): void } {
  const home = mkdtempSync(join(tmpdir(), "ap-local-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ serverUrl: "", wsUrl: "", agentId: "local", privateKeyPem: "", maxParallelSteps: 1, allowedRoots: roots.map((r) => realpathSync(r)), ...extra }),
  );
  const child = spawn(AGENT_BIN, ["serve-stdio"], { env: { ...process.env, AUTOPILOT_AGENT_HOME: home }, stdio: ["pipe", "pipe", "inherit"] });
  child.unref();
  (child.stdout as any).unref?.();
  (child.stdin as any).unref?.();
  let next = 0;
  const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; onOutput?: (s: "stdout" | "stderr", c: string) => void }>();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const m = JSON.parse(line);
    const p = pending.get(m.id);
    if (!p) return;
    if (m.event === "output") return p.onOutput?.(m.stream, m.chunk);
    pending.delete(m.id);
    if (m.ok) p.resolve(m.result);
    else p.reject(new MachineError(m.error, Boolean(m.denied)));
  });
  return {
    id: `local-${roots[0]}`,
    call<O extends ToolOp>(op: O, args: OpArgs<O>, opts: { signal?: AbortSignal; onOutput?: (s: "stdout" | "stderr", c: string) => void; isolate?: Isolation } = {}): Promise<OpResult<O>> {
      const id = String(++next);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, onOutput: opts.onOutput });
        opts.signal?.addEventListener("abort", () => child.stdin!.write(JSON.stringify({ cancel: id }) + "\n"), { once: true });
        child.stdin!.write(JSON.stringify({ id, op, args, isolate: opts.isolate }) + "\n");
      });
    },
    close() {
      child.stdin!.end();
    },
  };
}
