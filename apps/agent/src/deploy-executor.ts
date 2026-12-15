/**
 * Deploys an approved release with the command the owner of this machine set
 * for the project (autopilot-agent deploy). The server only names the version.
 * Runs in a clean checkout of the release tag, checks health, and rolls back to
 * the previous tag when the deploy or the health check fails.
 */
import { spawn } from "node:child_process";
import { DeployInput } from "@auto-pilot/protocol";
import type { DeployTarget } from "./config.js";
import type { Executor, StepContext } from "./executor.js";
import { addWorktree, ensureRepo, removeWorktree, withLock } from "./git.js";

const TAIL = 8000;

function sh(command: string, cwd: string, env: Record<string, string>, signal: AbortSignal) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    let out = "";
    const child = spawn("sh", ["-c", command], { cwd, env: { ...process.env, ...env }, signal });
    const add = (b: Buffer) => {
      out = (out + b.toString()).slice(-TAIL);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (e) => resolve({ code: -1, out: `${out}\n${e.message}` }));
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

async function healthy(url: string, tries: number, delayMs: number, signal: AbortSignal) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      if (r.ok) return true;
    } catch {
      // not up yet
    }
    if (signal.aborted) return false;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

export function deployExecutor(targetFor: (projectKey: string) => DeployTarget | undefined): Executor {
  return async (ctx: StepContext) => {
    const parsed = DeployInput.safeParse(ctx.step.input);
    if (!parsed.success) throw new Error("invalid deploy input");
    const { version, tag, previousTag } = parsed.data;
    const target = targetFor(ctx.step.projectId);
    if (!target) {
      return { output: { deployed: false, skipped: true, rolledBack: false, log: `Nenhum deploy configurado nesta máquina para ${ctx.step.projectId} (autopilot-agent deploy ${ctx.step.projectId} --command ...).` } };
    }
    const ws = ctx.cwd;
    const env = { AUTOPILOT_VERSION: version, AUTOPILOT_TAG: tag, AUTOPILOT_PREVIOUS_TAG: previousTag ?? "" };
    let log = "";
    const dir = await withLock(ws, async () => {
      await ensureRepo(ws);
      return addWorktree(ws, `deploy-${tag}`, tag);
    });
    try {
      ctx.emit("status", `deploying ${tag}`);
      const d = await sh(target.command, dir, env, ctx.signal);
      log += `$ ${target.command} (saída ${d.code})\n${d.out}\n`;
      let ok = d.code === 0;
      let isHealthy: boolean | undefined;
      if (ok && target.healthUrl) {
        isHealthy = await healthy(target.healthUrl, target.healthTries ?? 10, target.healthDelayMs ?? 3000, ctx.signal);
        log += `health ${target.healthUrl}: ${isHealthy ? "ok" : "falhou"}\n`;
        ok = isHealthy;
      }
      if (ok) return { output: { deployed: true, skipped: false, healthy: isHealthy, rolledBack: false, log } };

      let rolledBack = false;
      if (target.rollback && previousTag) {
        ctx.emit("status", `rolling back to ${previousTag}`);
        const back = await withLock(ws, () => addWorktree(ws, `deploy-${previousTag}`, previousTag));
        try {
          const r = await sh(target.rollback, back, { ...env, AUTOPILOT_TAG: previousTag }, ctx.signal);
          log += `$ ${target.rollback} (saída ${r.code})\n${r.out}\n`;
          rolledBack = r.code === 0;
        } finally {
          await withLock(ws, () => removeWorktree(ws, back));
        }
      }
      return { output: { deployed: false, skipped: false, healthy: isHealthy, rolledBack, log } };
    } finally {
      await withLock(ws, () => removeWorktree(ws, dir));
    }
  };
}
