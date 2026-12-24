/**
 * Which commands never run without a person, and why. The command is read the
 * way the shell reads it: only command words count, not text in quotes, in a
 * grep pattern or in a file being written. So `grep "sudo" README.md` is safe
 * and `bash -c "sudo x"` is not. A command that cannot be read (an unclosed
 * quote) falls back to a plain text search. The machine's agent applies the
 * same rules (apps/agent/internal/agent/risk.go); both run the cases in
 * packages/protocol/test/risk-cases.json.
 */
import { withoutWrittenText } from "./tools.js";

export interface CommandRisk {
  /** Stable id of the rule. */
  id: string;
  /** What can happen, for the person who decides. */
  title: string;
  /** The part of the command that triggered it. */
  command: string;
  /** How bad it can get: high = can destroy the machine or run code from the internet; medium = reaches outside. */
  level: "high" | "medium";
}

const TITLES: Record<string, string> = {
  sudo: "Roda como administrador da máquina",
  git_push: "Envia código para o repositório remoto",
  git_remote: "Muda o repositório remoto",
  rm_root: "Apaga a pasta pessoal ou o sistema inteiro",
  curl_sh: "Baixa um script da internet e o executa",
  remote_shell: "Conecta em outra máquina",
  chmod_777: "Libera acesso total a todos os arquivos",
  docker_publish: "Publica uma imagem ou faz login no Docker",
  npm_publish: "Publica um pacote no npm",
  mkfs: "Formata um disco",
  dd: "Escreve direto num disco",
  rm_outside: "Apaga uma pasta fora do projeto",
  docker_data: "Apaga dados do Docker",
  infra: "Altera a infraestrutura",
  forge_write: "Altera o GitHub ou o GitLab",
  pkg_publish: "Publica um pacote",
  http_write: "Envia dados para outro servidor",
  cron: "Altera as tarefas agendadas da máquina",
  service: "Altera um serviço da máquina",
  git_global: "Altera a configuração global do git",
};

/** Rules whose worst case cannot be undone on the machine. The others reach outside it (remote, registry). */
const HIGH = new Set(["sudo", "rm_root", "curl_sh", "chmod_777", "mkfs", "dd", "docker_data", "infra"]);
const levelOf = (id: string): CommandRisk["level"] => (HIGH.has(id) ? "high" : "medium");

const FALLBACK: [string, RegExp][] = [
  ["sudo", /\b(sudo|doas)\b/],
  ["git_push", /\bgit\s+push\b/],
  ["git_remote", /\bgit\s+remote\s+(add|set-url|set-head|set-branches|remove|rm|rename|prune|update)\b/],
  ["rm_root", /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)/i],
  ["curl_sh", /\b(curl|wget)\b[^|]*\|\s*(ba|z|da)?sh\b/],
  ["remote_shell", /\b(ssh|scp|rsync)\b/],
  ["chmod_777", /\bchmod\s+-R\s+777\b/],
  ["docker_publish", /\bdocker\s+(push|login)\b/],
  ["npm_publish", /\bnpm\s+publish\b/],
  ["mkfs", /\bmkfs\b/],
  ["dd", /\bdd\s+if=/],
];

const risk = (id: string, words: string[]): CommandRisk => ({ id, title: TITLES[id]!, command: words.join(" ").slice(0, 300), level: levelOf(id) });

export function isRiskyCommand(cmd: string) {
  return commandRisk(cmd) !== null;
}

/**
 * Why a command needs a person, by what it does: only what leaves the project
 * or cannot be undone. Looking (git remote -v, sudo -n true, git push
 * --dry-run) never does. `inside` are the folders it may delete in.
 */
export function commandRisk(cmd: string, inside: readonly string[] = []): CommandRisk | null {
  const code = withoutWrittenText(cmd);
  const parsed = parseShell(code, 0);
  if (!parsed) {
    for (const [id, re] of FALLBACK) {
      const m = re.exec(code);
      if (m) return { id, title: TITLES[id]!, command: m[0], level: levelOf(id) };
    }
    return null;
  }
  for (const pipeline of parsed) {
    for (let i = 0; i < pipeline.length; i++) {
      const found = wordsRisk(pipeline[i]!, 0, inside);
      if (found) return found;
      const name = commandName(pipeline[i]!);
      if (i > 0 && SHELLS.has(name ?? "")) {
        const prev = commandName(pipeline[i - 1]!);
        if (prev === "curl" || prev === "wget") return risk("curl_sh", [...pipeline[i - 1]!, "|", ...pipeline[i]!]);
      }
    }
  }
  return null;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["env", "nohup", "time", "command", "exec", "nice", "xargs", "timeout", "stdbuf", "setsid"]);

/** The words of one simple command without assignments and wrappers (env, nohup, xargs…). */
function strip(words: string[]): string[] {
  let w = words;
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w = w.slice(1);
    const name = w.length ? base(w[0]!) : "";
    if (!WRAPPERS.has(name)) return w;
    // `command -v sudo` only asks where a program is.
    if (name === "command" && (w[1] === "-v" || w[1] === "-V")) return [];
    w = w.slice(1);
    // Their own options and, for timeout, the duration.
    while (w.length && (w[0]!.startsWith("-") || (name === "timeout" && /^\d/.test(w[0]!)))) w = w.slice(1);
  }
}

const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);

function commandName(words: string[]) {
  const w = strip(words);
  return w.length ? base(w[0]!) : null;
}

/** git's own command and what follows it, past git's options (git -C dir push origin). */
function gitWords(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") i++;
    else if (!a.startsWith("-")) return args.slice(i);
  }
  return [];
}

const has = (args: string[], ...any: string[]) => args.some((a) => any.includes(a));
const plain = (args: string[]) => args.filter((a) => !a.startsWith("-"));

function gitRisk(args: string[]): string | null {
  const [sub, ...rest] = gitWords(args);
  if (sub === "push") return has(rest, "--dry-run", "-n") ? null : "git_push";
  if (sub === "remote") {
    const what = plain(rest)[0];
    return what === undefined || what === "show" || what === "get-url" ? null : "git_remote";
  }
  if (sub === "config" && has(rest, "--global", "--system")) {
    const reads = has(rest, "--get", "--get-all", "--get-regexp", "--list", "-l") || ["get", "list"].includes(plain(rest)[0] ?? "") || plain(rest).length < 2;
    return reads && !has(rest, "--unset", "--unset-all", "--remove-section", "--rename-section", "--edit", "-e") ? null : "git_global";
  }
  return null;
}

/** sudo that only asks whether it could: `sudo -n true`, `sudo -l`, `sudo -V`. */
function sudoAsks(args: string[]) {
  if (has(args, "-V", "--version", "-l", "--list")) return true;
  return has(args, "-n", "--non-interactive") && (plain(args).length === 0 || (plain(args).length === 1 && plain(args)[0] === "true"));
}

const TEMP = /^(\/tmp|\/private\/tmp|\/var\/tmp|\/var\/folders|\/private\/var\/folders|\$TMPDIR|\$\{TMPDIR\})\/./;
/** An absolute path (or one in the home folder) that is neither temporary nor in the folders given. */
function outside(p: string, inside: readonly string[]) {
  if (/^(~|\$HOME|\$\{HOME\})\//.test(p)) return true;
  if (!p.startsWith("/")) return false;
  if (/(^|\/)\.\.(\/|$)/.test(p)) return true;
  if (TEMP.test(p)) return false;
  return !inside.some((d) => d !== "" && p.startsWith(`${d.replace(/\/+$/, "")}/`));
}

/** host:path or a remote URL, as scp, sftp and rsync take them. */
const REMOTE_PATH = /^(rsync|sftp|scp|ssh):\/\/|^[^/\s:]+:/;
const LOCAL_HOST = /^https?:\/\/(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|[^/:?#@]+\.(localhost|test))([/:?#]|$)/i;
const DATA_FLAG = /^(-d.*|--data.*|--json(=.*)?|-F.*|--form.*|-T.*|--upload-file(=.*)?|--post-.*|--body-.*)$/;
const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i;

function httpWrites(args: string[]) {
  if (!args.some((a) => /^https?:\/\//i.test(a) && !LOCAL_HOST.test(a))) return false;
  if (has(args, "-G", "--get")) return false;
  return args.some(
    (a, i) =>
      DATA_FLAG.test(a) ||
      (/^(-X|--request|--method)$/.test(a) && WRITE_METHOD.test(args[i + 1] ?? "")) ||
      WRITE_METHOD.test(/^(?:-X|--request=|--method=)(.+)$/.exec(a)?.[1] ?? ""),
  );
}

const FORGE_WRITES = new Set("merge close create comment note delete edit update review reopen upload publish sync fork archive unarchive rename transfer lock unlock pin unpin ready approve revoke rebase run rerun cancel retry trigger enable disable set remove add import".split(" "));
/** gh and glab: the ones that change something on the site. */
function forgeWrites(args: string[]) {
  if (args[0] === "api") {
    const m = args.findIndex((a) => a === "-X" || a === "--method");
    const method = m >= 0 ? (args[m + 1] ?? "") : (args.map((a) => /^(?:-X|--method=)(.+)$/.exec(a)?.[1]).find(Boolean) ?? "");
    if (method) return method.toUpperCase() !== "GET";
    return args.some((a) => /^(-f|-F|--field|--raw-field|--input|--form)(=|$)/.test(a));
  }
  if (has(args, "--help", "-h")) return false;
  const [group, verb] = plain(args);
  return group !== undefined && !["auth", "config", "alias", "extension", "completion"].includes(group) && FORGE_WRITES.has(verb ?? "");
}

function dockerRisk(args: string[]) {
  const w = plain(args);
  if (w[0] === "push" || w[0] === "login" || (w[0] === "image" && w[1] === "push")) return "docker_publish";
  if (args.includes("compose")) return w.includes("down") && has(args, "-v", "--volumes") ? "docker_data" : w.includes("push") ? "docker_publish" : null;
  if (w[0] === "volume" && ["rm", "remove", "prune"].includes(w[1] ?? "")) return "docker_data";
  return w[0] === "system" && w[1] === "prune" ? "docker_data" : null;
}

const INFRA: Record<string, string[]> = {
  __proto__: null as never,
  terraform: ["apply", "destroy", "import", "taint"],
  tofu: ["apply", "destroy", "import", "taint"],
  pulumi: ["up", "destroy"],
  kubectl: ["delete", "apply", "create", "replace", "patch", "scale", "drain", "edit", "set", "rollout"],
  helm: ["install", "upgrade", "uninstall", "delete", "rollback"],
};
const PUBLISH: Record<string, string[]> = {
  __proto__: null as never, twine: ["upload"], cargo: ["publish"], gem: ["push"], poetry: ["publish"], uv: ["publish"], flit: ["publish"], bun: ["publish"] };
const SERVICE_READS = new Set(["status", "show", "cat", "help", "list", "print", "blame", ""]);
const serviceReads = (verb: string) => SERVICE_READS.has(verb) || /^(is-|list-|get-)/.test(verb);

function wordsRisk(words: string[], depth: number, inside: readonly string[]): CommandRisk | null {
  const w = strip(words);
  if (!w.length) return null;
  const name = base(w[0]!);
  const args = w.slice(1);
  switch (name) {
    case "sudo":
    case "doas":
      return sudoAsks(args) ? null : risk("sudo", w);
    case "git": {
      const id = gitRisk(args);
      return id ? risk(id, w) : null;
    }
    case "rm": {
      const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive");
      const target = args.some((a) => a === "/" || a === "/*" || a === "~" || a === "~/" || a === "$HOME" || a === "$HOME/" || a === "${HOME}");
      if (recursive && target) return risk("rm_root", w);
      return recursive && plain(args).some((a) => outside(a, inside)) ? risk("rm_outside", w) : null;
    }
    case "ssh":
    case "sftp":
      return has(args, "-V") ? null : risk("remote_shell", w);
    case "scp":
    case "rsync":
      return plain(args).some((a) => REMOTE_PATH.test(a)) ? risk("remote_shell", w) : null;
    case "chmod":
      return args.some((a) => /^-[a-zA-Z]*R/.test(a)) && args.includes("777") ? risk("chmod_777", w) : null;
    case "docker":
    case "podman": {
      const id = dockerRisk(args);
      return id ? risk(id, w) : null;
    }
    case "docker-compose":
      return plain(args).includes("down") && has(args, "-v", "--volumes") ? risk("docker_data", w) : null;
    case "gh":
    case "glab":
      return forgeWrites(args) ? risk("forge_write", w) : null;
    case "curl":
    case "wget":
      return httpWrites(args) ? risk("http_write", w) : null;
    case "crontab":
      return has(args, "-l") ? null : risk("cron", w);
    case "systemctl":
    case "launchctl":
      return serviceReads(plain(args)[0] ?? "") ? null : risk("service", w);
    case "npm":
    case "pnpm":
    case "yarn":
      return args[0] === "publish" ? risk("npm_publish", w) : null;
    case "dd":
      return args.some((a) => a.startsWith("if=") || a.startsWith("of=")) ? risk("dd", w) : null;
    case "eval":
      return nested(args.join(" "), depth, inside);
    default:
      if (INFRA[name]?.includes(plain(args)[0] ?? "")) return has(args, "--dry-run", "--dry-run=client", "--dry-run=server") ? null : risk("infra", w);
      if (PUBLISH[name]?.includes(plain(args)[0] ?? "")) return has(args, "--dry-run") ? null : risk("pkg_publish", w);
      if (name.startsWith("mkfs")) return risk("mkfs", w);
      if (SHELLS.has(name)) {
        const i = args.indexOf("-c");
        if (i >= 0 && args[i + 1] !== undefined) return nested(args[i + 1]!, depth, inside);
      }
      return null;
  }
}

/** A command inside another (bash -c "...", eval, $(...)): read it too. */
function nested(src: string, depth: number, inside: readonly string[]): CommandRisk | null {
  if (depth > 4) return risk("sudo", [src]); // too deep to read: treat as risky
  const parsed = parseShell(src, depth + 1);
  if (!parsed) {
    for (const [id, re] of FALLBACK) if (re.test(src)) return { id, title: TITLES[id]!, command: src.slice(0, 300), level: levelOf(id) };
    return null;
  }
  for (const pipeline of parsed) {
    for (let i = 0; i < pipeline.length; i++) {
      const found = wordsRisk(pipeline[i]!, depth + 1, inside);
      if (found) return found;
      if (i > 0 && SHELLS.has(commandName(pipeline[i]!) ?? "")) {
        const prev = commandName(pipeline[i - 1]!);
        if (prev === "curl" || prev === "wget") return risk("curl_sh", [...pipeline[i - 1]!, "|", ...pipeline[i]!]);
      }
    }
  }
  return null;
}

/**
 * Splits shell text into pipelines of simple commands (lists of words).
 * Command substitutions ($(…) and backticks) become pipelines of their own.
 * Returns null when the text cannot be read (an unclosed quote or paren).
 */
export function parseShell(src: string, depth = 0, writes?: string[]): string[][][] | null {
  if (depth > 5) return null;
  const pipelines: string[][][] = [];
  let pipeline: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let skipNext = false; // the target of a redirection is not a word of the command
  let writing = false; // that redirection writes (>)
  const extra: string[][][] = [];
  const endWord = () => {
    if (inWord) {
      if (skipNext) {
        skipNext = false;
        if (writing) writes?.push(word);
      } else words.push(word);
    }
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) pipeline.push(words);
    words = [];
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length) pipelines.push(pipeline);
    pipeline = [];
  };
  /** Reads $( … ) starting after "$(", returns the index after ")". */
  const sub = (start: number, close: string): number | null => {
    let level = 1;
    let i = start;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") i += 2;
      else if (c === "'") {
        const j = src.indexOf("'", i + 1);
        if (j < 0) return null;
        i = j + 1;
      } else if (c === '"') {
        i++;
        while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
        if (i >= src.length) return null;
        i++;
      } else {
        if (close === ")" && c === "(") level++;
        if (c === close) level--;
        if (level === 0) {
          const inner = parseShell(src.slice(start, i), depth + 1, writes);
          if (!inner) return null;
          extra.push(...inner);
          return i + 1;
        }
        i++;
      }
    }
    return null;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += src[i + 1] ?? "";
      inWord = true;
      i += 2;
    } else if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return null;
      word += src.slice(i + 1, j);
      inWord = true;
      i = j + 1;
    } else if (c === '"') {
      inWord = true;
      i++;
      for (;;) {
        if (i >= src.length) return null;
        const d = src[i]!;
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\") {
          // Inside double quotes a backslash only escapes these; before anything else it stays.
          const next = src[i + 1] ?? "";
          word += next === "\n" ? "" : /[$`"\\]/.test(next) ? next : d + next;
          i += 2;
        } else if (d === "$" && src[i + 1] === "(") {
          const end = sub(i + 2, ")");
          if (end === null) return null;
          word += src.slice(i, end);
          i = end;
        } else if (d === "`") {
          const end = sub(i + 1, "`");
          if (end === null) return null;
          word += src.slice(i, end);
          i = end;
        } else {
          word += d;
          i++;
        }
      }
    } else if (c === "$" && src[i + 1] === "(") {
      const end = sub(i + 2, ")");
      if (end === null) return null;
      word += src.slice(i, end);
      inWord = true;
      i = end;
    } else if (c === "`") {
      const end = sub(i + 1, "`");
      if (end === null) return null;
      word += src.slice(i, end);
      inWord = true;
      i = end;
    } else if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else if (c === "|") {
      if (src[i + 1] === "|") {
        endPipeline();
        i += 2;
      } else {
        endCommand();
        i += src[i + 1] === "&" ? 2 : 1;
      }
    } else if (c === ";" || c === "\n" || c === "&" || c === "(" || c === ")") {
      if (c === "&" && (src[i + 1] === ">" || (inWord && /^\d$/.test(word)))) {
        // &> or 2>&1: a redirection, not a separator
        endWord();
        i++;
        continue;
      }
      endPipeline();
      i += c === "&" && src[i + 1] === "&" ? 2 : c === ";" && src[i + 1] === ";" ? 2 : 1;
    } else if (c === ">" || c === "<") {
      // A file descriptor right before it (2>) is not a word.
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      endWord();
      writing = c === ">";
      while (src[i] === ">" || src[i] === "<" || src[i] === "&" || src[i] === "|") i++;
      // >&2: the descriptor is the target
      if (/\d/.test(src[i] ?? "") && src[i - 1] === "&") {
        while (/\d/.test(src[i] ?? "")) i++;
      } else {
        skipNext = true;
      }
    } else {
      word += c;
      inWord = true;
      i++;
    }
  }
  endPipeline();
  return [...pipelines, ...extra];
}
