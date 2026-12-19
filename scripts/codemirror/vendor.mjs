/**
 * Rebuilds apps/server/public/vendor/codemirror/ from the CodeMirror packages in package.json.
 * The app itself has no build step: run this only when those packages change, then commit the
 * result. `node scripts/codemirror/vendor.mjs`
 *
 * One ESM core (codemirror.js) plus a chunk per language, loaded the first time a file of that
 * language opens. Each file also ships gzipped (the server sends the .gz when it can).
 */
import { build } from "esbuild";
import { readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const out = join(root, "apps/server/public/vendor/codemirror");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { codemirror: join(here, "entry.js") },
  bundle: true, splitting: true, format: "esm", minify: true, target: "es2022",
  outdir: out, chunkNames: "c-[hash]", legalComments: "none", logLevel: "warning",
});

const pkg = (p) => join(root, "node_modules", p);
const versions = ["@codemirror/state", "@codemirror/view", "@codemirror/language", "@codemirror/commands", "@codemirror/search", "@codemirror/merge", "@codemirror/language-data"]
  .map((p) => `${p} ${JSON.parse(readFileSync(pkg(`${p}/package.json`), "utf8")).version}`);
writeFileSync(join(out, "LICENSE"), `CodeMirror 6 and its language packages, MIT License.\n${versions.join("\n")}\n\n${readFileSync(pkg("@codemirror/view/LICENSE"), "utf8")}`);

let total = 0;
for (const f of readdirSync(out)) {
  if (!f.endsWith(".js")) continue;
  const buf = readFileSync(join(out, f));
  total += buf.length;
  writeFileSync(join(out, `${f}.gz`), gzipSync(buf, { level: 9 }));
}
console.log(`vendor/codemirror: ${readdirSync(out).filter((f) => f.endsWith(".js")).length} files, ${(total / 1024).toFixed(0)} KB`);
