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
  /**
   * Only for calls to other addresses: the sites it reads from, which a person
   * may allow for good. Empty when they can't be told from the command, or
   * when it also sends data.
   */
  sites?: string[];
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
  http_read: "Acessa um endereço fora desta máquina",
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
  return readRisk(withoutWrittenText(cmd), 0, inside);
}

/** A command, or one inside another (bash -c "...", eval): the first risk in it. A read of another address only counts when there is nothing worse. */
function readRisk(src: string, depth: number, inside: readonly string[]): CommandRisk | null {
  if (depth > 4) return risk("sudo", [src]); // too deep to read: treat as risky
  const parsed = parseShell(src, depth);
  if (!parsed) {
    for (const [id, re] of FALLBACK) {
      const m = re.exec(src);
      if (m) return { id, title: TITLES[id]!, command: depth ? src.slice(0, 300) : m[0], level: levelOf(id) };
    }
    if (!/\b(curl|wget)\b/.test(src)) return null;
    const urls = src.match(/https?:\/\/[^\s'"`)<>]+/gi) ?? [];
    return urls.length && urls.every((u) => siteOf(u) === "") ? null : { ...risk("http_read", [urls.find((u) => siteOf(u) !== "") ?? src]), sites: [] };
  }
  const vars = assignments(parsed);
  const reads: CommandRisk[] = [];
  for (const pipeline of parsed) {
    for (let i = 0; i < pipeline.length; i++) {
      const found = wordsRisk(pipeline[i]!, depth, inside, vars);
      if (found && found.id !== "http_read") return found;
      if (i > 0 && SHELLS.has(commandName(pipeline[i]!) ?? "")) {
        const prev = commandName(pipeline[i - 1]!);
        if (prev === "curl" || prev === "wget") return risk("curl_sh", [...pipeline[i - 1]!, "|", ...pipeline[i]!]);
      }
      if (found) reads.push(found);
    }
  }
  if (!reads.length) return null;
  const known = reads.every((r) => r.sites?.length);
  return { ...reads[0]!, sites: known ? [...new Set(reads.flatMap((r) => r.sites!))] : [] };
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Programs that run the command after them, and the shell's own words before one (do curl …). */
const WRAPPERS = new Set("env nohup time command exec nice xargs timeout stdbuf setsid do then else elif if while until ! {".split(" "));
/** Options of the wrappers that take the next word as their value. */
const WRAPPER_VALUES: Record<string, string[]> = { __proto__: null as never, xargs: ["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a"], env: ["-u", "-C"], nice: ["-n"], timeout: ["-s", "-k"], stdbuf: ["-i", "-o", "-e"] };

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
    while (w.length && (w[0]!.startsWith("-") || (name === "timeout" && /^\d/.test(w[0]!)))) w = w.slice(WRAPPER_VALUES[name]?.includes(w[0]!) ? 2 : 1);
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
const LOCAL_SITE = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|[a-z0-9._-]+\.(localhost|test))$/;
/** Where an address goes: "" for this machine, the site's name, or null when it can't be told. */
export function siteOf(url: string): string | null {
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/?#\\]*)(\\?)/i.exec(url)!;
  if (m[1]?.toLowerCase() === "file") return "";
  if (m[3]) return null;
  // What comes before the last @ is a user, not the site: http://localhost@evil.com
  const host = m[2]!.slice(m[2]!.lastIndexOf("@") + 1).toLowerCase().replace(/:(\d*|\$\w+|\$\{\w+(:-\d+)?\})$/, "");
  if (LOCAL_SITE.test(host)) return "";
  return /^([a-z0-9][a-z0-9._-]*|\[[0-9a-f:.]+\])$/.test(host) ? host : null;
}

/** What the command line itself gives each variable; null when that depends on the moment. */
type Vars = Map<string, string | null>;
function assignments(parsed: string[][][]): Vars {
  const vars: Vars = new Map();
  const put = (name: string, value: string | null) => vars.set(name, vars.has(name) && vars.get(name) !== value ? null : value);
  for (const all of parsed.flat()) {
    let words = all;
    while (WRAPPERS.has(words[0] ?? "")) words = words.slice(1);
    if (words[0] === "for" || words[0] === "read" || words[0] === "select") for (const v of words.slice(1)) put(v, null);
    if (["export", "local", "readonly", "declare", "typeset"].includes(words[0] ?? "")) words = words.slice(1);
    if (!words.every((w) => /^([A-Za-z_]\w*\+?=|-|[A-Za-z_]\w*$)/.test(w))) continue;
    for (const w of words) {
      const m = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/.exec(w);
      if (m) put(m[1]!, m[2] ? null : m[3]!);
    }
  }
  return vars;
}
function expand(word: string, vars: Vars) {
  let out = word;
  for (let i = 0; i < 4; i++) out = out.replace(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g, (all, a, b) => vars.get(a ?? b) ?? all);
  // More than one word, or an option: not the single address it looks like.
  return out !== word && /\s|^-/.test(out) ? null : out;
}

interface HttpFlags {
  /** Short and long options that take a value. */
  short: string;
  long: Set<string>;
  /** Those that send data, and those that can change where the call goes. */
  sends: RegExp;
  moves: RegExp;
}
const HTTP_FLAGS: Record<"curl" | "wget", HttpFlags> = {
  curl: {
    short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
    long: new Set(
      "url request data data-ascii data-binary data-raw data-urlencode json form form-string upload-file header user-agent user output output-dir write-out max-time connect-timeout retry retry-delay retry-max-time cookie cookie-jar referer cacert capath cert key cert-type key-type pass range continue-at limit-rate max-redirs max-filesize dump-header interface local-port proxy-user proxy-header noproxy resolve connect-to unix-socket abstract-unix-socket config proxy preproxy socks4 socks4a socks5 socks5-hostname ciphers tls-max aws-sigv4 oauth2-bearer rate speed-limit speed-time time-cond trace trace-ascii stderr netrc-file pinnedpubkey proto proto-redir proto-default parallel-max etag-save etag-compare keepalive-time url-query variable doh-url dns-servers".split(" "),
    ),
    sends: /^(d|F|T|data.*|json|form.*|upload-file)$/,
    moves: /^(K|x|config|resolve|connect-to|proxy|preproxy|socks.*|doh-url|dns-servers)$/,
  },
  wget: {
    short: "aoeiBtOTwQPUlARDIX",
    long: new Set(
      "output-document output-file append-output directory-prefix header user-agent user password http-user http-password tries timeout dns-timeout connect-timeout read-timeout wait waitretry quota limit-rate referer load-cookies save-cookies post-data post-file body-data body-file method level accept reject domains ca-certificate certificate private-key base input-file execute config max-redirect progress report-speed cut-dirs secure-protocol prefer-family bind-address".split(" "),
    ),
    sends: /^(post-.*|body-.*)$/,
    moves: /^(e|i|B|execute|input-file|config|base)$/,
  },
};

/** curl and wget: what a call to another address does. Asking a service of this machine is free. */
function httpRisk(name: "curl" | "wget", before: string[], args: string[], w: string[], vars: Vars): CommandRisk | null {
  const flags = HTTP_FLAGS[name];
  const targets: string[] = [];
  // xargs adds words that are not written here, unless it is told where they go.
  let unknown = before.some((x) => base(x) === "xargs") && !before.some((x) => /^(-I|--replace)/.test(x));
  if (before.some((x) => /^(https?|all)_proxy=/i.test(x))) unknown = true;
  let sends = false;
  let get = false;
  let method = "";
  const option = (key: string, value: string) => {
    if (flags.sends.test(key)) sends = true;
    if (flags.moves.test(key)) unknown = true;
    if (key === "url") targets.push(value);
    if (key === "X" || key === "request" || key === "method") method = value;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = a.slice(2, eq < 0 ? undefined : eq);
      if (key === "get") get = true;
      if (flags.long.has(key)) option(key, eq < 0 ? (args[++i] ?? "") : a.slice(eq + 1));
    } else if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (name === "curl" && a[j] === "G") get = true;
        if (!flags.short.includes(a[j]!)) continue;
        option(a[j]!, a.slice(j + 1) || (args[++i] ?? ""));
        break;
      }
    } else targets.push(a);
  }
  const sites = targets.map((t) => {
    const url = expand(t, vars);
    return url === null ? null : siteOf(url);
  });
  if (sites.includes(null)) unknown = true;
  const away = [...new Set(sites.filter((s): s is string => !!s))];
  if (!unknown && !away.length) return null;
  const writes = method ? !/^(GET|HEAD|OPTIONS)$/i.test(method) : sends && !get;
  return writes ? { ...risk("http_write", w), sites: [] } : { ...risk("http_read", w), sites: unknown ? [] : away };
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

function wordsRisk(words: string[], depth: number, inside: readonly string[], vars: Vars): CommandRisk | null {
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
      return httpRisk(name, words.slice(0, words.length - w.length), args, w, vars);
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
      return readRisk(args.join(" "), depth + 1, inside);
    default:
      if (INFRA[name]?.includes(plain(args)[0] ?? "")) return has(args, "--dry-run", "--dry-run=client", "--dry-run=server") ? null : risk("infra", w);
      if (PUBLISH[name]?.includes(plain(args)[0] ?? "")) return has(args, "--dry-run") ? null : risk("pkg_publish", w);
      if (name.startsWith("mkfs")) return risk("mkfs", w);
      if (SHELLS.has(name)) {
        const i = args.indexOf("-c");
        if (i >= 0 && args[i + 1] !== undefined) return readRisk(args[i + 1]!, depth + 1, inside);
      }
      return null;
  }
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
