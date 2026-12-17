/**
 * The most tasks the server runs at once: administrators change it from the
 * interface, it survives a restart, and the line follows a new size at once.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Slots } from "../src/relay.js";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe("Slots.resize", () => {
  it("starts the next in line when it grows and holds the line when it shrinks", async () => {
    const s = new Slots(1);
    const started: string[] = [];
    const take = (id: string) => s.acquire(id).then(() => started.push(id));
    await take("a");
    void take("b");
    void take("c");
    await Promise.resolve();
    expect(started).toEqual(["a"]);
    s.resize(3);
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["a", "b", "c"]);
    expect(s.busy).toBe(3);

    // Down to 1 with 3 running: nobody stops; a new one waits until only 0 are left running.
    s.resize(1);
    void take("d");
    s.release();
    s.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).not.toContain("d");
    s.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toContain("d");
    expect(s.busy).toBe(1);
  });
});

describe.skipIf(!pgUp)("server parallelism setting", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { maxConcurrentSteps: 3 });
    admin = srv.client();
    await admin.signup("admin@example.com");
    other = srv.client();
    await other.signup("pessoa@example.com");
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("starts from the server's default and only administrators change it", async () => {
    expect((await admin.get("/api/admin/execution")).body).toMatchObject({ maxParallel: 3 });
    expect((await other.get("/api/admin/execution")).status).toBe(403);
    expect((await other.put("/api/admin/execution", { maxParallel: 8 })).status).toBe(403);
    expect((await admin.put("/api/admin/execution", { maxParallel: 0 })).status).toBe(400);
    expect((await admin.put("/api/admin/execution", { maxParallel: 99 })).status).toBe(400);
  });

  it("applies a new value at once, tells the project page, and keeps it after a restart", async () => {
    const r = await admin.put("/api/admin/execution", { maxParallel: 8 });
    expect(r.body).toMatchObject({ maxParallel: 8 });
    expect(srv.relay.slots.capacity).toBe(8);
    const projectId = (await admin.post(`/api/projects`, { key: "par", name: "Par" })).body.id;
    expect((await admin.get(`/api/projects/${projectId}/lifecycle`)).body.maxParallel).toBe(8);
    expect((await admin.patch(`/api/projects/${projectId}/settings`, { parallel: 8 })).status).toBe(200);

    await srv.app.close();
    srv = await startServer(env.db, { maxConcurrentSteps: 3 });
    expect(srv.relay.slots.capacity).toBe(8);
  });
});
