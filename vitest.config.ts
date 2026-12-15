import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    testTimeout: 20000,
    // The agent's audit log goes here during tests, not to the home folder.
    env: { AUTOPILOT_AGENT_HOME: join(tmpdir(), "autopilot-agent-test"), AUTOPILOT_AGENT_BUILD_DIR: join(tmpdir(), "autopilot-agent-test-builds") },
    // Builds the Go agent once; tests run it as a real process.
    globalSetup: ["apps/server/test/global-setup.ts"],
  },
});
