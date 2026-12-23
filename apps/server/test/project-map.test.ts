/** How a project builds and tests, as Claude read it once and Auto Pilot keeps it. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapMemory } from "../src/project-map-store.js";
import type { StepContext } from "../src/runner/executor.js";
import { ProjectMap, projectMap, withFound, type MapMemory, type MapRecord } from "../src/runner/project-map.js";
import { agentBuilt, localMachine } from "./agent.js";
import { freshDatabase, postgresAvailable, startServer } from "./helpers.js";

describe.skipIf(!agentBuilt())("the project map", () => {
  function project(files: Record<string, string>) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ap-map-")));
    const put = (f: string, t: string) => (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), t));
    for (const [f, t] of Object.entries(files)) put(f, t);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    let kept: MapRecord | null = null;
    const memory: MapMemory = { load: async () => kept, save: async (r) => void (kept = r), learn: async (n) => void (kept = { ...kept!, key: "", notes: [...kept!.notes, n] }) };
    const log: string[] = [];
    const ctx = { step: { limits: { maxTurns: 50 } }, machine: localMachine([dir]), path: posix, cwd: dir, signal: new AbortController().signal, projectMap: memory, emit: (k: string, t: string) => log.push(`${k} ${t}`) } as unknown as StepContext;
    const prompts: string[] = [];
    let answer: object = { install: "foo deps", test: "foo test", sources: ["tarefas.foo"], build: "a\nb", tests: [{ files: ["t/**"], command: "foo test {files}" }, { files: ["x/**"], folder: "../fora", command: "foo {files}" }] };
    const claude = (async (_c: unknown, p: string) => {
      prompts.push(p);
      await new Promise((r) => setTimeout(r, 20));
      if (answer instanceof Error) throw answer;
      return { output: ProjectMap.parse(answer), usage: { costUsd: 0.01 } };
    }) as any;
    return { put, memory, log, prompts, say: (a: object) => (answer = a), ask: (set = {}) => projectMap(ctx, claude, dir, set) };
  }

  it("is asked once, by one step at a time, and again when its files change", async () => {
    const p = project({ "tarefas.foo": "1", "src/a.foo": "" });
    const [a, b] = await Promise.all([p.ask(), p.ask({ test: "meu teste" })]);
    expect(p.prompts).toHaveLength(1);
    expect([a!.commands, b!.commands]).toEqual([{ setup: "foo deps", test: "foo test" }, { setup: "foo deps", test: "meu teste" }]); // a script of lines is no command of the map
    expect(a!.map.tests).toHaveLength(1); // nothing outside the project
    expect([a!.usage, b!.usage]).toEqual([{ costUsd: 0.01 }, undefined]);
    p.put("src/b.foo", "");
    p.put("docs/x.md", "");
    await p.ask();
    expect(p.prompts).toHaveLength(1);
    p.put("tarefas.foo", "2");
    await p.ask();
    p.put("novo.foo", "");
    await p.ask();
    expect(p.prompts).toHaveLength(3);
    expect(p.prompts[1]).toContain('"install":"foo deps"');
    await p.memory.learn("t/a.foo: foo outro t/a.foo");
    await p.ask();
    expect(p.prompts[3]).toContain("foo outro t/a.foo");
    await p.ask();
    expect(p.prompts).toHaveLength(4);
  });

  it("stops nothing: only documents, or a failure", async () => {
    const docs = project({ "docs/prd.md": "x", "README.md": "x" });
    expect((await docs.ask({ test: "t" })).commands).toEqual({ test: "t" });
    expect(docs.prompts).toHaveLength(0);
    const p = project({ "a.foo": "" });
    p.say(new Error("sem crédito"));
    expect((await p.ask({ build: "b" })).commands).toEqual({ build: "b" });
    expect(p.log.at(-1)).toMatch(/^tool_result agent#comandos falhou: sem crédito/);
  });

  it("what a person set wins", () => {
    expect(withFound({ setup: " ", test: "a" }, ProjectMap.parse({ install: "i", test: "b", run: "r" }))).toEqual({ setup: "i", test: "a", run: "r" });
  });
});

describe.skipIf(!(await postgresAvailable()))("where the map is kept", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {});
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });
  it("keeps it by project, fills the start command once and has it asked again after a note", async () => {
    const owner = srv.client();
    await owner.signup("dono@example.com");
    const id = (await owner.post("/api/projects", { key: "um", name: "um" })).body.id as string;
    const mem = mapMemory(env.db, id);
    expect(await mem.load()).toBeNull();
    await mem.learn("cedo"); // nothing to correct yet
    const run = async () => (await env.db.tx(id, async (c) => (await c.query("SELECT settings->'commands'->>'run' AS r FROM projects WHERE id = $1", [id])).rows[0]!.r)) as string;
    await mem.save({ map: ProjectMap.parse({ run: "foo serve" }), key: "k", notes: [] });
    await mem.save({ map: ProjectMap.parse({ run: "outro" }), key: "k", notes: [] });
    expect(await run()).toBe("foo serve");
    await mem.learn("n1");
    await mem.learn("n1");
    expect(await mem.load()).toMatchObject({ key: "", notes: ["n1"], map: { run: "outro" } });
  });
});
