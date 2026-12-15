import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export const AGENT_VERSION = "0.0.1";

export interface AgentConfig {
  serverUrl: string;
  wsUrl: string;
  agentId: string;
  /** PKCS#8 PEM of the Ed25519 private key. Never leaves this machine. */
  privateKeyPem: string;
  /** Folders the owner of this machine allowed workspaces in. The server cannot change this list. */
  allowedRoots: string[];
  maxParallelSteps: number;
  /**
   * Deploys per project key, set only on this machine (autopilot-agent deploy):
   * the server can ask for a deploy but never says what runs.
   */
  deploy?: Record<string, DeployTarget>;
}

export interface DeployTarget {
  /** Shell command run in a checkout of the release tag. Gets AUTOPILOT_VERSION, AUTOPILOT_TAG, AUTOPILOT_PREVIOUS_TAG. */
  command: string;
  /** URL that must answer 2xx after the deploy. */
  healthUrl?: string;
  /** Command that puts the previous version back (run in a checkout of the previous tag). */
  rollback?: string;
  healthTries?: number;
  healthDelayMs?: number;
}

export function agentHome() {
  return process.env.AUTOPILOT_AGENT_HOME ?? join(homedir(), ".autopilot-agent");
}

const configPath = () => join(agentHome(), "config.json");

export function loadConfig(): AgentConfig | null {
  if (!existsSync(configPath())) return null;
  return JSON.parse(readFileSync(configPath(), "utf8")) as AgentConfig;
}

export function saveConfig(cfg: AgentConfig) {
  mkdirSync(agentHome(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
  chmodSync(configPath(), 0o600);
}

/** Adds a folder to the allowlist. It must exist; it is stored resolved, without symlinks. */
export function allowRoot(cfg: AgentConfig, dir: string): AgentConfig {
  const real = realpathSync(resolve(dir));
  if (!cfg.allowedRoots.includes(real)) cfg.allowedRoots.push(real);
  return cfg;
}

/** True when `path` is inside `root` (or is root). Both must already be resolved. */
export function isInside(root: string, path: string) {
  const r = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(r);
}
