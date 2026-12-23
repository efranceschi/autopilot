/** Claude's tools as the model sees them, running through the agent's operations (in process). */
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { systemPrompt } from "../src/runner/claude.js";
import type { StepContext } from "../src/runner/executor.js";
import { RunState, commandIntoWorktree, intoWorktree, remoteTools } from "../src/runner/remote-tools.js";
import { agentBuilt, localMachine } from "./agent.js";
import { until } from "./helpers.js";

type Raw = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
const callRaw = async (all: ReturnType<typeof remoteTools>["all"], name: keyof ReturnType<typeof remoteTools>["all"], args: Record<string, unknown>) =>
  (await (all[name] as any).handler(args, {})) as Raw;
function setupRaw() {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-tools-")));
  const ctx: StepContext = {
    step: { stepId: "s", attempt: 1, projectId: "p", type: "implement_task", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } },
    machine: localMachine([ws]),
    path: posix,
    cwd: ws,
    signal: new AbortController().signal,
    emit: () => {},
    askQuestions: async () => ({ answers: {} }),
    askPermission: async () => false,
  };
  return { ws, all: remoteTools(ctx, new RunState(ws), ["Read"]).all };
}

function setup(extra = {}, over: Partial<StepContext> = {}) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-tools-")));
  const ctx: StepContext = {
    step: { stepId: "s", attempt: 1, projectId: "p", type: "implement_task", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } },
    machine: localMachine([ws], extra),
    path: posix,
    cwd: ws,
    signal: new AbortController().signal,
    emit: () => {},
    askQuestions: async () => ({ answers: {} }),
    askPermission: async () => false,
    ...over,
  };
  const state = new RunState(ws);
  const { all } = remoteTools(ctx, state, ["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
  const call = async (name: keyof typeof all, args: Record<string, unknown>) => {
    const r = (await (all[name] as any).handler(args, {})) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text ?? `[${c.type}]`).join(""), isError: r.isError === true };
  };
  return { ws, state, call };
}

/** An RGB PNG of random pixels (does not compress: a photo, for size). */
function noisePng(w: number, h: number) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) randomBytes(w * 3).copy(rows, y * (w * 3 + 1) + 1);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

describe.skipIf(!agentBuilt())("remote tools", () => {
  it("reads with line numbers, edits what matches and overwrites only what was read", async () => {
    const { ws, call } = setup();
    writeFileSync(join(ws, "a.txt"), "um\ndois\ntrês\n");
    // No read first: the exact text is enough. Overwriting the whole file still asks for one.
    expect((await call("edit", { file_path: "a.txt", old_string: "um", new_string: "UM" })).isError).toBe(false);
    expect((await call("write", { file_path: "a.txt", content: "x" })).text).toMatch(/already exists/);
    const r = await call("read", { file_path: "a.txt" });
    expect(r.text).toContain("     2\tdois");
    expect((await call("edit", { file_path: "a.txt", old_string: "dois", new_string: "2" })).isError).toBe(false);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("UM\n2\ntrês\n");
    writeFileSync(join(ws, "a.txt"), "mudou por fora\n");
    expect((await call("edit", { file_path: "a.txt", old_string: "2", new_string: "dois" })).text).toMatch(/changed since it was read/);
    expect((await call("write", { file_path: "novo/b.txt", content: "b" })).isError).toBe(false);
    expect(readFileSync(join(ws, "novo", "b.txt"), "utf8")).toBe("b");
  });

  it("keeps the shell's folder between commands and reports failures", async () => {
    const { ws, state, call } = setup();
    expect((await call("bash", { command: "mkdir -p sub && cd sub && pwd" })).text).toContain(`${ws}/sub`);
    expect(state.shellCwd).toBe(join(ws, "sub"));
    expect((await call("bash", { command: "pwd" })).text).toContain(`${ws}/sub`);
    const bad = await call("bash", { command: "echo oops >&2; exit 3" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/oops[\s\S]*saída 3/);
  });

  it("follows a command to its end and one it left behind, and stops only that one", async () => {
    const { ws, call } = setup({}, { follow: true });
    const r = await call("bash", { command: "echo pronto; sleep 60 & echo $! > pid" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^pronto/);
    const job = /deixou algo rodando: (\w+)/.exec(r.text)![1]!;
    expect((await call("process", { action: "list" })).text).toContain(job);
    expect((await call("process", { action: "stop", job_id: job })).text).toBe("Parado.");
    expect((await call("process", { action: "list" })).text).toMatch(/Nada roda/);
    const pid = Number(readFileSync(join(ws, "pid"), "utf8"));
    await until(() => {
      try {
        // A zombie nobody reaped yet is over too.
        return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return true;
      }
    });
  });

  it("waits for a background command and says how it ended", async () => {
    const { call } = setup({}, { follow: true });
    const start = await call("bash", { command: "sleep 0.5; echo fim; exit 4", run_in_background: true });
    const job = /segundo plano: (\w+)/.exec(start.text)![1]!;
    expect((await call("process", { action: "wait", job_id: job })).text).toBe("terminou (saída 4)\nfim\n");
    expect((await call("process", { action: "wait" })).text).toMatch(/Informe job_id/);
    expect((await call("process", { action: "wait", job_id: "job_x" })).text).toMatch(/unknown job job_x/);
  });

  it("does not limit the time of a command, on new agents or old", async () => {
    const seen: Record<string, unknown>[] = [];
    const machine = { id: "m", call: async (_op: string, args: Record<string, unknown>) => (seen.push(args), { code: null, signal: null, stdout: "passo 1", stderr: "", timedOut: false, truncated: false, jobId: "job_1", state: "idle" }) } as never;
    const r = await setup({}, { follow: true, machine }).call("bash", { command: "npm test" });
    expect(seen[0]).toMatchObject({ follow: true, trackLeft: true });
    expect(seen[0]).not.toHaveProperty("timeoutMs");
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/passo 1[\s\S]*continua como job_1, sem fazer nada/);
    await setup({}, { machine }).call("bash", { command: "npm test" });
    expect(seen[1]).toMatchObject({ timeoutMs: 7_200_000 });
    expect(seen[1]).not.toHaveProperty("follow");
  });

  it("a search that finds nothing is an answer, not an error", async () => {
    const { ws, call } = setup();
    writeFileSync(join(ws, "a.txt"), "um\n");
    expect(await call("bash", { command: "grep dois a.txt" })).toEqual({ text: "Nada encontrado.", isError: false });
    expect((await call("bash", { command: "grep dois nao-existe.txt" })).isError).toBe(true);
    expect((await call("bash", { command: "false" })).isError).toBe(true);
  });

  it("refuses pkill -f, which kills the command that calls it, and says what to do", async () => {
    const { call } = setup();
    const r = await call("bash", { command: "pkill -f 'node server.js'; sleep 1" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/process com action list/);
    expect((await call("bash", { command: "echo 'pkill -f x'" })).isError).toBe(false);
  });

  it("finds files and contents, without secret files", async () => {
    const { ws, call } = setup();
    writeFileSync(join(ws, "app.ts"), "const token = 1;\n");
    writeFileSync(join(ws, ".env"), "token=segredo\n");
    expect((await call("glob", { pattern: "**/*.ts" })).text).toBe(join(ws, "app.ts"));
    const g = await call("grep", { pattern: "token", output_mode: "content" });
    expect(g.text).toContain("app.ts:1:const token");
    expect(g.text).not.toContain("segredo");
    expect((await call("read", { file_path: ".env" })).text).toMatch(/Recusado pela política da máquina/);
  });

  it("the machine refuses risky commands unless a person approved them, and paths outside its folders", async () => {
    const { state, call } = setup();
    const r = await call("bash", { command: "git push origin main" });
    expect(r.text).toMatch(/Recusado pela política da máquina: .*approval/);
    state.approved.add("echo sudo is just a word here");
    expect((await call("bash", { command: "echo sudo is just a word here" })).isError).toBe(false);
    expect((await call("read", { file_path: "/etc/passwd" })).text).toMatch(/outside the folders allowed/);
    expect((await call("bash", { command: "cd /etc && pwd" })).isError).toBe(false);
    expect(state.shellCwd).not.toBe("/etc"); // left the allowed folders: the next command starts back inside
  });

  it("a machine set to deny risky commands refuses them even when approved", async () => {
    const { state, call } = setup({ riskyCommands: "deny" });
    state.approved.add("sudo true");
    expect((await call("bash", { command: "sudo true" })).text).toMatch(/refused on this machine/);
  });

  it("long files come in parts the model can take, and photos shrunk on the machine", async () => {
    const { ws, all } = setupRaw();
    writeFileSync(join(ws, "longo.txt"), `${"x".repeat(99)}\n`.repeat(3000));
    const r = await callRaw(all, "read", { file_path: "longo.txt" });
    const text = r.content[0]!.text!;
    expect(text.length).toBeLessThan(110_000);
    const m = text.match(/continue com offset (\d+)/);
    expect(Number(m?.[1])).toBeGreaterThan(900);
    const rest = (await callRaw(all, "read", { file_path: "longo.txt", offset: Number(m![1]) })).content[0]!.text!;
    expect(rest.split("\n")[0]).toMatch(new RegExp(`^\\s*${m![1]}\tx`));

    writeFileSync(join(ws, "foto.png"), noisePng(2400, 1800));
    const img = await callRaw(all, "read", { file_path: "foto.png" });
    expect(img.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(Buffer.from(img.content[0]!.data!, "base64").length).toBeLessThan(3_750_000);
    expect(img.content[1]!.text).toContain("1568×1176");
  });

  it("long command output is cut in the answer but stays whole on the machine", async () => {
    const { ws, call } = setup();
    const r = await call("bash", { command: "seq 1 50000" });
    const m = r.text.match(/completa na máquina em (\S+):/);
    expect(m?.[1]?.startsWith(join(ws, ".autopilot", "saidas"))).toBe(true);
    expect((await call("grep", { pattern: "^43210$", path: m![1], output_mode: "content" })).text).toContain("43210:43210");
    expect((await call("bash", { command: "echo curto" })).text).not.toContain("completa na máquina");
  });
});

describe("a run in a worktree keeps the person's checkout untouched", () => {
  const state = new RunState("/p/.autopilot/worktrees/T-001");
  state.checkout = "/p";
  it("takes the checkout's paths to the same file in the worktree", () => {
    expect(intoWorktree(state, "/p/README.md")).toBe("/p/.autopilot/worktrees/T-001/README.md");
    expect(intoWorktree(state, "/p")).toBe("/p/.autopilot/worktrees/T-001");
    expect(intoWorktree(state, "/p/.autopilot/worktrees/T-001/a.ts")).toBe("/p/.autopilot/worktrees/T-001/a.ts");
    expect(intoWorktree(state, "/p/.autopilot/saidas/x.log")).toBe("/p/.autopilot/saidas/x.log");
    expect(intoWorktree(state, "/pq/a")).toBe("/pq/a");
    expect(intoWorktree(state, "/etc/hosts")).toBe("/etc/hosts");
  });
  it("and in shell commands", () => {
    const w = "/p/.autopilot/worktrees/T-001";
    expect(commandIntoWorktree(state, "cd /p && echo x > /p/viagem.service")).toBe(`cd ${w} && echo x > ${w}/viagem.service`);
    expect(commandIntoWorktree(state, "cat '/p/CLAUDE.md'")).toBe(`cat '${w}/CLAUDE.md'`);
    expect(commandIntoWorktree(state, `ls ${w}/src`)).toBe(`ls ${w}/src`);
    expect(commandIntoWorktree(state, "ls /p/.autopilot/saidas")).toBe("ls /p/.autopilot/saidas");
    expect(commandIntoWorktree(state, "ls /pq /p-x /p.bak")).toBe("ls /pq /p-x /p.bak");
  });
  it("does nothing when the run works in the checkout itself", () => {
    const own = new RunState("/p");
    expect(intoWorktree(own, "/p/README.md")).toBe("/p/README.md");
    expect(commandIntoWorktree(own, "cd /p")).toBe("cd /p");
  });
});

describe.skipIf(!agentBuilt())("explore", () => {
  it("is offered only to a run with the code index, and answers about the run's folder", async () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-explore-")));
    writeFileSync(join(ws, "app.py"), "def greet(name):\n    return name\n\nprint(greet('a'))\n");
    const ctx: StepContext = {
      step: { stepId: "s", attempt: 1, projectId: "p", type: "implement_task", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } },
      machine: localMachine([ws]),
      path: posix,
      cwd: ws,
      signal: new AbortController().signal,
      emit: () => {},
      askQuestions: async () => ({ answers: {} }),
      askPermission: async () => false,
    };
    const names = (c: StepContext) => remoteTools(c, new RunState(ws), ["Read", "Grep"]).tools.map((t) => t.name);
    expect(names(ctx)).not.toContain("explore");
    const on = { ...ctx, codeSearch: true };
    expect(names(on)).toContain("explore");
    const r = await callRaw(remoteTools(on, new RunState(ws), ["Read"]).all, "explore", { queries: ["greet", join(ws, "app.py")] });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toContain("function greet");
    expect(r.content[0]!.text).toContain("app.py:4");
    expect(systemPrompt(ws, "posix", "", true).join("\n")).toContain("explore tool");
    expect(systemPrompt(ws, "posix", "").join("\n")).not.toContain("explore tool");
  });
});
