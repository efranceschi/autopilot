/**
 * What a run may want to know of the machine before it starts something: who
 * listens on a port, which processes run, which version of a program is there.
 * It only looks, and none of it depends on what the project is made of.
 */
import type { StepContext } from "./executor.js";
import { fail, text } from "./remote-tools.js";

export interface MachineAsk {
  ports?: number[];
  names?: string[];
  programs?: string[];
}

const PROGRAM = /^[A-Za-z0-9][\w.+-]*$/;
/** Programs that act on the whole machine, whatever they are called with. */
const NEVER = /^(halt|reboot|poweroff|shutdown|init|telinit|kill|pkill|killall|sudo|su|doas)$/;
/** Go has no --version. */
const versionOf = (p: string) => (p === "go" ? "go version" : `${p} --version`);

/** Adds to `ask` what a pipeline of lsof, ps or `program --version` wants to know; false when it wants something else. */
export function machineAsk(ask: MachineAsk, pipeline: string[][]): boolean {
  const words = pipeline[0]!;
  const name = words[0]!.split("/").pop()!;
  const add = <K extends keyof MachineAsk>(k: K, list: NonNullable<MachineAsk[K]>[number][]) => void (ask[k] = [...new Set([...((ask[k] as unknown[]) ?? []), ...list])] as never);
  if (name === "lsof") {
    const ports = [...words.slice(1).join(" ").matchAll(/(?:^|\s)-\w*i\s?(?:tcp)?:(\d+)(?=\s|$)/gi)].map((m) => Number(m[1]));
    if (ports.length) add("ports", ports);
    return ports.length > 0;
  }
  if (name === "ps") {
    const names = pipeline.slice(1).filter((w) => /^[ef]?grep$/.test(w[0]!) && !w.some((x) => /^-\w*v/.test(x))).flatMap((w) => (w.slice(1).find((x) => !x.startsWith("-")) ?? "").split(/\\?\|/)).map((n) => n.replace(/\\([.-])/g, "$1"));
    if (!names.length || names.some((n) => n.length < 2 || /[\\^$*+?()[\]{}]/.test(n))) return false;
    add("names", names);
    return true;
  }
  if (!PROGRAM.test(name) || NEVER.test(name)) return false;
  add("programs", [name]);
  return true;
}

export async function machineState(ctx: StepContext, cwd: string, ask: MachineAsk) {
  if (ctx.path.sep === "\\") return fail("machine does not work on Windows yet.");
  if (!ask.ports?.length && !ask.names?.length && !ask.programs?.length) return fail("machine needs ports, names or programs.");
  const bad = ask.programs?.find((p) => !PROGRAM.test(p) || NEVER.test(p));
  if (bad) return fail(`Not a program to ask the version of: ${bad}`);
  const run = (command: string) => ctx.machine.call("exec", { command, cwd, timeoutMs: 15_000 }, { signal: ctx.signal });

  const port = async (n: number) => {
    const seen = await run(`lsof -nP -iTCP:${n} -sTCP:LISTEN 2>/dev/null || ss -Hltnp 'sport = :${n}' 2>/dev/null || true`);
    const who = [...new Set(seen.stdout.split("\n").flatMap((l) => {
      const ss = /users:\(\("([^"]+)",pid=(\d+)/.exec(l);
      const lsof = /^(\S+)\s+(\d+)\s.*\(LISTEN\)/.exec(l);
      return ss ? [`${ss[1]} (pid ${ss[2]})`] : lsof ? [`${lsof[1]} (pid ${lsof[2]})`] : [];
    }))];
    if (who.length) return `port ${n}: in use by ${who.join(", ")}`;
    // Another user's process does not show up, but it holds the port.
    return `port ${n}: ${(await ctx.machine.call("port", { port: n }, { signal: ctx.signal })).free ? "free" : "in use, by a process that cannot be seen from here"}`;
  };
  const processes = async (names: string[]) => {
    const all = (await run("ps -axo pid=,etime=,command=")).stdout.split("\n").map((l) => l.trim()).filter((l) => !/\sps -axo pid=/.test(l));
    return names.map((n) => {
      const hits = all.filter((l) => l.toLowerCase().includes(n.toLowerCase()));
      if (!hits.length) return `"${n}": no process.`;
      return `"${n}" (pid, running for, command):\n${hits.slice(0, 15).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l)).join("\n")}${hits.length > 15 ? `\n(and ${hits.length - 15} more)` : ""}`;
    });
  };
  const program = async (p: string) => {
    const r = await run(`command -v ${p} || exit 9; ${versionOf(p)} </dev/null 2>&1 | head -n 5`).catch((e: Error) => {
      if (ctx.signal.aborted) throw e;
      return null;
    });
    if (r?.code === 9) return `${p}: not installed.`;
    const [where, ...said] = (r?.stdout ?? "").split("\n").filter((l) => l.trim());
    return `${p}: ${said[0]?.trim() ?? "does not say its version"}${where ? ` (${where})` : ""}`;
  };
  const [ports, names, programs] = await Promise.all([Promise.all((ask.ports ?? []).map(port)), ask.names?.length ? processes(ask.names) : [], Promise.all((ask.programs ?? []).map(program))]);
  return text([...programs, ...ports, ...names].join("\n"));
}
