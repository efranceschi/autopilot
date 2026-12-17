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
};

/** Rules whose worst case cannot be undone on the machine. The others reach outside it (remote, registry). */
const HIGH = new Set(["sudo", "rm_root", "curl_sh", "chmod_777", "mkfs", "dd"]);
const levelOf = (id: string): CommandRisk["level"] => (HIGH.has(id) ? "high" : "medium");

const FALLBACK: [string, RegExp][] = [
  ["sudo", /\b(sudo|doas)\b/],
  ["git_push", /\bgit\s+push\b/],
  ["git_remote", /\bgit\s+remote\b/],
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

export function commandRisk(cmd: string): CommandRisk | null {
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
      const found = wordsRisk(pipeline[i]!, 0);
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

/** The first argument that is not an option of git itself (git -C dir push). */
function gitSub(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") i++;
    else if (!a.startsWith("-")) return a;
  }
  return null;
}

function wordsRisk(words: string[], depth: number): CommandRisk | null {
  const w = strip(words);
  if (!w.length) return null;
  const name = base(w[0]!);
  const args = w.slice(1);
  switch (name) {
    case "sudo":
    case "doas":
      return risk("sudo", w);
    case "git": {
      const sub = gitSub(args);
      if (sub === "push") return risk("git_push", w);
      if (sub === "remote") return risk("git_remote", w);
      return null;
    }
    case "rm": {
      const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive");
      const target = args.some((a) => a === "/" || a === "/*" || a === "~" || a === "~/" || a === "$HOME" || a === "$HOME/" || a === "${HOME}");
      return recursive && target ? risk("rm_root", w) : null;
    }
    case "ssh":
    case "scp":
    case "rsync":
    case "sftp":
      return risk("remote_shell", w);
    case "chmod":
      return args.some((a) => /^-[a-zA-Z]*R/.test(a)) && args.includes("777") ? risk("chmod_777", w) : null;
    case "docker":
    case "podman":
      return args[0] === "push" || args[0] === "login" ? risk("docker_publish", w) : null;
    case "npm":
    case "pnpm":
    case "yarn":
      return args[0] === "publish" ? risk("npm_publish", w) : null;
    case "dd":
      return args.some((a) => a.startsWith("if=") || a.startsWith("of=")) ? risk("dd", w) : null;
    case "eval":
      return nested(args.join(" "), depth);
    default:
      if (name.startsWith("mkfs")) return risk("mkfs", w);
      if (SHELLS.has(name)) {
        const i = args.indexOf("-c");
        if (i >= 0 && args[i + 1] !== undefined) return nested(args[i + 1]!, depth);
      }
      return null;
  }
}

/** A command inside another (bash -c "...", eval, $(...)): read it too. */
function nested(src: string, depth: number): CommandRisk | null {
  if (depth > 4) return risk("sudo", [src]); // too deep to read: treat as risky
  const parsed = parseShell(src, depth + 1);
  if (!parsed) {
    for (const [id, re] of FALLBACK) if (re.test(src)) return { id, title: TITLES[id]!, command: src.slice(0, 300), level: levelOf(id) };
    return null;
  }
  for (const pipeline of parsed) {
    for (let i = 0; i < pipeline.length; i++) {
      const found = wordsRisk(pipeline[i]!, depth + 1);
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
export function parseShell(src: string, depth = 0): string[][][] | null {
  if (depth > 5) return null;
  const pipelines: string[][][] = [];
  let pipeline: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let skipNext = false; // the target of a redirection is not a word of the command
  const extra: string[][][] = [];
  const endWord = () => {
    if (inWord) {
      if (skipNext) skipNext = false;
      else words.push(word);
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
          const inner = parseShell(src.slice(start, i), depth + 1);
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
          word += src[i + 1] ?? "";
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
