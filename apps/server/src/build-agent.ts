/**
 * Builds the agent for every supported system into a folder (default dist/agent):
 *   pnpm build:agent [folder]
 * Point AUTOPILOT_AGENT_DIST at it so the server serves these files instead of building.
 */
import { resolve } from "node:path";
import { AgentBinaries, TARGETS, buildAgent } from "./routes/agent-install.js";

const out = resolve(process.argv[2] ?? "dist/agent");
const version = new AgentBinaries({ buildDir: out }).version();
for (const t of TARGETS) {
  const [os, arch] = t.split("/") as [string, string];
  console.log(`${t}: ${await buildAgent(os, arch, out, version)}`);
}
