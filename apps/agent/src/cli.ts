#!/usr/bin/env -S npx tsx
import { allowRoot, loadConfig, saveConfig } from "./config.js";
import { pair } from "./pair.js";
import { Tunnel } from "./tunnel.js";

const [cmd, ...args] = process.argv.slice(2);

const usage = `autopilot-agent <command>
  pair <server-url> <code>   register this machine with a one-time code
  allow <dir>                allow workspaces inside <dir> (decided only on this machine)
  deploy <project-key> --command "<cmd>" [--health <url>] [--rollback "<cmd>"]
                             how this machine deploys a project (the server cannot set it)
  deploy <project-key> --remove
  policy [--risky ask|deny] [--sandbox none|bwrap]
                             risky commands (sudo, git push, ssh...) and command isolation
  run                        connect to the server and run what it asks, within this machine's policy
  status                     show this machine's configuration`;

async function main() {
  switch (cmd) {
    case "pair": {
      const [url, code] = args;
      if (!url || !code) throw new Error(usage);
      const cfg = await pair(url, code);
      const old = loadConfig();
      if (old) Object.assign(cfg, { allowedRoots: old.allowedRoots, deploy: old.deploy, denyRead: old.denyRead, riskyCommands: old.riskyCommands, sandbox: old.sandbox });
      saveConfig(cfg);
      console.log(`Paired as ${cfg.agentId}. Next: autopilot-agent allow <dir> && autopilot-agent run`);
      return;
    }
    case "allow": {
      const cfg = loadConfig();
      if (!cfg || !args[0]) throw new Error("pair first, then: autopilot-agent allow <dir>");
      saveConfig(allowRoot(cfg, args[0]));
      console.log(`Allowed folders: ${cfg.allowedRoots.join(", ")}`);
      return;
    }
    case "deploy": {
      const cfg = loadConfig();
      const key = args[0];
      if (!cfg || !key) throw new Error(usage);
      const opt = (name: string) => {
        const i = args.indexOf(name);
        return i > 0 ? args[i + 1] : undefined;
      };
      cfg.deploy ??= {};
      if (args.includes("--remove")) delete cfg.deploy[key];
      else {
        const command = opt("--command");
        if (!command) throw new Error(usage);
        cfg.deploy[key] = { command, healthUrl: opt("--health"), rollback: opt("--rollback") };
      }
      saveConfig(cfg);
      console.log(JSON.stringify(cfg.deploy[key] ?? "removed", null, 2));
      return;
    }
    case "policy": {
      const cfg = loadConfig();
      if (!cfg) throw new Error("pair first");
      const opt = (name: string) => {
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
      };
      const risky = opt("--risky");
      const sandbox = opt("--sandbox");
      if (risky && risky !== "ask" && risky !== "deny") throw new Error(usage);
      if (sandbox && sandbox !== "none" && sandbox !== "bwrap") throw new Error(usage);
      if (risky) cfg.riskyCommands = risky as "ask" | "deny";
      if (sandbox) cfg.sandbox = sandbox as "none" | "bwrap";
      saveConfig(cfg);
      console.log(JSON.stringify({ riskyCommands: cfg.riskyCommands ?? "ask", sandbox: cfg.sandbox ?? "none" }));
      return;
    }
    case "status": {
      const cfg = loadConfig();
      if (!cfg) return console.log("Not paired.");
      const { privateKeyPem: _k, ...rest } = cfg;
      console.log(JSON.stringify(rest, null, 2));
      return;
    }
    case "run": {
      const cfg = loadConfig();
      if (!cfg) throw new Error("Not paired. Run: autopilot-agent pair <server-url> <code>");
      const tunnel = new Tunnel({ config: cfg, onPin: saveConfig });
      tunnel.start();
      const stop = () => {
        console.log("stopping: cancelling running commands");
        tunnel.stop();
        setTimeout(() => process.exit(0), 500);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }
    default:
      console.log(usage);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
