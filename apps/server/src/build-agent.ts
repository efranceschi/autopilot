/**
 * Builds the agent for every supported system into a folder (default dist/agent):
 *   pnpm build:agent [folder]
 * Writes SHA256SUMS and VERSION next to the binaries. Point AUTOPILOT_AGENT_DIST
 * at the folder so the server serves these files instead of building them; CI
 * publishes the same files as the release agent-<hash>, which servers without
 * Go download.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { AgentBinaries, TARGETS, buildAgent } from "./routes/agent-install.js";

const out = resolve(process.argv[2] ?? "dist/agent");
const version = new AgentBinaries({ buildDir: out }).version();
const sums: string[] = [];
for (const t of TARGETS) {
  const [os, arch] = t.split("/") as [string, string];
  const file = await buildAgent(os, arch, out, version);
  sums.push(`${createHash("sha256").update(await readFile(file)).digest("hex")}  ${basename(file)}`);
  console.log(`${t}: ${file}`);
}
await writeFile(resolve(out, "SHA256SUMS"), sums.join("\n") + "\n");
await writeFile(resolve(out, "VERSION"), version + "\n");
console.log(`versão ${version}`);
