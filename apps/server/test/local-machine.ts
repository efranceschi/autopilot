/** A Machine that runs the agent's operations in this process: the real policy and git, without a tunnel. */
import { realpathSync } from "node:fs";
import type { OpArgs, ToolOp } from "@auto-pilot/protocol";
import type { AgentConfig } from "../../agent/src/config.js";
import { Denied, Ops } from "../../agent/src/ops.js";
import { MachineError, type Machine } from "../src/runner/machine.js";

export function localMachine(roots: string[], extra: Partial<AgentConfig> = {}): Machine & { ops: Ops } {
  const ops = new Ops(
    { serverUrl: "", wsUrl: "", agentId: "local", privateKeyPem: "", maxParallelSteps: 1, allowedRoots: roots.map((r) => realpathSync(r)), ...extra },
    { auditFile: null },
  );
  return {
    id: `local-${roots[0]}`,
    ops,
    async call<O extends ToolOp>(op: O, args: OpArgs<O>, opts: { signal?: AbortSignal; onOutput?: (s: "stdout" | "stderr", c: string) => void } = {}) {
      try {
        return await ops.run(op, args, { stepId: null, signal: opts.signal ?? new AbortController().signal, onOutput: opts.onOutput });
      } catch (e) {
        throw new MachineError((e as Error).message, e instanceof Denied);
      }
    },
  };
}
