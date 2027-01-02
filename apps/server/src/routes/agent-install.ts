/**
 * The agent, served by the server itself: one Go binary per system and
 * architecture, and install scripts that download it, check its hash and run
 * its interview (`autopilot-agent setup`): as a service or by hand, which user
 * runs it, where the projects live.
 *
 *   curl -fsSL <server>/agent/install.sh | sh -s -- <CÓDIGO>
 *   & ([scriptblock]::Create((irm <server>/agent/install.ps1))) <CÓDIGO>
 *
 * Binaries come from AUTOPILOT_AGENT_DIST (autopilot-agent-<os>-<arch>[.exe],
 * e.g. from `pnpm build:agent`) or are built here on first request with the Go
 * toolchain (dependencies are vendored: no network needed). Nothing here is
 * secret: the one-time pairing code is what authorizes a machine.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AppContext } from "../app.js";
import type { TlsIdentity } from "../tls-identity.js";

const run = promisify(execFile);

export const AGENT_SRC = fileURLToPath(new URL("../../../agent", import.meta.url));
export const TARGETS = ["linux/amd64", "linux/arm64", "darwin/amd64", "darwin/arm64", "windows/amd64", "windows/arm64"] as const;

const fileName = (os: string, arch: string) => `autopilot-agent-${os}-${arch}${os === "windows" ? ".exe" : ""}`;

/**
 * Hash of the agent's sources: a new build when they change. Links and a
 * node_modules left from the old JavaScript agent are not sources: a broken
 * link must not fail this, nor a stray file change the version.
 */
export function sourceHash(root = AGENT_SRC) {
  const h = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules") continue;
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && /\.(go|mod|sum|txt)$/.test(name)) h.update(relative(root, p)).update(readFileSync(p));
    }
  };
  walk(root);
  return h.digest("hex").slice(0, 12);
}

/** Go was not found: building is not an option on this server. */
export class NoGoError extends Error {}
/** The release for this version is not published yet (CI runs for a few minutes after a merge). */
export class PendingReleaseError extends Error {
  readonly pending = true;
}

/** Only the grammars the agent's code index reads go into the binary. */
export const AGENT_TAGS = "grammar_subset,grammar_subset_python";

/** Builds one target with the Go toolchain into `outDir`. */
export async function buildAgent(os: string, arch: string, outDir: string, version: string) {
  await mkdir(outDir, { recursive: true });
  const out = join(outDir, fileName(os, arch));
  const tmp = `${out}.tmp-${process.pid}`;
  try {
    await run("go", ["build", "-mod=vendor", "-tags", AGENT_TAGS, "-trimpath", "-ldflags", `-s -w -X github.com/efranceschi/autopilot/apps/agent/internal/agent.Version=${version}`, "-o", tmp, "."], {
      cwd: AGENT_SRC,
      env: { ...process.env, CGO_ENABLED: "0", GOOS: os, GOARCH: arch, GOFLAGS: "" },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10 * 60_000,
    });
  } catch (e) {
    const err = e as { code?: string; stderr?: string; message: string };
    if (err.code === "ENOENT") throw new NoGoError("o Go não está instalado no servidor");
    throw new Error(`falha ao gerar o agente para ${os}/${arch} com o Go: ${(err.stderr || err.message).slice(0, 2000)}`);
  }
  await rename(tmp, out);
  return out;
}

/** Where CI publishes the agent built from each version of its sources (tag agent-<hash>). */
export const DEFAULT_RELEASES_URL = "https://github.com/efranceschi/autopilot/releases/download";

type Binary = { path: string; sha256: string; name: string };

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * The agent binaries this server hands out, for the version of the agent
 * sources it runs. Found, in order: AUTOPILOT_AGENT_DIST; built earlier;
 * built now with Go; downloaded from the release CI published for this
 * version (checked against its SHA256SUMS).
 */
export class AgentBinaries {
  private readonly cache = new Map<string, Promise<Binary>>();
  private hash: string | null = null;

  constructor(private readonly opts: { distDir?: string; buildDir: string; releasesUrl?: string | null }) {}

  version() {
    this.hash ??= sourceHash();
    return `0.3.0+${this.hash}`;
  }

  get(os: string, arch: string): Promise<Binary> {
    const key = `${os}/${arch}`;
    if (!(TARGETS as readonly string[]).includes(key)) return Promise.reject(new Error(`sistema não suportado: ${key}`));
    let p = this.cache.get(key);
    if (!p) {
      p = this.load(os, arch);
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
    }
    return p;
  }

  private async load(os: string, arch: string): Promise<Binary> {
    const name = fileName(os, arch);
    const dist = this.opts.distDir ? join(this.opts.distDir, name) : "";
    if (dist && existsSync(dist)) return { path: dist, sha256: sha256(await readFile(dist)), name };
    const version = this.version();
    const dir = join(this.opts.buildDir, this.hash!);
    const path = join(dir, name);
    if (!existsSync(path)) {
      try {
        await buildAgent(os, arch, dir, version);
      } catch (e) {
        if (!(e instanceof NoGoError) || !this.opts.releasesUrl) throw e;
        try {
          await this.download(name, dir);
        } catch (d) {
          if (d instanceof PendingReleaseError)
            throw new PendingReleaseError(
              `a versão ${version} do agente ainda está sendo publicada (o GitHub Actions leva uns 2 minutos depois do merge): tente de novo em instantes. ` +
                `Se demorar mais de 10 minutos, veja o workflow "Agent binaries" do repositório (${(d as Error).message}).`,
            );
          throw new Error(
            `não há binário do agente para ${os}/${arch} na versão ${version}: ${(e as Error).message}, e o download da versão publicada falhou (${(d as Error).message}). ` +
              "Instale o Go 1.27+ no servidor, ou gere os binários com 'pnpm build:agent' e aponte AUTOPILOT_AGENT_DIST para a pasta.",
          );
        }
      }
    }
    return { path, sha256: sha256(await readFile(path)), name };
  }

  private async download(name: string, dir: string) {
    const base = `${this.opts.releasesUrl!.replace(/\/+$/, "")}/agent-${this.hash}`;
    const get = async (file: string) => {
      const res = await fetch(`${base}/${file}`, { signal: AbortSignal.timeout(120_000) });
      if (res.status === 404) throw new PendingReleaseError(`${base}/${file} ainda não existe`);
      if (!res.ok) throw new Error(`${base}/${file}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    };
    const sums = (await get("SHA256SUMS")).toString("utf8");
    const want = sums.split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[1]?.replace(/^\*/, "") === name)?.[0];
    if (!want) throw new Error(`${name} não está em SHA256SUMS`);
    const bin = await get(name);
    if (sha256(bin) !== want) throw new Error(`${name} baixado não confere com SHA256SUMS`);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `${name}.tmp-${process.pid}`);
    await writeFile(tmp, bin, { mode: 0o755 });
    await rename(tmp, join(dir, name));
  }
}

/** Quotes a value for a POSIX shell / PowerShell. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function installSh(serverUrl: string) {
  return `#!/bin/sh
# Instala o agente do Auto Pilot nesta máquina (Linux ou macOS).
#   curl -fsSL ${serverUrl}/agent/install.sh | sh -s -- <CÓDIGO> [opções]
# Faz algumas perguntas: rodar como serviço ou manualmente, qual usuário roda
# o agente e onde ficam os projetos. Opções para instalar sem perguntas:
#   --mode service|manual  --user <usuário>  --dir <pasta>  --yes
# Sem código, atualiza o agente já instalado e o reinicia.
set -eu

SERVER=${shq(serverUrl)}
CODE=""
if [ $# -gt 0 ] && [ "\${1#-}" = "$1" ]; then CODE="$1"; shift; fi
# A server the machine does not trust (self-signed, internal CA): the command
# brings the key of its certificate, and only that certificate is accepted.
PIN=""
PREV=""
for A in "$@"; do [ "$PREV" = "--tls-pin" ] && PIN="$A"; PREV="$A"; done
fetch() { if [ -n "$PIN" ]; then curl --insecure --pinnedpubkey "sha256//$PIN" "$@"; else curl "$@"; fi; }

die() { printf 'erro: %s\\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "sistema não suportado: $(uname -s) (no Windows, use o comando do PowerShell)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "arquitetura não suportada: $(uname -m)" ;;
esac

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
printf '\\033[1m==>\\033[0m Baixando o agente (%s/%s) de %s\\n' "$OS" "$ARCH" "$SERVER"
# Right after a merge the new version can still be publishing: wait for it (up to 10 min).
TRIES=0
while :; do
  HTTP=$(fetch -sSL -o "$TMP/sha256" -w '%{http_code}' "$SERVER/agent/download/$OS/$ARCH.sha256") || HTTP=000
  [ "$HTTP" = 200 ] && break
  if [ "$HTTP" = 503 ] && [ "$TRIES" -lt 20 ] && grep -q "sendo publicada" "$TMP/sha256"; then
    TRIES=$((TRIES + 1))
    printf '    a versão nova do agente ainda está sendo publicada; tentando de novo em 30 s (%s/20)\n' "$TRIES"
    sleep 30
    continue
  fi
  cat "$TMP/sha256" >&2 || true
  die "o servidor não conseguiu entregar o agente para $OS/$ARCH (motivo acima)"
done
fetch -fsSL "$SERVER/agent/download/$OS/$ARCH" -o "$TMP/autopilot-agent"
WANT=$(cut -c1-64 "$TMP/sha256")
if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum "$TMP/autopilot-agent" | cut -d' ' -f1); else GOT=$(shasum -a 256 "$TMP/autopilot-agent" | cut -d' ' -f1); fi
[ "$GOT" = "$WANT" ] || die "o arquivo baixado não confere (sha256 $GOT); tente de novo"
chmod +x "$TMP/autopilot-agent"

set -- --server "$SERVER" \${CODE:+--code "$CODE"} "$@"
# Piped into sh, stdin is the script: the interview reads from the terminal.
if [ -t 0 ]; then
  "$TMP/autopilot-agent" setup "$@"
elif (exec </dev/tty) 2>/dev/null; then
  "$TMP/autopilot-agent" setup "$@" </dev/tty
else
  "$TMP/autopilot-agent" setup "$@" </dev/null
fi
`;
}

export function installPs1(serverUrl: string) {
  return `# Instala o agente do Auto Pilot nesta máquina (Windows, PowerShell; experimental).
#   & ([scriptblock]::Create((irm ${serverUrl}/agent/install.ps1))) <CÓDIGO>
param([string]$Code = "", [Parameter(ValueFromRemainingArguments = $true)] $Rest)
$ErrorActionPreference = "Stop"
$Server = ${psq(serverUrl)}
$Arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
$Dir = Join-Path $env:TEMP ("autopilot-agent-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
try {
  $Exe = Join-Path $Dir "autopilot-agent.exe"
  Write-Host "==> Baixando o agente (windows/$Arch) de $Server"
  # Right after a merge the new version can still be publishing: wait for it (up to 10 min).
  for ($i = 1; ; $i++) {
    try { $Want = (Invoke-RestMethod "$Server/agent/download/windows/$Arch.sha256").Trim().Substring(0, 64); break }
    catch {
      $Detail = "$($_.ErrorDetails.Message)"
      if ($i -le 20 -and $Detail -match "sendo publicada") { Write-Host "    a versão nova do agente ainda está sendo publicada; tentando de novo em 30 s ($i/20)"; Start-Sleep -Seconds 30 }
      else { if ($Detail) { Write-Host $Detail }; throw }
    }
  }
  Invoke-WebRequest -UseBasicParsing "$Server/agent/download/windows/$Arch" -OutFile $Exe
  $Got = (Get-FileHash $Exe -Algorithm SHA256).Hash.ToLower()
  if ($Got -ne $Want) { throw "O arquivo baixado não confere (sha256 $Got); tente de novo" }
  $SetupArgs = @("setup", "--server", $Server)
  if ($Code) { $SetupArgs += @("--code", $Code) }
  if ($Rest) { $SetupArgs += $Rest }
  & $Exe @SetupArgs
  if ($LASTEXITCODE -ne 0) { throw "A instalação falhou" }
} finally {
  Remove-Item -Recurse -Force $Dir -ErrorAction SilentlyContinue
}
`;
}

/**
 * The commands the page shows after creating a pairing code. When machines
 * would not trust the server's certificate (self-signed, internal CA), the
 * command carries the key of that certificate: the download accepts only it,
 * and the agent keeps it. Nothing is installed in the machine's trust store.
 */
export function installCommands(serverUrl: string, code: string, tls?: TlsIdentity | null) {
  const s = serverUrl.replace(/\/+$/, "");
  if (!tls || tls.trusted) {
    return {
      unix: `curl -fsSL ${s}/agent/install.sh | sh -s -- ${code}`,
      windows: `& ([scriptblock]::Create((irm ${s}/agent/install.ps1))) ${code}`,
    };
  }
  // Windows PowerShell checks the whole certificate (it cannot hash the key alone); the agent then pins the key.
  const psCheck = `[Net.ServicePointManager]::ServerCertificateValidationCallback = { param($s, $c, $h, $e) $e -eq 'None' -or (Get-FileHash -Algorithm SHA256 -InputStream ([IO.MemoryStream]::new($c.GetRawCertData()))).Hash -eq '${tls.certSha256}' }`;
  return {
    unix: `curl -fsSL --insecure --pinnedpubkey sha256//${tls.pin} ${s}/agent/install.sh | sh -s -- ${code} --tls-pin ${tls.pin}`,
    windows: `${psCheck}; & ([scriptblock]::Create((irm ${s}/agent/install.ps1))) ${code} --tls-pin ${tls.pin}`,
  };
}

/** The agent binaries as the environment configures them (AUTOPILOT_AGENT_DIST, _BUILD_DIR, _RELEASES_URL). */
export function agentBinariesFromEnv() {
  return new AgentBinaries({
    distDir: process.env.AUTOPILOT_AGENT_DIST ? resolve(process.env.AUTOPILOT_AGENT_DIST) : undefined,
    buildDir: resolve(process.env.AUTOPILOT_AGENT_BUILD_DIR ?? "data/agent-bin"),
    releasesUrl: process.env.AUTOPILOT_AGENT_RELEASES_URL === "off" ? null : (process.env.AUTOPILOT_AGENT_RELEASES_URL ?? DEFAULT_RELEASES_URL),
  });
}

export function registerAgentInstallRoutes({ app, opts, agentBins: bins }: AppContext) {
  const serverUrl = () => opts.publicUrl.replace(/\/+$/, "");
  // Prepares the most common binary at startup, so the first install does not wait (and a problem shows in the log early).
  if (opts.warmAgent ?? process.env.NODE_ENV !== "test") {
    bins.get("linux", "amd64").then(
      () => app.log.info(`agente ${bins.version()} pronto para download`),
      (e) => app.log.error(`agente indisponível para download: ${(e as Error).message}`),
    );
  }

  app.get<{ Params: { os: string; arch: string } }>("/agent/download/:os/:arch", async (req, reply) => {
    const sha = req.params.arch.endsWith(".sha256");
    const arch = sha ? req.params.arch.slice(0, -".sha256".length) : req.params.arch;
    let b: Binary;
    try {
      b = await bins.get(req.params.os, arch);
    } catch (e) {
      req.log.error(`download do agente ${req.params.os}/${arch}: ${(e as Error).message}`);
      // A version still being published: the installer and 'autopilot-agent update' wait and try again.
      if (e instanceof PendingReleaseError) reply.header("retry-after", "30");
      return reply
        .code(/não suportado/.test((e as Error).message) ? 404 : 503)
        .header("content-type", "text/plain; charset=utf-8")
        .send(`${(e as Error).message}\n`);
    }
    if (sha) return reply.header("content-type", "text/plain; charset=utf-8").header("cache-control", "no-cache").send(`${b.sha256}  ${b.name}\n`);
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename="${b.name}"`)
      .header("x-sha256", b.sha256)
      .header("cache-control", "no-cache")
      .send(await readFile(b.path));
  });

  app.get("/agent/install.sh", async (_req, reply) =>
    reply.header("content-type", "text/x-shellscript; charset=utf-8").header("cache-control", "no-cache").send(installSh(serverUrl())),
  );

  app.get("/agent/install.ps1", async (_req, reply) =>
    reply.header("content-type", "text/plain; charset=utf-8").header("cache-control", "no-cache").send(installPs1(serverUrl())),
  );
}
