/** Builds the Go agent once for the whole test run (when Go is installed). */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { AGENT_BIN, AGENT_SRC } from "./agent.js";

export default function setup() {
  mkdirSync(AGENT_BIN.replace(/[\\/][^\\/]+$/, ""), { recursive: true });
  try {
    execFileSync("go", ["build", "-mod=vendor", "-tags", "grammar_subset,grammar_subset_python", "-o", AGENT_BIN, "."], { cwd: AGENT_SRC, stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0" } });
  } catch (e) {
    console.warn(`agent not built (tests that need it are skipped): ${(e as Error).message}`);
  }
}
