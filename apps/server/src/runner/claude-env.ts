/**
 * The environment every Claude Code process gets. On a subscription Claude Code
 * keeps the prompt cache for one hour, and writing it costs 2× the input price
 * (1.25× for five minutes). A step's turns are seconds apart, so the extra hour
 * is almost never used: five minutes is asked for, unless the server's
 * AUTOPILOT_PROMPT_CACHE_TTL says 1h.
 *
 * Nobody reads a session's title, and naming it sends the whole prompt to a
 * second model: it is turned off.
 */
export function claudeEnv(env: Record<string, string | undefined> | undefined, server: NodeJS.ProcessEnv = process.env) {
  const ttl = server.AUTOPILOT_PROMPT_CACHE_TTL?.trim() === "1h" ? "1h" : "5m";
  // Claude Code gets exactly what is passed: without one of its own, the server's.
  return { ...(env ?? server), CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: ttl, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: ttl };
}
