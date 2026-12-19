/**
 * The project's folder on its agent. Each project has a folder of its own:
 * never the agent's shared folder itself, never another project's folder,
 * and never inside or around one (both would mix two projects' files and git).
 */

/** Same spelling for the same folder: forward slashes, no "." parts, no trailing slash. */
export function normalizeFolder(p: string): string {
  const abs = isAbsoluteFolder(p.trim().replace(/\\/g, "/"));
  const drive = /^[A-Za-z]:/.exec(p.trim())?.[0] ?? "";
  const parts = p
    .trim()
    .replace(/\\/g, "/")
    .slice(drive.length)
    .split("/")
    .filter((s) => s && s !== ".");
  const body = parts.join("/");
  return abs ? `${drive}/${body}` : body;
}

export const isAbsoluteFolder = (p: string) => /^(\/|[A-Za-z]:[\\/])/.test(p);

/** The folder as an absolute path, when the agent's shared folder is known; else as typed (relative to it). */
function absolute(p: string | null, root: string | null): string {
  const n = normalizeFolder(p ?? "");
  if (isAbsoluteFolder(n) || !root) return n;
  const r = normalizeFolder(root);
  return n ? `${r === "/" ? "" : r}/${n}` : r;
}

const inside = (parent: string, child: string) => {
  const a = parent.toLowerCase(), b = child.toLowerCase();
  return b.startsWith(a.endsWith("/") ? a : `${a}/`);
};

export type FolderConflict = { reason: "root" } | { reason: "same" | "inside" | "contains"; project: string };

/**
 * Why `path` cannot be the project's folder on this agent, or null when it can.
 * `root` is the agent's shared folder when the agent told it (it is online); without it,
 * relative paths are still compared with each other. Folders are compared ignoring case,
 * as macOS and Windows do.
 */
export function folderConflict(path: string, root: string | null, others: { name: string; path: string | null }[]): FolderConflict | null {
  const mine = absolute(path, root);
  if (!normalizeFolder(path) || (root && mine.toLowerCase() === normalizeFolder(root).toLowerCase()) || mine === "/" || /^[A-Za-z]:\/?$/.test(mine)) {
    return { reason: "root" };
  }
  const comparable = (o: string) => root || isAbsoluteFolder(o) === isAbsoluteFolder(mine);
  for (const o of others) {
    const theirs = absolute(o.path, root);
    if (!comparable(theirs) && theirs) continue;
    // A project with no folder of its own uses the whole shared folder: every folder is inside it.
    if (!theirs || theirs.toLowerCase() === mine.toLowerCase()) return { reason: theirs ? "same" : "inside", project: o.name };
    if (inside(theirs, mine)) return { reason: "inside", project: o.name };
    if (inside(mine, theirs)) return { reason: "contains", project: o.name };
  }
  return null;
}

export function conflictMessage(c: FolderConflict): string {
  switch (c.reason) {
    case "root":
      return "escolha uma pasta só deste projeto: a pasta liberada no agente não pode ser usada inteira";
    case "same":
      return `a pasta já é do projeto ${c.project}`;
    case "inside":
      return `a pasta está dentro da pasta do projeto ${c.project}`;
    case "contains":
      return `a pasta contém a pasta do projeto ${c.project}`;
  }
}

/** Why a project with an agent but no folder of its own does not start or run steps. */
export const NO_FOLDER = "O projeto não tem pasta própria no agente. Escolha a pasta e continue.";
