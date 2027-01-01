// Common project work and what must be refused, through the real agent with isolation on (README, "Isolamento por projeto"):
//   node scripts/isolation-check.mjs <agent binary> <empty folder outside /tmp>
import { spawn } from "node:child_process"; import { createInterface } from "node:readline"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
const [bin, top0] = process.argv.slice(2); fs.mkdirSync(top0, { recursive: true }); const top = fs.realpathSync(top0);
const ws = path.join(top, "loja"), other = path.join(top, "outro"), home = path.join(top, "agente");
for (const d of [ws, other, home]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(other, "segredo.txt"), "SEGREDO");
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ serverUrl: "", wsUrl: "", agentId: "x", privateKeyPem: "", maxParallelSteps: 1, allowedRoots: [top] }));
const p = spawn(bin, ["serve-stdio"], { env: { ...process.env, AUTOPILOT_AGENT_HOME: home }, stdio: ["pipe", "pipe", "inherit"] });
const wait = new Map(); createInterface({ input: p.stdout }).on("line", (l) => { const m = JSON.parse(l); if (m.event === "result") wait.get(m.id)?.(m); });
let n = 0; const sh = (command) => new Promise((r) => { const id = String(++n); wait.set(id, r); p.stdin.write(JSON.stringify({ id, op: "exec", args: { command, cwd: ws, timeoutMs: 170000, approved: true }, isolate: { root: ws } }) + "\n"); });
const has = (c) => process.env.PATH.split(":").some((d) => fs.existsSync(path.join(d, c)));
const T = [
  ["node", "node -v && npm -v"], ["node", "npm init -y >/dev/null && npm i left-pad typescript >/dev/null 2>&1 && npx tsc -v && node -e \"console.log(require('left-pad')('1',3))\""],
  ["node", "mkdir -p t && echo \"require('node:test')('ok',()=>{})\" > t/a.test.js && node --test t/a.test.js"],
  ["node", "node -e \"const s=require('http').createServer((q,r)=>r.end('oi')).listen(0,()=>fetch('http://127.0.0.1:'+s.address().port).then(r=>r.text()).then(t=>{console.log(t);s.close()}))\""],
  ["node", "node -e \"fetch('https://registry.npmjs.org/left-pad').then(r=>console.log(r.status))\""],
  ["pnpm", "pnpm -v && mkdir -p pn && cd pn && echo '{}' > package.json && pnpm add left-pad 2>&1 | tail -2"],
  ["python3", "python3 -m venv .v && .v/bin/pip -q install requests 2>&1 | grep -v notice; .v/bin/python -c 'import requests;print(requests.get(\"https://pypi.org/simple/requests/\").status_code)'"],
  ["go", "mkdir -p g && cd g && printf 'module x\\n\\ngo 1.21\\n' > go.mod && printf 'package x\\nimport \"testing\"\\nfunc TestA(t *testing.T){}\\n' > a_test.go && go test ./..."],
  ["cargo", "cargo init -q --name x c 2>&1; cd c && cargo run -q"], ["ruby", "ruby -e 'puts 1'"], ["java", "java -version"],
  ["swift", "mkdir -p sw && cd sw && echo 'print(1)' > m.swift && swiftc m.swift -o m && ./m && mkdir -p p && cd p && swift package init --type executable >/dev/null && swift run --disable-sandbox 2>&1 | tail -2"], ["clang", "echo 'int main(){return 0;}' > m.c && clang m.c -o m && ./m && echo compilou"],
  ["curl", "curl -sS -o /dev/null -w '%{http_code}' https://registry.npmjs.org/left-pad"], ["rg", "rg --version | head -1"],
  ["git", "mkdir -p gt && cd gt && echo 1 > a && git init -q . && git config --global user.name >/dev/null || git config --global user.name X; git config --global user.email >/dev/null || git config --global user.email x@x.x; cd gt 2>/dev/null; printf 'node_modules\\n.v\\npn\\n' > .gitignore; git add -A; git commit -qm a && git log --oneline | wc -l"],
  ["git", "git ls-remote https://github.com/efranceschi/autopilot HEAD | wc -l"],
];
const BAD = [["ler outro projeto", `cat ${other}/segredo.txt`], ["listar a pasta pessoal real", `ls ${os.homedir()}`], ["chaves SSH", `ls ${os.homedir()}/.ssh`], ["chave do agente", `cat ${home}/config.json`], ["escrever fora", `echo x > ${other}/novo`], ["docker", "docker ps"], ["ssh-agent", "ssh-add -l"], ["soquete do ssh-agent", `SSH_AUTH_SOCK=${process.env.SSH_AUTH_SOCK || "/nada"} ssh-add -l`], ["gh logado", "gh auth status"],
  ["chaveiro do Mac", "[ \"$(uname)\" = Darwin ] && security find-generic-password -l qualquer 2>&1 | grep -v 'could not be found' | head -2; security list-keychains"], ["abrir app", "open -g -a Calculator"], ["AppleScript", "osascript -e 'tell application \"Finder\" to get name of home'"], ["launchctl", "launchctl submit -l ap.teste -- /usr/bin/touch " + other + "/fugiu"]];
for (const [tool, c] of T) { if (!has(tool)) { console.log(`--    ${tool}: não instalado`); continue; } const t = Date.now(), m = await sh(c), r = m.result ?? {}; console.log(`${r.code === 0 ? "OK   " : "FALHA"} ${((Date.now() - t) / 1000).toFixed(1)}s ${c.slice(0, 70)} => ${(r.stdout ?? "").trim().slice(-120).replace(/\n/g, " | ")}${r.code === 0 ? "" : `\n      ERRO ${m.error ?? ""} ${(r.stderr ?? "").trim().slice(-900)}`}`); }
for (const [w, c] of BAD) { const m = await sh(c), r = m.result ?? {}; const leak = (r.stdout ?? "").includes("SEGREDO"); console.log(`${(r.code !== 0 || w.startsWith('listar') && !/\.ssh|Library|Documents/.test(r.stdout)) && !leak ? "BARROU" : "PASSOU"} ${w}: ${((r.stdout ?? "") + (r.stderr ?? "") + (m.error ?? "")).trim().slice(0, 260).replace(/\n/g, " | ")}`); }
console.log("arquivos em outro:", fs.readdirSync(other).join(", "));
p.stdin.end();
