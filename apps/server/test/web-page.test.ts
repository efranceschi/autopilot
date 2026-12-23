/** The page names the version of its scripts and styles, so a browser never keeps the ones from before an update. */
import { cpSync, mkdtempSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { versionedPage } from "../src/web-page.js";
import { freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();
const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));

describe("the page's files", () => {
  it("change address when any of them changes, and only then", () => {
    const root = mkdtempSync(join(tmpdir(), "ap-page-"));
    for (const d of ["index.html", "js", "css"]) cpSync(join(PUBLIC, d), join(root, d), { recursive: true });
    const before = versionedPage(root);
    expect(before).toMatch(/src="\/js\/app\.js\?v=[0-9a-f]{12}"/);
    expect(before).toMatch(/href="\/css\/ui\.css\?v=[0-9a-f]{12}"/);
    expect(before).not.toMatch(/"\/(js|css)\/[\w.-]+\.(js|css)"/);
    expect(versionedPage(root)).toBe(before);
    appendFileSync(join(root, "js", "editor.js"), "\n");
    expect(versionedPage(root)).not.toBe(before);
  });

  describe.skipIf(!pgUp)("on the server", () => {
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

    it("the page is always checked again, and its files answer at the new address", async () => {
      const r = await fetch(`${srv.base}/`);
      expect(r.headers.get("cache-control")).toBe("no-cache");
      const html = await r.text();
      const files = [...html.matchAll(/"(\/(?:js|css)\/[^"]+)"/g)].map((m) => m[1]!);
      expect(files.length).toBeGreaterThan(20);
      for (const f of files) expect((await fetch(srv.base + f)).status, f).toBe(200);
      expect((await fetch(`${srv.base}/`, { headers: { "if-none-match": r.headers.get("etag")! } })).status).toBe(304);
    });
  });
});
