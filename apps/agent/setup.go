package main

// setup: the installer's interview. Asks how the agent should run (as a
// service, always on, or only when started by hand), which user runs it (the
// projects' commands run with that user's permissions and credentials) and
// where the projects live; then pairs the machine and installs the service.
//
// Linux services use one systemd template, autopilot-agent@.service, with
// User=%i: each user that runs an agent on the machine gets its own
// autopilot-agent@<user> instance.

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/efranceschi/autopilot/apps/agent/internal/agent"
)

const (
	systemBin    = "/usr/local/bin/autopilot-agent"
	systemdUnit  = "/etc/systemd/system/autopilot-agent@.service"
	unitTemplate = `[Unit]
Description=Auto Pilot agent (%i)
After=network-online.target
Wants=network-online.target

[Service]
User=%i
WorkingDirectory=~
ExecStart=` + systemBin + ` run
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`
)

type setupPlan struct {
	server, code string
	mode         string // service | manual
	user         *user.User
	dir          string
}

type prompter struct {
	in          *bufio.Reader
	interactive bool
}

func (p *prompter) choose(question string, options [][2]string, def int) int {
	if !p.interactive || len(options) == 1 {
		return def
	}
	fmt.Printf("\n%s\n", question)
	for i, o := range options {
		mark := ""
		if i == def {
			mark = " (padrão)"
		}
		fmt.Printf("  %d) %s%s\n", i+1, o[0], mark)
		if o[1] != "" {
			fmt.Printf("     %s\n", o[1])
		}
	}
	for {
		fmt.Printf("Escolha [%d]: ", def+1)
		line, err := p.in.ReadString('\n')
		line = strings.TrimSpace(line)
		if line == "" || err != nil {
			return def
		}
		var n int
		if _, e := fmt.Sscanf(line, "%d", &n); e == nil && n >= 1 && n <= len(options) {
			return n - 1
		}
	}
}

func (p *prompter) text(question, def string) string {
	if !p.interactive {
		return def
	}
	fmt.Printf("%s [%s]: ", question, def)
	line, err := p.in.ReadString('\n')
	line = strings.TrimSpace(line)
	if line == "" || err != nil {
		return def
	}
	return line
}

func isTerminal(f *os.File) bool {
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

func hasSystemd() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	st, err := os.Stat("/run/systemd/system")
	return err == nil && st.IsDir()
}

// currentUser is the running user, with $HOME as its home (it may differ from the passwd entry).
func currentUser() (*user.User, error) {
	me, err := user.Current()
	if err != nil {
		return nil, err
	}
	if h, err := os.UserHomeDir(); err == nil && h != "" {
		me.HomeDir = h
	}
	return me, nil
}

func setup(args []string) error {
	server := strings.TrimRight(flag(args, "--server"), "/")
	if server == "" {
		return errors.New("uso: autopilot-agent setup --server <url> [--code <CÓDIGO>] [--mode service|manual] [--user <usuário>] [--dir <pasta>] [--yes]")
	}
	code := flag(args, "--code")
	p := &prompter{in: bufio.NewReader(os.Stdin), interactive: !hasFlag(args, "--yes") && isTerminal(os.Stdin)}
	me, err := currentUser()
	if err != nil {
		return err
	}
	if code == "" {
		return update(server)
	}

	plan := setupPlan{server: server, code: code, mode: flag(args, "--mode")}
	canService := hasSystemd() || runtime.GOOS == "darwin" || runtime.GOOS == "windows"
	if plan.mode == "" {
		def := 1
		if canService && p.interactive {
			def = 0
		}
		service := "Como serviço, sempre ligado"
		switch runtime.GOOS {
		case "linux":
			service += " (systemd)"
		case "darwin":
			service += " (launchd, na sessão deste usuário)"
		case "windows":
			service += " (tarefa agendada no logon)"
		}
		opts := [][2]string{
			{service, "Recomendado para uma máquina que fica à disposição dos projetos: volta sozinho depois de reiniciar."},
			{"Só quando eu rodar", "Você inicia com 'autopilot-agent run' e o agente roda enquanto o terminal estiver aberto."},
		}
		if !canService {
			opts = opts[1:]
			def = 0
		}
		i := p.choose("Como o agente vai rodar nesta máquina?", opts, def)
		plan.mode = "manual"
		if canService && i == 0 {
			plan.mode = "service"
		}
	}
	if plan.mode != "service" && plan.mode != "manual" {
		return errors.New("--mode deve ser service ou manual")
	}
	if plan.mode == "service" && !canService {
		return errors.New("esta máquina não tem systemd: use --mode manual")
	}

	// Who runs it. Only a Linux service can run as someone else.
	plan.user = me
	if name := flag(args, "--user"); name != "" || (plan.mode == "service" && runtime.GOOS == "linux") {
		def := name
		if def == "" {
			def = me.Username
			if me.Uid == "0" && os.Getenv("SUDO_USER") != "" {
				def = os.Getenv("SUDO_USER")
			}
		}
		if name == "" && p.interactive {
			fmt.Println("\nO agente executa os comandos dos projetos com as permissões e as credenciais do usuário que o roda")
			fmt.Println("(git, chaves SSH, ferramentas instaladas). Escolha um usuário que tenha acesso ao que os projetos precisam.")
		}
		name = def
		if flag(args, "--user") == "" {
			name = p.text("Usuário que vai rodar o agente", def)
		}
		u, err := user.Lookup(name)
		if err != nil {
			return fmt.Errorf("usuário %q não existe nesta máquina", name)
		}
		if u.Uid == me.Uid {
			u = me
		}
		if u.Uid != me.Uid && (runtime.GOOS != "linux" || plan.mode != "service") {
			return errors.New("só o serviço systemd pode rodar com outro usuário; rode o instalador logado como esse usuário")
		}
		if u.Uid == "0" {
			fmt.Println("Atenção: o agente vai rodar como root. Prefira um usuário comum.")
		}
		plan.user = u
	}

	plan.dir = flag(args, "--dir")
	if plan.dir == "" {
		plan.dir = p.text("\nPasta onde ficam os projetos (o agente só mexe dentro dela)", filepath.Join(plan.user.HomeDir, "autopilot-workspaces"))
	}
	if !filepath.IsAbs(plan.dir) {
		return errors.New("a pasta dos projetos precisa ser um caminho absoluto")
	}

	if p.interactive {
		fmt.Printf("\nResumo: servidor %s; %s; usuário %s; projetos em %s.\n", plan.server, map[string]string{"service": "serviço sempre ligado", "manual": "execução manual"}[plan.mode], plan.user.Username, plan.dir)
		if p.choose("Continuar?", [][2]string{{"Sim, instalar", ""}, {"Não, cancelar", ""}}, 0) != 0 {
			return errors.New("instalação cancelada")
		}
	}
	return install(plan, me)
}

// ---- running things -------------------------------------------------------------

func say(format string, a ...any) { fmt.Printf("\033[1m==>\033[0m "+format+"\n", a...) }

func runCmd(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr, cmd.Stdin = os.Stdout, os.Stderr, os.Stdin
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}

// root runs a command as root (directly, or with sudo).
func root(me *user.User, name string, args ...string) error {
	if me.Uid == "0" || runtime.GOOS == "windows" {
		return runCmd(name, args...)
	}
	return runCmd("sudo", append([]string{name}, args...)...)
}

// asUser runs a command as u, with u's HOME.
func asUser(me, u *user.User, name string, args ...string) error {
	if u.Uid == me.Uid {
		return runCmd(name, args...)
	}
	full := append([]string{"env", "HOME=" + u.HomeDir, "AUTOPILOT_AGENT_HOME=" + filepath.Join(u.HomeDir, ".autopilot-agent"), name}, args...)
	if _, err := exec.LookPath("sudo"); err == nil {
		return runCmd("sudo", append([]string{"-u", u.Username, "--"}, full...)...)
	}
	if me.Uid == "0" {
		return runCmd("runuser", append([]string{"-u", u.Username, "--"}, full...)...)
	}
	return errors.New("é preciso sudo para configurar o agente de outro usuário")
}

func copyFile(src, dst string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func self() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(exe)
}

func userBin(u *user.User) string {
	if runtime.GOOS == "windows" {
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			base = filepath.Join(u.HomeDir, "AppData", "Local")
		}
		return filepath.Join(base, "autopilot-agent", "autopilot-agent.exe")
	}
	return filepath.Join(u.HomeDir, ".local", "bin", "autopilot-agent")
}

// installBinary puts this binary where the chosen mode runs it from.
func installBinary(plan setupPlan, me *user.User) (string, error) {
	src, err := self()
	if err != nil {
		return "", err
	}
	if plan.mode == "service" && runtime.GOOS == "linux" {
		if src != systemBin {
			if err := root(me, "install", "-m", "0755", src, systemBin); err != nil {
				return "", err
			}
		}
		return systemBin, nil
	}
	dst := userBin(plan.user)
	if src != dst {
		if err := copyFile(src, dst, 0o755); err != nil {
			return "", err
		}
	}
	return dst, nil
}

func install(plan setupPlan, me *user.User) error {
	bin, err := installBinary(plan, me)
	if err != nil {
		return err
	}
	say("Agente instalado em %s", bin)

	say("Pareando esta máquina")
	pairArgs := []string{"pair", plan.server, plan.code}
	for _, p := range agent.TrustedPins() {
		pairArgs = append(pairArgs, "--tls-pin", p)
	}
	if err := asUser(me, plan.user, bin, pairArgs...); err != nil {
		return err
	}
	if err := asUser(me, plan.user, "mkdir", "-p", plan.dir); err != nil && runtime.GOOS != "windows" {
		return err
	}
	if runtime.GOOS == "windows" {
		_ = os.MkdirAll(plan.dir, 0o755)
	}
	if err := asUser(me, plan.user, bin, "allow", plan.dir); err != nil {
		return err
	}

	if plan.mode == "manual" {
		say("Pronto. Para conectar, rode: %s run", bin)
		if runtime.GOOS != "windows" && !strings.Contains(os.Getenv("PATH"), filepath.Dir(bin)) {
			say("Dica: adicione %s ao PATH para usar só 'autopilot-agent'.", filepath.Dir(bin))
		}
		return nil
	}

	switch runtime.GOOS {
	case "linux":
		return installSystemd(plan, me)
	case "darwin":
		return installLaunchd(plan, bin)
	case "windows":
		return installTask(plan, bin)
	}
	return nil
}

func installSystemd(plan setupPlan, me *user.User) error {
	removeOldUserUnit(me, plan.user)
	tmp, err := os.CreateTemp("", "autopilot-agent-unit-*")
	if err != nil {
		return err
	}
	tmp.WriteString(unitTemplate)
	tmp.Close()
	os.Chmod(tmp.Name(), 0o644)
	defer os.Remove(tmp.Name())
	if err := root(me, "install", "-m", "0644", tmp.Name(), systemdUnit); err != nil {
		return err
	}
	unit := "autopilot-agent@" + plan.user.Username
	if err := root(me, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	if err := root(me, "systemctl", "enable", unit); err != nil {
		return err
	}
	if err := root(me, "systemctl", "restart", unit); err != nil {
		return err
	}
	say("Pronto. O serviço %s está rodando e volta sozinho depois de reiniciar.", unit)
	say("Log: journalctl -u %s -f", unit)
	return nil
}

// removeOldUserUnit turns off the user-level unit of the first installer (autopilot-agent.service in systemd --user).
func removeOldUserUnit(me, u *user.User) {
	old := filepath.Join(u.HomeDir, ".config", "systemd", "user", "autopilot-agent.service")
	if _, err := os.Stat(old); err != nil || u.Uid != me.Uid {
		return
	}
	_ = exec.Command("systemctl", "--user", "disable", "--now", "autopilot-agent").Run()
	_ = os.Remove(old)
	say("Removido o serviço de usuário da instalação anterior.")
}

func launchdPlist(u *user.User) (string, string) {
	label := "com.autopilot.agent." + u.Username
	return label, filepath.Join(u.HomeDir, "Library", "LaunchAgents", label+".plist")
}

func installLaunchd(plan setupPlan, bin string) error {
	label, path := launchdPlist(plan.user)
	logf := filepath.Join(plan.user.HomeDir, ".autopilot-agent", "agent.log")
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key><array><string>%s</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>%s</string>
  <key>StandardErrorPath</key><string>%s</string>
</dict></plist>
`, label, bin, logf, logf)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(plist), 0o644); err != nil {
		return err
	}
	domain := "gui/" + plan.user.Uid
	_ = exec.Command("launchctl", "bootout", domain, path).Run()
	if err := runCmd("launchctl", "bootstrap", domain, path); err != nil {
		return err
	}
	say("Pronto. O agente roda na sua sessão e volta sozinho. Log: %s", logf)
	return nil
}

func taskName(u *user.User) string {
	name := u.Username
	if i := strings.LastIndex(name, `\`); i >= 0 {
		name = name[i+1:]
	}
	return "AutopilotAgent-" + name
}

func installTask(plan setupPlan, bin string) error {
	name := taskName(plan.user)
	if err := runCmd("schtasks", "/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", name, "/TR", fmt.Sprintf(`"%s" run`, bin)); err != nil {
		return err
	}
	_ = exec.Command("schtasks", "/End", "/TN", name).Run()
	if err := runCmd("schtasks", "/Run", "/TN", name); err != nil {
		return err
	}
	say("Pronto. A tarefa %s inicia o agente no logon.", name)
	return nil
}

// update replaces the installed binaries with this one and restarts what runs them.
func update(server string) error {
	me, err := currentUser()
	if err != nil {
		return err
	}
	src, err := self()
	if err != nil {
		return err
	}
	done := false
	if runtime.GOOS == "linux" {
		if _, err := os.Stat(systemdUnit); err == nil {
			if src != systemBin {
				if err := root(me, "install", "-m", "0755", src, systemBin); err != nil {
					return err
				}
			}
			out, _ := exec.Command("systemctl", "list-units", "autopilot-agent@*", "--all", "--plain", "--no-legend").Output()
			for _, line := range strings.Split(string(bytes.TrimSpace(out)), "\n") {
				if f := strings.Fields(line); len(f) > 0 {
					if err := root(me, "systemctl", "restart", f[0]); err == nil {
						say("Reiniciado: %s", f[0])
					}
				}
			}
			done = true
		}
	}
	if dst := userBin(me); fileExists(dst) {
		if src != dst {
			if err := copyFile(src, dst, 0o755); err != nil {
				return err
			}
		}
		done = true
		switch runtime.GOOS {
		case "darwin":
			if label, path := launchdPlist(me); fileExists(path) {
				_ = exec.Command("launchctl", "kickstart", "-k", "gui/"+me.Uid+"/"+label).Run()
				say("Reiniciado: %s", label)
			}
		case "windows":
			name := taskName(me)
			_ = exec.Command("schtasks", "/End", "/TN", name).Run()
			if exec.Command("schtasks", "/Run", "/TN", name).Run() == nil {
				say("Reiniciada a tarefa %s", name)
			}
		}
	}
	if !done {
		return fmt.Errorf("o agente ainda não está instalado nesta máquina: gere um código de pareamento em %s e rode o comando com ele", server)
	}
	say("Agente atualizado para a versão %s. Se você roda o agente manualmente, reinicie 'autopilot-agent run'.", agent.Version)
	return nil
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
