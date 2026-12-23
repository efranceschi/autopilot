import { describe, expect, it } from "vitest";
import { claudeEnv } from "../src/runner/claude-env.js";

describe("Claude Code's environment", () => {
  it("asks for the five-minute cache, or the hour when the server says so", () => {
    expect(claudeEnv(undefined, { PATH: "/bin" })).toEqual({ PATH: "/bin", CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" });
    expect(claudeEnv({ A: "1" }, { PATH: "/bin", AUTOPILOT_PROMPT_CACHE_TTL: "1h" })).toEqual({ A: "1", CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" });
  });
});
