/**
 * The version of the agent comes from its sources, and working it out (or the
 * loop that uses it) never takes the server down.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentUpdates } from "../src/agent-updates.js";
import type { Db } from "../src/db/db.js";
import type { Relay } from "../src/relay.js";
import { type AgentBinaries, sourceHash } from "../src/routes/agent-install.js";
import { until } from "./helpers.js";

describe("agent source hash", () => {
  const dirs: string[] = [];
  const sources = () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-src-"));
    dirs.push(dir);
    writeFileSync(join(dir, "main.go"), "package main\n");
    mkdirSync(join(dir, "internal"));
    writeFileSync(join(dir, "internal", "a.go"), "package internal\n");
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("ignores a node_modules left from the old agent, broken links included", () => {
    const dir = sources();
    const clean = sourceHash(dir);
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(join(dir, "gone"), join(dir, "node_modules", "ws"));
    writeFileSync(join(dir, "node_modules", "LICENSE.txt"), "MIT");
    expect(sourceHash(dir)).toBe(clean);
  });

  it("ignores a broken link anywhere and still changes with the sources", () => {
    const dir = sources();
    const clean = sourceHash(dir);
    symlinkSync(join(dir, "gone"), join(dir, "internal", "b.go"));
    expect(sourceHash(dir)).toBe(clean);
    writeFileSync(join(dir, "internal", "a.go"), "package internal // changed\n");
    expect(sourceHash(dir)).not.toBe(clean);
  });
});

describe("agent updates loop", () => {
  it("logs a failing round once and keeps going, without an unhandled rejection", async () => {
    let calls = 0;
    const db = { pool: { query: async () => { calls++; throw new Error("banco fora do ar"); } }, tx: async () => [] } as unknown as Db;
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const updates = new AgentUpdates(db, {} as Relay, { version: () => "x" } as unknown as AgentBinaries, { everyMs: 5, log: (m) => logs.push(m) });
    try {
      updates.start();
      await until(() => calls >= 3);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      updates.stop();
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(logs.filter((l) => l.includes("banco fora do ar"))).toHaveLength(1);
  });

  it("survives failing to record the result of an online machine, and logs it once", async () => {
    let writes = 0;
    const row = { id: "m1", hostname: "maquina", info: { agentVersion: "velha", platform: "linux", arch: "amd64" }, requested_by: null };
    const db = {
      pool: { query: async () => ({ rows: [row] }) },
      tx: async () => { if (started) writes++; throw new Error("banco fora do ar"); },
    } as unknown as Db;
    let started = false;
    const relay = { isOnline: () => true, isIdle: () => true, call: async () => { throw new Error("falhou na maquina"); } } as unknown as Relay;
    const bins = { version: () => "nova", get: async () => ({ path: "", sha256: "", name: "" }) } as unknown as AgentBinaries;
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const updates = new AgentUpdates(db, relay, bins, { everyMs: 5, log: (m) => logs.push(m) });
    try {
      updates.start();
      started = true; // start() itself records once (the TLS transition), and handles its own failure
      await until(() => writes >= 3);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      updates.stop();
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(logs.filter((l) => l.includes("agente maquina") && l.includes("banco fora do ar"))).toHaveLength(1);
  });
});
