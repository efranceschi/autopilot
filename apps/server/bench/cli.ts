/** The bench's command: `pnpm bench` says what it takes. */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Db } from "../src/db/db.js";
import { PRESETS } from "../src/tuning.js";
import { agentBuilt } from "../test/agent.js";
import buildAgent from "../test/global-setup.js";
import { capture, realSteps } from "./capture.js";
import { benchHome, loadCases, privateCases, type BenchCase } from "./cases.js";
import { checkCase } from "./check.js";
import { report, sidesOf, type BenchFile } from "./report.js";
import { DEFAULT_VARIANT, runCase, type Variant } from "./run.js";

const HELP = `Bancada: roda casos conhecidos com o harness de verdade e diz se uma mudança melhorou o resultado.

  pnpm bench list                         os casos
  pnpm bench check [caso...]              confere os casos, sem chamar a IA
  pnpm bench run [caso...] [opções]       roda com a IA (gasta do seu plano ou da sua chave)
      --times 3                           quantas vezes cada um
      --label nome                        nome do resultado (padrão: o commit)
      --variant nome:chave=valor,...      um lado da comparação; repita para mais de um
          conventions=on|off  tools=on|off  explore=on|off  requirements=on|off  ask=on|off  isolate=on|off
          strategy=${PRESETS.join("|")}
      --max-usd 10                        não começa outra execução depois de gastar isso
  pnpm bench compare <a> <b>              compara dois resultados (nome ou arquivo)
  pnpm bench steps [projeto]              os últimos passos reais que podem virar caso
  pnpm bench new <caso> --step <id> --repo <pasta> [--ref commit]
                                          transforma um passo real em caso

steps e new leem o banco do servidor (DATABASE_OWNER_URL).
A IA roda com o Claude Code deste computador (o login dele, CLAUDE_CODE_OAUTH_TOKEN ou ANTHROPIC_API_KEY).
Casos próprios e resultados ficam em ${benchHome()}, fora do repositório.`;

export function parseVariant(text: string): Variant {
  const [name, rest] = [text.split(":")[0]!.trim(), text.slice(text.indexOf(":") + 1)];
  if (!/^[\w-]+$/.test(name)) throw new Error(`variante sem nome: ${text}`);
  const v: Variant = { ...DEFAULT_VARIANT, name };
  for (const pair of text.includes(":") ? rest.split(",").filter(Boolean) : []) {
    const [key, value] = pair.split("=").map((x) => x.trim());
    if ((key === "conventions" || key === "tools" || key === "explore" || key === "requirements" || key === "ask" || key === "isolate") && (value === "on" || value === "off")) v[key] = value === "on";
    else if (key === "strategy" && (PRESETS as readonly string[]).includes(value ?? "")) v.strategy = value as Variant["strategy"];
    else throw new Error(`variante ${name}: não entendi "${pair}"`);
  }
  return v;
}

const results = () => join(benchHome(), "results");
const HERE = fileURLToPath(new URL(".", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: HERE, encoding: "utf8" }).trim();

function chosen(names: string[]): BenchCase[] {
  const all = loadCases();
  const unknown = names.find((n) => !all.some((c) => c.id === n));
  if (unknown) throw new Error(`não há um caso "${unknown}" (veja pnpm bench list)`);
  return names.length ? all.filter((c) => names.includes(c.id)) : all;
}

function needAgent() {
  buildAgent();
  if (!agentBuilt()) throw new Error("a bancada precisa do Go 1.27+ para montar o agente");
}

/** A result by its file, or the latest one with that name. */
function found(name: string): BenchFile {
  const folder = results();
  const file = existsSync(name) ? name : (existsSync(folder) ? readdirSync(folder) : []).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => join(folder, f)).find((f) => (JSON.parse(readFileSync(f, "utf8")) as BenchFile).label === name);
  if (!file) throw new Error(`não achei o resultado "${name}" em ${folder}`);
  return JSON.parse(readFileSync(file, "utf8")) as BenchFile;
}

async function run(names: string[], o: { times?: string; label?: string; variant?: string[]; "max-usd"?: string }) {
  const times = Number(o.times ?? 3);
  const most = o["max-usd"] === undefined ? Infinity : Number(o["max-usd"]);
  if (!Number.isInteger(times) || times < 1 || !(most > 0)) throw new Error("--times e --max-usd levam números maiores que zero");
  const variants = o.variant?.length ? o.variant.map(parseVariant) : [DEFAULT_VARIANT];
  if (new Set(variants.map((v) => v.name)).size < variants.length) throw new Error("duas variantes com o mesmo nome");
  const cases = chosen(names);
  needAgent();
  const commit = git("rev-parse", "--short", "HEAD");
  const at = new Date().toISOString();
  const file: BenchFile = { label: o.label ?? commit, at, commit, dirty: !!git("status", "--porcelain"), variants, results: [] };
  const name = `${at.replace(/[:.]/g, "-")}-${process.pid}-${file.label.replace(/[^\w-]+/g, "_")}`;
  const logs = join(results(), name);
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const abort = new AbortController();
  process.once("SIGINT", () => (console.log("\nParando…"), abort.abort()));
  let spent = 0;
  let mute = 0;
  // One of each at a time, so that a slow hour of the provider weighs the same on every side.
  rounds: for (let n = 1; n <= times; n++) {
    for (const c of cases) {
      for (const v of variants) {
        if (abort.signal.aborted) break rounds;
        if (spent >= most) {
          console.log(`Parou: já gastou US$ ${spent.toFixed(2)}`);
          break rounds;
        }
        const log = join(logs, `${c.id}-${v.name}-${n}.log`);
        const r = await runCase(c, v, n, { signal: abort.signal, log: (line) => appendFileSync(log, `${new Date().toISOString()}\t${line}\n`) });
        file.results.push(r);
        writeFileSync(`${logs}.json`, `${JSON.stringify(file, null, 2)}\n`);
        spent += r.costUsd;
        const why = r.error?.split("\n")[0] ?? r.checks.filter((x) => !x.ok).map((x) => x.name).join("; ");
        console.log(`${{ passed: "✓", failed: "✗", invalid: "–" }[r.state]} ${c.id} · ${v.name} · ${n}/${times} · US$ ${r.costUsd.toFixed(2)} · ${Math.round(r.seconds / 60)} min${why ? ` · ${why}` : ""}`);
        mute = r.state === "invalid" ? mute + 1 : 0;
        if (mute === 2) {
          console.log("Parou: a IA não respondeu duas vezes seguidas. Confira o login do Claude Code neste computador.");
          break rounds;
        }
      }
    }
  }
  console.log(`\n${report(sidesOf([file]))}\nResultado: ${logs}.json (o passo a passo de cada execução está na pasta ao lado)`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      times: { type: "string" }, label: { type: "string" }, variant: { type: "string", multiple: true }, "max-usd": { type: "string" },
      step: { type: "string" }, repo: { type: "string" }, ref: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (command === "list") {
    for (const c of loadCases()) console.log(`${c.id}\n  ${c.title}${c.dir.startsWith(privateCases()) ? " (só neste computador)" : ""}`);
  } else if (command === "check") {
    needAgent();
    for (const c of chosen(rest)) {
      const r = await checkCase(c);
      console.log(r.problems.length ? `✗ ${r.id}\n  ${r.problems.join("\n  ")}` : `✓ ${r.id}${r.half ? " (sem solução conhecida: só conferi que não fazer nada reprova)" : ""}`);
      if (r.problems.length) process.exitCode = 1;
    }
  } else if (command === "run") {
    await run(rest, values);
  } else if (command === "compare") {
    if (rest.length < 2) throw new Error("diga os dois resultados a comparar");
    const files = rest.map(found);
    console.log(report(sidesOf(files)));
  } else if (command === "steps" || command === "new") {
    const { step, repo, ref } = values;
    if (command === "new" && !(rest[0] && step && repo)) throw new Error("faltou o nome do caso, --step ou --repo");
    const url = process.env.DATABASE_OWNER_URL;
    if (!url) throw new Error("defina DATABASE_OWNER_URL, como no servidor");
    const db = Db.connect(url, 2);
    try {
      if (command === "steps") {
        for (const s of await realSteps(db, rest[0])) console.log(`${s.id}  ${s.at.toLocaleString("pt-BR")}  ${s.project}  ${s.type}  ${s.state}  ${s.what}`);
        return;
      }
      const c = await capture(db, { id: rest[0]!, stepId: step!, repo: resolve(process.env.INIT_CWD ?? ".", repo!), ref, folder: privateCases() });
      console.log(`Caso criado em ${c.dir}\nRevise as conferências em case.json e rode: pnpm bench check ${c.id}`);
    } finally {
      await db.close();
    }
  } else throw new Error(`não conheço "${command}"\n\n${HELP}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The agent's process does not keep this one alive, so something has to while a command runs there.
  setInterval(() => {}, 60_000);
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (e) => {
      console.error((e as Error).message);
      process.exit(1);
    },
  );
}
