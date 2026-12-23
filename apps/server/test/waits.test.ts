/** Claude follows what runs instead of sleeping and looking again. */
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepContext } from "../src/runner/executor.js";
import { RunState, remoteTools } from "../src/runner/remote-tools.js";
import { waitsBySleeping } from "../src/runner/waits.js";
import { agentBuilt, localMachine } from "./agent.js";

describe("waiting by sleeping", () => {
  it("is told from a short pause, a service's start and text that only mentions it", () => {
    const waits = [
      "while [ ! -f /tmp/t/a.exit ]; do sleep 20; done; cat /tmp/t/a.exit; tail -14 /tmp/t/a.log",
      "sleep 590; tail -5 /tmp/a.log",
      "cd /w && sleep 2m && cat a",
      "for i in $(seq 1 60); do grep -q '^EXIT' /tmp/a.log && break; sleep 9; done",
      "until grep -q done a.log\ndo\n  sleep 1\ndone",
      "npm test > /tmp/a.log 2>&1 & sleep 60; tail /tmp/a.log",
    ];
    const fine = [
      "npm start & sleep 2; curl -s localhost:3000",
      "for i in 1 2 3; do curl -s localhost:3000 && break; sleep 1; done",
      "echo ok; sleep 60 & echo $!",
      "grep -rn 'sleep 60' src",
      "cat > a.sh <<'E'\nwhile true; do sleep 30; done\nE",
      "for f in *.ts; do wc -l $f; done",
      "echo sleep 60",
      "npx vitest run",
    ];
    for (const c of waits) expect(waitsBySleeping(c), c).toBe(true);
    for (const c of fine) expect(waitsBySleeping(c), c).toBe(false);
  });

  describe.skipIf(!agentBuilt())("on the machine", () => {
    const setup = (ownTools?: "guide") => {
      const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-wait-")));
      const ctx = {
        step: { stepId: "s", attempt: 1, projectId: "p", type: "implement_task", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } },
        machine: localMachine([ws]), path: posix, cwd: ws, signal: new AbortController().signal, follow: true, ownTools,
        emit: () => {}, askQuestions: async () => ({ answers: {} }), askPermission: async () => false,
      } as unknown as StepContext;
      const { all, own } = remoteTools(ctx, new RunState(ws), ["Read", "Bash"]);
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await ((own ?? all) as any)[name].handler(args, {});
        return { text: r.content.map((c: { text: string }) => c.text).join(""), isError: r.isError === true };
      };
      return { ws, call };
    };

    it.each([undefined, "guide" as const])("refuses the sleep and waits for the file instead (%s)", async (mode) => {
      const { ws, call } = setup(mode);
      const no = await call("bash", { command: "while [ ! -f a.exit ]; do sleep 5; done; touch ran", reason: "x" });
      expect(no.isError).toBe(true);
      expect(no.text).toMatch(/^Não executado:[\s\S]*process with action wait/);
      expect(existsSync(join(ws, "ran"))).toBe(false);
      // Stands for a script that detached itself.
      await call("bash", { command: "nohup sh -c 'echo linha final > \"a b.log\"; sleep 1; echo 7 > a.exit' > /dev/null 2>&1 &", reason: "x" });
      const at = Date.now();
      const r = await call("process", { action: "wait", file: "a.exit", log: "a b.log" });
      expect(r).toEqual({ text: expect.stringMatching(/^7\n[\s\S]*--- end of the log\nlinha final/), isError: false });
      expect(Date.now() - at).toBeLessThan(8000);
    });
  });
});
