/**
 * The interface's page, with the version of its scripts and styles in their
 * addresses. A proxy in front (Cloudflare, for one) may tell browsers to keep
 * those files for hours: with a new address, an update shows on the next load.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

export function versionedPage(root: string): string {
  const hash = createHash("sha256");
  for (const dir of ["css", "js"]) {
    for (const f of readdirSync(join(root, dir)).sort()) if (/\.(css|js)$/.test(f)) hash.update(f).update(readFileSync(join(root, dir, f)));
  }
  const v = hash.digest("hex").slice(0, 12);
  return readFileSync(join(root, "index.html"), "utf8").replace(/(\b(?:src|href)="\/(?:js|css)\/[\w.-]+\.(?:js|css))"/g, `$1?v=${v}"`);
}

export function registerPage(app: FastifyInstance, root: string) {
  const page = versionedPage(root);
  const etag = `"${createHash("sha1").update(page).digest("base64url")}"`;
  for (const path of ["/", "/index.html"]) {
    app.get(path, async (req, reply) => {
      void reply.header("cache-control", "no-cache").header("etag", etag);
      if (req.headers["if-none-match"] === etag) return reply.code(304).send();
      return reply.type("text/html; charset=utf-8").send(page);
    });
  }
}
