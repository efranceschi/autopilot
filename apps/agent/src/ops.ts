/**
 * The operations this machine runs for the server (protocol 2). Every call is
 * checked here, against the configuration of this machine, whatever the server
 * says: paths must be inside an allowed folder, secret files are never read,
 * risky commands need a person's approval (or are always refused).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { appendFile, glob, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { TOOL_OPS, isRiskyCommand, type OpResult, type ToolOp } from "@auto-pilot/protocol";
import { DEFAULT_DENY_READ, isInside, type AgentConfig } from "./config.js";
import { deploy } from "./deploy.js";

export class Denied extends Error {}

export interface OpContext {
  stepId: string | null;
  signal: AbortSignal;
  /** Streams command output while it runs. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

interface Job {
  child: ChildProcess;
  out: { stdout: string; stderr: string };
  code: number | null;
  running: boolean;
}

const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
const SHELL = platform() === "win32" ? "cmd" : has("bash") ? "bash" : "sh";
const RG = has("rg");
const BWRAP = platform() === "linux" && has("bwrap");

/** Variables that look like credentials are not passed to commands. */
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH)/i;

function sha256(b: Buffer | string) {
  return createHash("sha256").update(b).digest("hex");
}

function globToRegex(g: string) {
  return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

/** Keeps the head and the tail of a long text. */
function clip(text: string, max: number) {
  if (text.length <= max) return { text, cut: false };
  const half = Math.floor(max / 2);
  return { text: `${text.slice(0, half)}\n\n[... ${text.length - max} caracteres omitidos ...]\n\n${text.slice(-half)}`, cut: true };
}

export class Ops {
  private readonly jobs = new Map<string, Job>();
  private readonly deny: RegExp[];

  constructor(
    private readonly config: AgentConfig,
    private readonly opts: { auditFile?: string | null } = {},
  ) {
    this.deny = (config.denyRead ?? DEFAULT_DENY_READ).map(globToRegex);
  }

  get roots() {
    return this.config.allowedRoots;
  }

  sandboxMode() {
    return this.config.sandbox === "bwrap" && BWRAP ? "bwrap" : "none";
  }

  /** Runs one operation; arguments are validated with the protocol schema first. */
  async run<O extends ToolOp>(op: O, rawArgs: unknown, ctx: OpContext): Promise<OpResult<O>> {
    const parsed = TOOL_OPS[op].args.safeParse(rawArgs);
    if (!parsed.success) throw new Error(`invalid arguments for ${op}: ${parsed.error.issues[0]?.message ?? ""}`);
    const a = parsed.data as any;
    let ok = false;
    try {
      const r = await (this as any)[`op_${op}`](a, ctx);
      ok = true;
      return r;
    } finally {
      void this.audit(ctx.stepId, op, a, ok);
    }
  }

  private async audit(stepId: string | null, op: string, a: any, ok: boolean) {
    if (!this.opts.auditFile) return;
    const what = op === "exec" ? (a.command ?? a.argv.join(" ")).slice(0, 500) : (a.path ?? a.projectKey ?? a.jobId ?? "");
    const line = JSON.stringify({ ts: new Date().toISOString(), stepId, op, what, ok }) + "\n";
    await appendFile(this.opts.auditFile, line, { mode: 0o600 }).catch(() => {});
  }

  // ---- policy --------------------------------------------------------------

  /** Resolves a path (symlinks included, also for a file not created yet) and requires it inside an allowed folder. */
  checkPath(p: string) {
    if (!isAbsolute(p)) throw new Denied(`path must be absolute: ${p}`);
    let probe = resolve(p);
    const rest: string[] = [];
    while (!existsSync(probe)) {
      rest.unshift(basename(probe));
      const up = dirname(probe);
      if (up === probe) break;
      probe = up;
    }
    const real = join(realpathSync(probe), ...rest);
    if (!this.roots.some((r) => isInside(r, real))) throw new Denied(`outside the folders allowed on this machine: ${p}`);
    return real;
  }

  private checkReadable(real: string) {
    const name = basename(real);
    if (this.deny.some((r) => r.test(name))) throw new Denied(`this machine does not let files named ${name} be read`);
  }

  private checkCommand(text: string, approved: boolean) {
    if (!isRiskyCommand(text)) return;
    if (this.config.riskyCommands === "deny") throw new Denied("risky commands are refused on this machine");
    if (!approved) throw new Denied("risky command needs a person's approval in Auto Pilot");
  }

  private env(extra: Record<string, string>) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !SECRET_ENV.test(k) && !k.startsWith("AUTOPILOT_")) env[k] = v;
    }
    return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
  }

  // ---- operations ------------------------------------------------------------

  private async op_exec(a: any, ctx: OpContext): Promise<OpResult<"exec">> {
    const cwd = this.checkPath(a.cwd);
    this.checkCommand(a.command ?? a.argv.join(" "), a.approved);
    let argv: string[];
    const track = Boolean(a.command && a.trackCwd && SHELL !== "cmd");
    if (a.command) {
      const script = track ? `${a.command}\n__ap_rc=$?\nprintf '%s' "$(pwd)" >&3 2>/dev/null\nexit $__ap_rc` : a.command;
      argv = SHELL === "cmd" ? ["cmd", "/d", "/s", "/c", script] : [SHELL, "-c", script];
    } else argv = a.argv;
    if (this.sandboxMode() === "bwrap") {
      const binds = this.roots.flatMap((r) => ["--bind", r, r]);
      argv = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", ...binds, "--die-with-parent", "--chdir", cwd, "--", ...argv];
    }
    const started = Date.now();
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: this.env(a.env),
      detached: platform() !== "win32",
      stdio: ["pipe", "pipe", "pipe", ...(track ? (["pipe"] as const) : [])],
    });
    const out = { stdout: "", stderr: "" };
    const keep = a.maxOutput * 4;
    for (const s of ["stdout", "stderr"] as const) {
      child[s]!.on("data", (b: Buffer) => {
        const t = b.toString();
        out[s] = (out[s] + t).length > keep ? (out[s] + t).slice(0, keep / 2) + (out[s] + t).slice(-keep / 2) : out[s] + t;
        ctx.onOutput?.(s, t.slice(0, 60_000));
      });
    }
    let finalCwd = "";
    if (track) (child.stdio[3] as NodeJS.ReadableStream).on("data", (b: Buffer) => (finalCwd += b.toString()));
    if (a.stdin !== undefined) child.stdin!.end(a.stdin);
    else child.stdin!.end();

    const kill = () => {
      try {
        if (child.pid && platform() !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };

    if (a.background) {
      const jobId = `job_${randomUUID()}`;
      const job: Job = { child, out, code: null, running: true };
      child.on("close", (code) => {
        job.running = false;
        job.code = code;
      });
      child.on("error", (e) => {
        job.running = false;
        out.stderr += e.message;
      });
      this.jobs.set(jobId, job);
      return { code: null, signal: null, stdout: "", stderr: "", truncated: false, durationMs: 0, timedOut: false, jobId };
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, a.timeoutMs);
    const onAbort = () => kill();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((res) => {
      child.on("error", (e) => {
        out.stderr += e.message;
        res({ code: -1, signal: null });
      });
      child.on("close", (c, s) => res({ code: c, signal: s }));
    });
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    const so = clip(out.stdout, a.maxOutput);
    const se = clip(out.stderr, a.maxOutput);
    let cwdAfter: string | undefined;
    if (finalCwd) {
      try {
        cwdAfter = this.checkPath(finalCwd);
      } catch {
        cwdAfter = undefined; // left the allowed folders: the next command starts where it was
      }
    }
    return { code, signal, stdout: so.text, stderr: se.text, truncated: so.cut || se.cut, durationMs: Date.now() - started, timedOut, cwd: cwdAfter };
  }

  private async op_job_output(a: any): Promise<OpResult<"job_output">> {
    const j = this.jobs.get(a.jobId);
    if (!j) throw new Error("unknown job");
    const r = { running: j.running, code: j.code, stdout: clip(j.out.stdout, 30_000).text, stderr: clip(j.out.stderr, 30_000).text };
    j.out.stdout = "";
    j.out.stderr = "";
    if (!j.running) this.jobs.delete(a.jobId);
    return r;
  }

  private async op_job_kill(a: any): Promise<OpResult<"job_kill">> {
    const j = this.jobs.get(a.jobId);
    if (!j) return { killed: false };
    try {
      if (j.child.pid && platform() !== "win32") process.kill(-j.child.pid, "SIGKILL");
      else j.child.kill("SIGKILL");
    } catch {
      // gone
    }
    this.jobs.delete(a.jobId);
    return { killed: true };
  }

  private async op_read_file(a: any): Promise<OpResult<"read_file">> {
    const real = this.checkPath(a.path);
    this.checkReadable(real);
    const st = await stat(real);
    if (!st.isFile()) throw new Error(`not a file: ${a.path}`);
    if (st.size > a.maxBytes) throw new Error(`file too large (${st.size} bytes)`);
    const buf = await readFile(real);
    if (a.encoding === "base64") return { content: buf.toString("base64"), sha256: sha256(buf), size: st.size };
    if (buf.subarray(0, 8000).includes(0)) throw new Error("binary file: read it with encoding base64");
    const lines = buf.toString("utf8").split("\n");
    const from = (a.offset ?? 1) - 1;
    const to = a.limit ? from + a.limit : lines.length;
    return { content: lines.slice(from, to).join("\n"), sha256: sha256(buf), size: st.size, totalLines: lines.length };
  }

  private async currentHash(real: string) {
    try {
      return sha256(await readFile(real));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  private async atomicWrite(real: string, data: Buffer) {
    await mkdir(dirname(real), { recursive: true });
    const tmp = `${real}.autopilot-${randomUUID()}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, real);
  }

  private async op_write_file(a: any): Promise<OpResult<"write_file">> {
    const real = this.checkPath(a.path);
    if (a.expectedSha256 !== undefined) {
      const now = await this.currentHash(real);
      if (a.expectedSha256 === null && now !== null) throw new Error("the file already exists: read it before writing it");
      if (a.expectedSha256 !== null && now !== a.expectedSha256) throw new Error("the file changed since it was read: read it again");
    }
    const data = Buffer.from(a.content, a.encoding);
    await this.atomicWrite(real, data);
    return { sha256: sha256(data), size: data.length };
  }

  private async op_edit_file(a: any): Promise<OpResult<"edit_file">> {
    const real = this.checkPath(a.path);
    this.checkReadable(real);
    const buf = await readFile(real);
    if (a.expectedSha256 && sha256(buf) !== a.expectedSha256) throw new Error("the file changed since it was read: read it again");
    const text = buf.toString("utf8");
    const count = text.split(a.oldString).length - 1;
    if (count === 0) throw new Error("old_string not found in the file");
    if (count > 1 && !a.replaceAll) throw new Error(`old_string found ${count} times: give more context or use replace_all`);
    const next = a.replaceAll ? text.split(a.oldString).join(a.newString) : text.replace(a.oldString, () => a.newString);
    const data = Buffer.from(next, "utf8");
    await this.atomicWrite(real, data);
    return { sha256: sha256(data), replacements: a.replaceAll ? count : 1 };
  }

  private async op_glob(a: any): Promise<OpResult<"glob">> {
    const base = this.checkPath(a.path);
    const found: { f: string; m: number }[] = [];
    const skip = (p: string) => /(^|[\\/])(\.git|node_modules|\.autopilot)([\\/]|$)/.test(p);
    for await (const rel of glob(a.pattern, { cwd: base, exclude: (p: string) => skip(p) })) {
      if (skip(String(rel))) continue;
      const full = join(base, String(rel));
      const st = await lstat(full).catch(() => null);
      if (st?.isFile()) found.push({ f: full, m: st.mtimeMs });
      if (found.length > a.limit * 5) break;
    }
    found.sort((x, y) => y.m - x.m);
    return { files: found.slice(0, a.limit).map((x) => x.f), truncated: found.length > a.limit };
  }

  private async op_grep(a: any): Promise<OpResult<"grep">> {
    const base = this.checkPath(a.path);
    const denyGlobs = (this.config.denyRead ?? DEFAULT_DENY_READ).flatMap((g) => ["-g", `!${g}`]);
    if (RG) {
      const args = ["--no-heading", "--color", "never", "--max-columns", "500", "-g", "!.autopilot", ...denyGlobs];
      if (a.ignoreCase) args.push("-i");
      if (a.glob) args.push("-g", a.glob);
      if (a.mode === "files") args.push("-l");
      if (a.mode === "count") args.push("-c");
      if (a.mode === "content") args.push("-n", ...(a.context ? ["-C", String(a.context)] : []));
      args.push("-e", a.pattern, base);
      const r = spawnSync("rg", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
      if (r.status === 2) throw new Error((r.stderr || "grep failed").slice(0, 2000));
      const lines = (r.stdout ?? "").split("\n").filter(Boolean);
      return { output: lines.slice(0, a.limit).join("\n"), truncated: lines.length > a.limit };
    }
    // Without ripgrep: a plain walk, enough for small projects.
    const re = new RegExp(a.pattern, a.ignoreCase ? "i" : "");
    const fileRe = a.glob ? globToRegex(a.glob) : null;
    const out: string[] = [];
    for await (const rel of glob("**/*", { cwd: base, exclude: (p: string) => /(^|[\\/])(\.git|node_modules|\.autopilot)$/.test(p) })) {
      const full = join(base, String(rel));
      const name = basename(full);
      if (this.deny.some((r) => r.test(name)) || (fileRe && !fileRe.test(name))) continue;
      const st = await lstat(full).catch(() => null);
      if (!st?.isFile() || st.size > 5 * 1024 * 1024) continue;
      const buf = await readFile(full);
      if (buf.subarray(0, 8000).includes(0)) continue;
      const lines = buf.toString("utf8").split("\n");
      const hits = lines.flatMap((l, i) => (re.test(l) ? [`${full}:${i + 1}:${l.slice(0, 500)}`] : []));
      if (!hits.length) continue;
      if (a.mode === "files") out.push(full);
      else if (a.mode === "count") out.push(`${full}:${hits.length}`);
      else out.push(...hits);
      if (out.length > a.limit) break;
    }
    return { output: out.slice(0, a.limit).join("\n"), truncated: out.length > a.limit };
  }

  private async op_stat(a: any): Promise<OpResult<"stat">> {
    const real = this.checkPath(a.path);
    const st = await stat(real).catch(() => null);
    if (!st) return { exists: false };
    return { exists: true, type: st.isFile() ? "file" : st.isDirectory() ? "dir" : "other", size: st.size, mtimeMs: st.mtimeMs };
  }

  private async op_mkdir(a: any): Promise<OpResult<"mkdir">> {
    await mkdir(this.checkPath(a.path), { recursive: true });
    return {};
  }

  private async op_remove(a: any): Promise<OpResult<"remove">> {
    const real = this.checkPath(a.path);
    if (this.roots.includes(real)) throw new Denied("an allowed folder itself cannot be removed");
    await rm(real, { recursive: a.recursive, force: true });
    return {};
  }

  private async op_workspace(a: any): Promise<OpResult<"workspace">> {
    const root = this.roots[0];
    if (!root) throw new Denied("no allowed folder configured on this machine (run: autopilot-agent allow <dir>)");
    const dir = join(root, a.projectKey);
    mkdirSync(dir, { recursive: true });
    const real = realpathSync(dir);
    if (!isInside(root, real)) throw new Denied("workspace escapes the allowed folder");
    return { path: real, platform: platform(), shell: SHELL, sandbox: this.sandboxMode() };
  }

  private async op_deploy(a: any, ctx: OpContext): Promise<OpResult<"deploy">> {
    const target = this.config.deploy?.[a.projectKey];
    if (!target) {
      return { deployed: false, skipped: true, rolledBack: false, log: `Nenhum deploy configurado nesta máquina para ${a.projectKey} (autopilot-agent deploy ${a.projectKey} --command ...).` };
    }
    const ws = (await this.op_workspace({ projectKey: a.projectKey })).path;
    return deploy(ws, target, a, ctx.signal);
  }
}
