/** Claude's tools as the model sees them, running through the agent's operations (in process). */
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepContext } from "../src/runner/executor.js";
import { RunState, remoteTools } from "../src/runner/remote-tools.js";
import { agentBuilt, localMachine } from "./agent.js";

function setup(extra = {}) {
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
  };
  const state = new RunState(ws);
  const { all } = remoteTools(ctx, state, ["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
  const call = async (name: keyof typeof all, args: Record<string, unknown>) => {
    const r = (await (all[name] as any).handler(args, {})) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text ?? `[${c.type}]`).join(""), isError: r.isError === true };
  };
  return { ws, state, call };
}

describe.skipIf(!agentBuilt())("remote tools", () => {
  it("reads with line numbers, and edits or overwrites only what was read", async () => {
    const { ws, call } = setup();
    writeFileSync(join(ws, "a.txt"), "um\ndois\ntrês\n");
    expect((await call("edit", { file_path: "a.txt", old_string: "dois", new_string: "2" })).text).toMatch(/Leia o arquivo/);
    expect((await call("write", { file_path: "a.txt", content: "x" })).text).toMatch(/already exists/);
    const r = await call("read", { file_path: "a.txt" });
    expect(r.text).toContain("     2\tdois");
    expect((await call("edit", { file_path: "a.txt", old_string: "dois", new_string: "2" })).isError).toBe(false);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("um\n2\ntrês\n");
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
});
