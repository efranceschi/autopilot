#!/usr/bin/env -S npx tsx
import { allowRoot, loadConfig, saveConfig } from "./config.js";
import { echoExecutor } from "./executor.js";
import { writePrdExecutor } from "./claude-executor.js";
import { lifecycleExecutors } from "./lifecycle-executors.js";
import { constructionExecutors } from "./construction-executors.js";
import { pair } from "./pair.js";
import { Tunnel } from "./tunnel.js";

const [cmd, ...args] = process.argv.slice(2);

const usage = `autopilot-agent <command>
  pair <server-url> <code>   register this machine with a one-time code
  allow <dir>                allow workspaces inside <dir> (decided only on this machine)
  run                        connect to the server and run steps
  status                     show this machine's configuration`;

async function main() {
  switch (cmd) {
    case "pair": {
      const [url, code] = args;
      if (!url || !code) throw new Error(usage);
      const cfg = await pair(url, code);
      const old = loadConfig();
      if (old) cfg.allowedRoots = old.allowedRoots;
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
      const tunnel = new Tunnel({ config: cfg, executors: { echo: echoExecutor, write_prd: writePrdExecutor, ...lifecycleExecutors, ...constructionExecutors() } });
      tunnel.start();
      const stop = () => {
        console.log("stopping: cancelling running steps");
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
