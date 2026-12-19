/**
 * The project's files for the file viewer: the person's folder,
 * the code of a release still being built (its branch, read with git), and the
 * copy of a task in progress (its worktree). Everything goes through the
 * project's agent, so the machine's own policy decides: only the allowed
 * folders, and files named like secrets are listed but never read. Only files
 * in the project's folder can be saved from the page, by who manages the project.
 */
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { projectAccess, type Req } from "./projects.js";
import { MachineError } from "../runner/machine.js";
import { offlineMessage, projectRemote } from "../runner/workspace.js";
import { EMPTY_TREE, GitError, folderChanges, git, resolveBase, taskStart, withLock, worktreeDir } from "../runner/git.js";
import { audit } from "../steps-repo.js";
import { MAX_DIFF } from "@auto-pilot/protocol";

type Params = { Params: { projectId: string }; Querystring: Record<string, string | undefined> };

/** Largest file the viewer shows. */
export const MAX_VIEW_BYTES = 1024 * 1024;
/** Files a search by name lists at most. */
const FILE_HITS = 100;
const OPEN_RELEASE = ["building", "reviewing", "awaiting_approval", "finalizing"];

const RelPath = z
  .string()
  .max(4096)
  .default("")
  .refine((p) => p === "" || (!p.startsWith("/") && !p.includes("\\") && p.split("/").every((x) => x && x !== "." && x !== "..")));
const SourceId = z.string().regex(/^(folder|task:T-[0-9]{3,7}|release:[0-9]{1,6})$/).default("folder");

export interface FileSource {
  id: string;
  kind: "folder" | "release" | "task";
  label: string;
}

class FilesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A machine's refusal or failure in words for the page. */
function explain(e: unknown): FilesError {
  if (e instanceof FilesError) return e;
  if (e instanceof MachineError) {
    if (/unknown operation/i.test(e.message)) return new FilesError(409, "Atualize o agente deste projeto para ver os arquivos.");
    if (e.denied) return new FilesError(403, "A máquina do agente não deixa abrir este arquivo.");
    if (/no such file|not exist|cannot find|not a valid object|does not exist|exists on disk, but not in/i.test(e.message)) return new FilesError(404, "Não existe mais.");
    if (e.message === "cancelled") return new FilesError(504, "O agente não respondeu.");
    return new FilesError(502, `O agente não conseguiu ler: ${e.message.slice(0, 300)}`);
  }
  throw e;
}

export function registerFileRoutes({ app, db, relay }: AppContext) {
  const P = "/api/projects/:projectId/files";

  const guard = async (req: Req, reply: FastifyReply, action: "view" | "manage_project" = "view") => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, action);
  };

  const remoteOf = async (projectId: string) => {
    const r = await projectRemote(db, relay, projectId, AbortSignal.timeout(60_000)).catch((e) => {
      throw explain(e);
    });
    if ("offline" in r) throw new FilesError(409, offlineMessage(r));
    return r;
  };
  type Remote = Awaited<ReturnType<typeof remoteOf>>;

  /** The open releases and the tasks with a copy on the machine now. */
  const listSources = async (projectId: string, remote: Remote) => {
    let copies: string[] = [];
    try {
      const wt = await remote.machine.call("list_dir", { path: remote.path.join(remote.cwd, ".autopilot", "worktrees") });
      copies = wt.entries.filter((e) => e.type === "dir").map((e) => e.name);
    } catch (e) {
      const err = explain(e);
      if (err.status === 409) throw err; // an agent without the viewer
    }
    const { releases, tasks } = await db.tx(projectId, async (c) => ({
      releases: (
        await c.query<{ seq: number; title: string }>(
          "SELECT seq, title FROM releases WHERE project_id = $1 AND status = ANY($2) AND main_commit IS NULL ORDER BY seq",
          [projectId, OPEN_RELEASE],
        )
      ).rows,
      tasks: (
        await c.query<{ key: string; title: string; seq: number | null }>(
          `SELECT t.key, t.title, r.seq FROM tasks t JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
            WHERE t.project_id = $1 AND t.key = ANY($2) ORDER BY t.key`,
          [projectId, copies],
        )
      ).rows,
    }));
    const sources: FileSource[] = [
      { id: "folder", kind: "folder", label: "Pasta do projeto" },
      ...releases.map((r) => ({ id: `release:${r.seq}`, kind: "release" as const, label: `Release ${r.seq} em construção` })),
      ...tasks.map((t) => ({ id: `task:${t.key}`, kind: "task" as const, label: `${t.key} · ${t.title}` })),
    ];
    return { sources, releaseOf: new Map(tasks.map((t) => [t.key, t.seq])) };
  };

  /** Where a source's files are: a folder on the machine, or a ref of the repository. */
  const locate = async (projectId: string, remote: Remote, source: string) => {
    if (source === "folder") return { dir: remote.cwd };
    if (source.startsWith("task:")) {
      const dir = worktreeDir(remote, remote.cwd, source.slice(5));
      const st = await remote.machine.call("stat", { path: dir }).catch((e) => {
        throw explain(e);
      });
      if (!st.exists) throw new FilesError(404, "A cópia desta tarefa não existe mais.");
      return { dir };
    }
    const seq = Number(source.slice(8));
    const open = await db.tx(projectId, async (c) =>
      (await c.query("SELECT 1 FROM releases WHERE project_id = $1 AND seq = $2 AND status = ANY($3) AND main_commit IS NULL", [projectId, seq, OPEN_RELEASE])).rowCount,
    );
    if (!open) throw new FilesError(404, "Esta release não está mais em construção.");
    return { dir: remote.cwd, ref: `release/R${seq}` };
  };

  const handle = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (e) {
      const err = explain(e);
      return reply.code(err.status).send({ error: err.message });
    }
  };

  /** What can be browsed, and the best one for a task or a release (`prefer`). */
  app.get<Params>(`${P}/sources`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const prefer = z.string().max(40).optional().safeParse(req.query.prefer);
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const { sources, releaseOf } = await listSources(req.params.projectId, remote);
      const has = (id: string) => sources.some((s) => s.id === id);
      let selected = "folder";
      const want = prefer.success ? prefer.data : undefined;
      if (want && has(want)) selected = want;
      else if (want?.startsWith("task:")) {
        // A finished task's copy is gone: its code is in its release while that is open.
        const seq =
          releaseOf.get(want.slice(5)) ??
          (await db.tx(req.params.projectId, async (c) =>
            (
              await c.query<{ seq: number }>(
                "SELECT r.seq FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id WHERE t.project_id = $1 AND t.key = $2",
                [req.params.projectId, want.slice(5)],
              )
            ).rows[0]?.seq,
          ));
        if (seq && has(`release:${seq}`)) selected = `release:${seq}`;
      }
      return { sources, selected };
    });
  });

  /** One folder's entries. */
  app.get<Params>(P, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const source = SourceId.safeParse(req.query.source);
    const path = RelPath.safeParse(req.query.path);
    if (!source.success || !path.success) return reply.code(400).send({ error: "caminho inválido" });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const at = await locate(req.params.projectId, remote, source.data);
      const r = at.ref
        ? await remote.machine.call("list_dir", { path: at.dir, ref: at.ref, sub: path.data })
        : await remote.machine.call("list_dir", { path: path.data ? remote.path.join(at.dir, ...path.data.split("/")) : at.dir });
      return r;
    });
  });

  /** One file, as text. Large, binary and secret files come back as a flag, not content. */
  app.get<Params>(`${P}/content`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const source = SourceId.safeParse(req.query.source);
    const path = RelPath.safeParse(req.query.path);
    if (!source.success || !path.success || !path.data) return reply.code(400).send({ error: "caminho inválido" });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const at = await locate(req.params.projectId, remote, source.data);
      try {
        if (at.ref) {
          const r = await remote.machine.call("read_ref", { path: at.dir, ref: at.ref, sub: path.data, maxBytes: MAX_VIEW_BYTES });
          return { path: path.data, size: r.size, content: r.binary || r.tooLarge ? undefined : r.content, binary: r.binary, tooLarge: r.tooLarge };
        }
        const file = remote.path.join(at.dir, ...path.data.split("/"));
        const st = await remote.machine.call("stat", { path: file });
        if (!st.exists || st.type !== "file") throw new FilesError(404, "Não existe mais.");
        if ((st.size ?? 0) > MAX_VIEW_BYTES) return { path: path.data, size: st.size, tooLarge: true };
        const r = await remote.machine.call("read_file", { path: file, maxBytes: MAX_VIEW_BYTES });
        // The hash lets the page save only over the version it showed.
        return { path: path.data, size: r.size, content: r.content, sha256: source.data === "folder" ? r.sha256 : undefined };
      } catch (e) {
        if (e instanceof MachineError && /binary file/i.test(e.message)) return { path: path.data, binary: true };
        if (e instanceof MachineError && /too large/i.test(e.message)) return { path: path.data, tooLarge: true };
        if (e instanceof MachineError && e.denied && !/outside/i.test(e.message)) return { path: path.data, denied: true };
        throw e;
      }
    });
  });

  /**
   * Saves a file of the project's folder, edited on the page. `sha256`: the hash of the version
   * the page opened; if the file changed since (an agent, another person), nothing is written.
   */
  app.put<Params>(`${P}/content`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const body = z
      .object({ path: RelPath, content: z.string().max(MAX_VIEW_BYTES), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
      .safeParse(req.body);
    if (!body.success || !body.data.path) return reply.code(400).send({ error: "pedido inválido" });
    const { path, content, sha256 } = body.data;
    if (Buffer.byteLength(content) > MAX_VIEW_BYTES) return reply.code(413).send({ error: "Arquivo grande demais para salvar daqui." });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const file = remote.path.join(remote.cwd, ...path.split("/"));
      // Not while git is changing the folder (pull, merge, a task being integrated).
      const r = await withLock(remote, remote.cwd, () => remote.machine.call("write_file", { path: file, content, expectedSha256: sha256 })).catch((e) => {
        if (e instanceof MachineError && /changed since it was read/i.test(e.message))
          throw new FilesError(409, "O arquivo mudou desde que você abriu. Abra de novo para ver a versão atual.");
        if (e instanceof MachineError && e.denied) throw new FilesError(403, "A máquina do agente não deixa gravar este arquivo.");
        throw e;
      });
      await db.tx(req.params.projectId, (c) => audit(c, req.params.projectId, "files.write", { userId: req.user!.id, target: req.params.projectId, detail: { path, size: r.size } }));
      return { path, size: r.size, sha256: r.sha256 };
    });
  });

  /**
   * What changed in a source, file by file, with the diff (`path`: one file). The project's folder:
   * its work not yet committed; a task's copy: what the task changed so far, saved or not; a
   * release: its branch against the base branch.
   */
  app.get<Params>(`${P}/changes`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const source = SourceId.safeParse(req.query.source);
    const path = RelPath.safeParse(req.query.path);
    if (!source.success || !path.success) return reply.code(400).send({ error: "caminho inválido" });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const at = await locate(req.params.projectId, remote, source.data);
      const only = path.data || undefined;
      try {
        if (at.ref) {
          const baseBranch = await db.tx(req.params.projectId, async (c) =>
            (await c.query("SELECT settings->>'baseBranch' AS b FROM projects WHERE id = $1", [req.params.projectId])).rows[0]?.b as string | undefined,
          );
          const base = await resolveBase(remote, remote.cwd, baseBranch || undefined);
          return await folderChanges(remote, at.dir, `${base}...${at.ref}`, { live: false, max: MAX_DIFF, only });
        }
        let base: string;
        if (source.data.startsWith("task:")) {
          const seq = await db.tx(req.params.projectId, async (c) =>
            (
              await c.query<{ seq: number }>(
                "SELECT r.seq FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id WHERE t.project_id = $1 AND t.key = $2",
                [req.params.projectId, source.data.slice(5)],
              )
            ).rows[0]?.seq,
          );
          base = await taskStart(remote, at.dir, seq);
        } else base = (await git(remote, at.dir, "rev-parse", "--verify", "-q", "HEAD").catch(() => null)) ?? EMPTY_TREE;
        return await folderChanges(remote, at.dir, base, { live: true, max: MAX_DIFF, only });
      } catch (e) {
        if (e instanceof GitError) throw new FilesError(409, "Esta pasta não é um repositório git.");
        throw e;
      }
    });
  });

  /**
   * Files whose name has the text (any case), anywhere in the project: folders with thousands of
   * entries show only the first ones. Works where the files are on the machine (the project's
   * folder and a task's copy), not on a release's branch.
   */
  app.get<Params>(`${P}/search`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = z.string().trim().min(1).max(100).safeParse(req.query.q);
    const source = SourceId.safeParse(req.query.source);
    if (!q.success || !source.success) return reply.code(400).send({ error: "busca inválida" });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const at = await locate(req.params.projectId, remote, source.data);
      if (at.ref) throw new FilesError(400, "A busca por nome funciona na pasta do projeto e nas cópias das tarefas.");
      // Each letter as [aA]; glob's own symbols are taken out of the text.
      const text = q.data.replace(/[*?[\]{}\\!]/g, "");
      if (!text) return { files: [], truncated: false };
      const anyCase = [...text].map((ch) => (ch.toLowerCase() !== ch.toUpperCase() ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch)).join("");
      const r = await remote.machine.call("glob", { path: at.dir, pattern: `**/*${anyCase}*`, limit: FILE_HITS, skipHidden: true });
      const prefix = at.dir.endsWith(remote.path.sep) ? at.dir : at.dir + remote.path.sep;
      const files = r.files.map((f) => (f.startsWith(prefix) ? f.slice(prefix.length) : f).split(remote.path.sep).join("/")).sort();
      return { files, truncated: r.truncated };
    });
  });

  /**
   * Where an id like BL-02 is defined in the project's files: the line that
   * names it as a heading, list item or table row first, Markdown files first.
   */
  app.get<Params>(`${P}/find`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const ref = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-[0-9]{1,6}$/).safeParse(req.query.ref);
    const source = SourceId.safeParse(req.query.source);
    if (!ref.success || !source.success) return reply.code(400).send({ error: "referência inválida" });
    return handle(reply, async () => {
      const remote = await remoteOf(req.params.projectId);
      const at = await locate(req.params.projectId, remote, source.data);
      const pattern = `\\b${ref.data}\\b`;
      let lines: string[];
      if (at.ref) {
        lines = (await remote.machine.call("grep_ref", { path: at.dir, ref: at.ref, pattern, limit: 200 })).output.split("\n");
      } else {
        const out = (await remote.machine.call("grep", { path: at.dir, pattern, mode: "content", limit: 200 })).output;
        const prefix = at.dir.endsWith(remote.path.sep) ? at.dir : at.dir + remote.path.sep;
        lines = out.split("\n").map((l) => (l.startsWith(prefix) ? l.slice(prefix.length).split(remote.path.sep).join("/") : l));
      }
      const best = bestDefinition(lines, ref.data);
      if (!best) throw new FilesError(404, `${ref.data} não aparece nos arquivos do projeto.`);
      return { source: source.data, ...best };
    });
  });
}

/** Of grep lines "path:line:text", the one most likely to define `ref`. */
export function bestDefinition(lines: string[], ref: string) {
  const defines = new RegExp(`^\\s*(#{1,6}\\s*|[-*+]\\s+(\\[.\\]\\s*)?|\\|\\s*|\\d+\\.\\s+)?(\\*\\*|\`)?${ref}\\b`);
  let best: { path: string; line: number; score: number } | null = null;
  for (const l of lines) {
    const m = /^(.+?):(\d+):(.*)$/.exec(l);
    if (!m) continue;
    const [, path, n, text] = m;
    const score = (defines.test(text!) ? 4 : 0) + (/\.(md|markdown|txt)$/i.test(path!) ? 2 : 0) + (/(^|\/)docs\//.test(path!) ? 1 : 0);
    if (!best || score > best.score) best = { path: path!, line: Number(n), score };
  }
  return best && { path: best.path, line: best.line };
}
