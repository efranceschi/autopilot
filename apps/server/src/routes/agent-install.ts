/**
 * The agent, served by the server itself: one JavaScript file (bundled from
 * apps/agent on first request) and install scripts that download it, check its
 * hash, pair the machine and start it as a service of the user.
 *
 *   curl -fsSL <server>/agent/install.sh | sh -s -- <CÓDIGO>
 *   & ([scriptblock]::Create((irm <server>/agent/install.ps1))) <CÓDIGO>
 *
 * Nothing here is secret: the one-time pairing code is what authorizes a machine.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { AppContext } from "../app.js";

const ENTRY = fileURLToPath(new URL("../../../agent/src/cli.ts", import.meta.url));

let bundle: Promise<{ code: string; sha256: string }> | null = null;

/** Bundles the agent once per process. */
export function agentBundle() {
  bundle ??= build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    write: false,
    minify: false,
    legalComments: "none",
    // Optional speedups of ws; it works without them.
    external: ["bufferutil", "utf-8-validate"],
    logLevel: "silent",
  })
    .then((r) => {
      const code = r.outputFiles[0]!.text.replace(/^#!.*\n/, "");
      return { code, sha256: createHash("sha256").update(code).digest("hex") };
    })
    .catch((e) => {
      bundle = null;
      throw e;
    });
  return bundle;
}

/** Quotes a value for a POSIX shell. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function installSh(serverUrl: string, sha256: string) {
  return `#!/bin/sh
# Instala o agente do Auto Pilot nesta máquina (Linux ou macOS).
#   curl -fsSL ${serverUrl}/agent/install.sh | sh -s -- <CÓDIGO> [pasta-dos-projetos]
# Sem código, só instala ou atualiza o agente e o reinicia.
set -eu

SERVER=${shq(serverUrl)}
SHA256=${shq(sha256)}
CODE="\${1:-}"
WORKDIR="\${2:-$HOME/autopilot-workspaces}"
HOME_DIR="\${AUTOPILOT_AGENT_HOME:-$HOME/.autopilot-agent}"
BIN_DIR="$HOME_DIR/bin"
CLI="$BIN_DIR/autopilot-agent.cjs"

say() { printf '\\033[1m==>\\033[0m %s\\n' "$*"; }
die() { printf 'erro: %s\\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "o agente precisa do Node.js 22 ou mais novo: https://nodejs.org/"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] || die "o agente precisa do Node.js 22 ou mais novo (esta máquina tem $(node -v))"
command -v git >/dev/null 2>&1 || die "o agente precisa do git 2.38 ou mais novo"
NODE=$(command -v node)

say "Baixando o agente de $SERVER"
mkdir -p "$BIN_DIR"
chmod 700 "$HOME_DIR"
TMP="$CLI.download"
curl -fsSL "$SERVER/agent/autopilot-agent.cjs" -o "$TMP"
if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum "$TMP" | cut -d' ' -f1); else GOT=$(shasum -a 256 "$TMP" | cut -d' ' -f1); fi
[ "$GOT" = "$SHA256" ] || { rm -f "$TMP"; die "o arquivo baixado não confere (sha256 $GOT); tente de novo"; }
mv "$TMP" "$CLI"

mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/autopilot-agent" <<EOF
#!/bin/sh
exec "$NODE" "$CLI" "\\$@"
EOF
chmod +x "$HOME/.local/bin/autopilot-agent"
AGENT="$HOME/.local/bin/autopilot-agent"

if [ -n "$CODE" ]; then
  say "Pareando esta máquina"
  "$AGENT" pair "$SERVER" "$CODE"
  mkdir -p "$WORKDIR"
  "$AGENT" allow "$WORKDIR"
fi
[ -f "$HOME_DIR/config.json" ] || die "esta máquina ainda não foi pareada: rode o comando com o código de pareamento"

say "Iniciando o agente como serviço"
case "$(uname -s)" in
  Darwin)
    PLIST="$HOME/Library/LaunchAgents/com.autopilot.agent.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.autopilot.agent</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$CLI</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME_DIR/agent.log</string>
  <key>StandardErrorPath</key><string>$HOME_DIR/agent.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    say "Pronto. Log: $HOME_DIR/agent.log"
    ;;
  *)
    if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
      UNIT_DIR="$HOME/.config/systemd/user"
      mkdir -p "$UNIT_DIR"
      cat > "$UNIT_DIR/autopilot-agent.service" <<EOF
[Unit]
Description=Auto Pilot agent
After=network-online.target

[Service]
ExecStart=$NODE $CLI run
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
      systemctl --user daemon-reload
      systemctl --user enable autopilot-agent >/dev/null 2>&1
      systemctl --user restart autopilot-agent
      say "Pronto. Log: journalctl --user -u autopilot-agent -f"
      say "Para o agente seguir rodando sem sessão aberta: sudo loginctl enable-linger $(id -un)"
    else
      pkill -f "$CLI run" >/dev/null 2>&1 || true
      nohup "$NODE" "$CLI" run >> "$HOME_DIR/agent.log" 2>&1 &
      say "Pronto (sem systemd: rodando em segundo plano até reiniciar a máquina). Log: $HOME_DIR/agent.log"
    fi
    ;;
esac
say "Os projetos ficam em $WORKDIR. Política da máquina: $AGENT policy --help"
`;
}

export function installPs1(serverUrl: string, sha256: string) {
  return `# Instala o agente do Auto Pilot nesta máquina (Windows, PowerShell).
#   & ([scriptblock]::Create((irm ${serverUrl}/agent/install.ps1))) <CÓDIGO>
param([string]$Code = "", [string]$WorkDir = "$env:USERPROFILE\\autopilot-workspaces")
$ErrorActionPreference = "Stop"
$Server = ${psq(serverUrl)}
$Sha256 = ${psq(sha256)}
$HomeDir = if ($env:AUTOPILOT_AGENT_HOME) { $env:AUTOPILOT_AGENT_HOME } else { "$env:USERPROFILE\\.autopilot-agent" }
$BinDir = "$HomeDir\\bin"
$Cli = "$BinDir\\autopilot-agent.cjs"

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "O agente precisa do Node.js 22 ou mais novo: https://nodejs.org/" }
if ([int](& node -p "process.versions.node.split('.')[0]") -lt 22) { throw "O agente precisa do Node.js 22 ou mais novo" }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "O agente precisa do git 2.38 ou mais novo" }

Write-Host "==> Baixando o agente de $Server"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
Invoke-WebRequest -UseBasicParsing "$Server/agent/autopilot-agent.cjs" -OutFile "$Cli.download"
$got = (Get-FileHash "$Cli.download" -Algorithm SHA256).Hash.ToLower()
if ($got -ne $Sha256) { Remove-Item "$Cli.download"; throw "O arquivo baixado não confere (sha256 $got); tente de novo" }
Move-Item -Force "$Cli.download" $Cli

if ($Code) {
  Write-Host "==> Pareando esta máquina"
  & node $Cli pair $Server $Code
  if ($LASTEXITCODE -ne 0) { throw "O pareamento falhou" }
  New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
  & node $Cli allow $WorkDir
}
if (-not (Test-Path "$HomeDir\\config.json")) { throw "Esta máquina ainda não foi pareada: rode o comando com o código de pareamento" }

Write-Host "==> Iniciando o agente (tarefa agendada no logon)"
$action = New-ScheduledTaskAction -Execute $node.Source -Argument "\`"$Cli\`" run"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName "AutopilotAgent" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Stop-ScheduledTask -TaskName "AutopilotAgent" -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName "AutopilotAgent"
Write-Host "==> Pronto. Os projetos ficam em $WorkDir"
`;
}

export function registerAgentInstallRoutes({ app, opts }: AppContext) {
  const serverUrl = () => opts.publicUrl.replace(/\/+$/, "");

  app.get("/agent/autopilot-agent.cjs", async (_req, reply) => {
    const b = await agentBundle();
    return reply.header("content-type", "application/javascript; charset=utf-8").header("x-sha256", b.sha256).header("cache-control", "no-cache").send(b.code);
  });

  app.get("/agent/install.sh", async (_req, reply) => {
    const b = await agentBundle();
    return reply.header("content-type", "text/x-shellscript; charset=utf-8").header("cache-control", "no-cache").send(installSh(serverUrl(), b.sha256));
  });

  app.get("/agent/install.ps1", async (_req, reply) => {
    const b = await agentBundle();
    return reply.header("content-type", "text/plain; charset=utf-8").header("cache-control", "no-cache").send(installPs1(serverUrl(), b.sha256));
  });
}

/** The commands the page shows after creating a pairing code. */
export function installCommands(serverUrl: string, code: string) {
  const s = serverUrl.replace(/\/+$/, "");
  return {
    unix: `curl -fsSL ${s}/agent/install.sh | sh -s -- ${code}`,
    windows: `& ([scriptblock]::Create((irm ${s}/agent/install.ps1))) ${code}`,
  };
}
