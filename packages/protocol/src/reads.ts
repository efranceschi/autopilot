/**
 * Commands that only look: they change nothing, on the machine or outside it.
 * A step that does not run commands may still run these without asking. It is
 * a short list on purpose: a command not known here is not a read, and neither
 * is one that writes a file, runs another program or opens a secret.
 */
import { commandRisk, parseShell } from "./risk.js";

const any = () => true;
const without =
  (...flags: string[]) =>
  (args: string[]) =>
    !args.some((a) => flags.some((f) => a === f || (f.startsWith("--") && a.startsWith(`${f}=`)) || (/^-[a-zA-Z]$/.test(f) && /^-[a-zA-Z]+$/.test(a) && a.includes(f[1]!))));
const plain = (args: string[]) => args.filter((a) => !a.startsWith("-"));

const GIT: Record<string, (args: string[]) => boolean> = {
  ...Object.fromEntries("status log diff show ls-files ls-tree rev-parse rev-list blame describe cat-file merge-base show-ref for-each-ref shortlog name-rev check-ignore count-objects".split(" ").map((k) => [k, without("--output", "--ext-diff", "--textconv", "--filters")])),
  grep: without("-O", "--open-files-in-pager"),
  remote: any, // the writing ones are risky already
  branch: (a) => plain(a).length === 0 && without("-d", "-D", "-m", "-M", "-c", "-C", "-u", "-f", "--delete", "--move", "--copy", "--edit-description", "--unset-upstream", "--set-upstream-to")(a),
  tag: (a) => a.length === 0 || ((a.includes("-l") || a.includes("--list")) && without("-d", "--delete", "-f", "--force")(a)),
  stash: (a) => a[0] === "list" || a[0] === "show",
  worktree: (a) => a[0] === "list",
  reflog: (a) => !["expire", "delete"].includes(a[0] ?? ""),
  config: (a) => a.some((x) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(x)) || ["get", "list"].includes(a[0] ?? ""),
};

const READS: Record<string, (args: string[]) => boolean> = {
  ...Object.fromEntries(
    "cat head tail wc ls grep egrep fgrep nl stat file du df echo printf true false test [ basename dirname realpath readlink id whoami hostname uname which type pwd cd cmp comm cut tr diff md5sum sha1sum sha256sum shasum tree".split(" ").map((k) => [k, any]),
  ),
  tree: without("-o"),
  diff: without("--output"),
  sort: without("-o", "--output", "--compress-program"),
  uniq: (a) => plain(a).length < 2,
  date: without("-s", "--set"),
  rg: without("--pre", "--hostname-bin"),
  find: (a) => !a.some((x) => /^-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls|fprint0)$/.test(x)),
  sed: (a) => a.includes("-n") && /^[\d,$p;! ]+$/.test(plain(a)[0] ?? "") && !a.some((x) => /^-[^-]*[ief]/.test(x) || /^--(in-place|expression|file)/.test(x)),
  git: (a) => {
    let i = 0;
    while (a[i] === "-C" || a[i] === "--no-pager") i += a[i] === "-C" ? 2 : 1;
    const check = Object.hasOwn(GIT, a[i] ?? "") ? GIT[a[i]!] : undefined;
    return check !== undefined && check(a.slice(i + 1));
  },
  sudo: any, // only the asking ones get here: the others are risky
};

/** The programs a command line runs, in order; null when it cannot be read. */
export function programs(cmd: string): string[] | null {
  return parseShell(cmd)?.flatMap((p) => p.map((w) => (w[0] ?? "").split("/").pop()!)) ?? null;
}

/** Names of files that hold secrets (as the machine refuses to read them). */
const SECRET = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\.netrc|\.pgpass|\.npmrc|\.pypirc|credentials(\.json)?|secrets?(\.[^/]*)?)$|(^|\/)(\.ssh|\.aws|\.gnupg|\.kube)(\/|$)/i;
const EXAMPLE = /\.(example|sample|template|dist)$/i;

/** The command only looks at things. */
export function isReadOnlyCommand(cmd: string): boolean {
  if (/<</.test(cmd) || commandRisk(cmd)) return false;
  const writes: string[] = [];
  const parsed = parseShell(cmd, 0, writes);
  if (!parsed?.length || writes.some((w) => w !== "/dev/null")) return false;
  return parsed.every((pipeline) =>
    pipeline.every((words) => {
      const w = words[0] === "command" && (words[1] === "-v" || words[1] === "-V") ? ["which"] : words;
      const [name, ...args] = w;
      const check = Object.hasOwn(READS, name!) ? READS[name!] : undefined;
      return check !== undefined && check(args) && !args.some((a) => SECRET.test(a) && !EXAMPLE.test(a));
    }),
  );
}
