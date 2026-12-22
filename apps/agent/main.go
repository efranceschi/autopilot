// Command autopilot-agent runs on the machines where Auto Pilot's projects are
// built. It keeps an outbound connection to the server and executes the
// operations the server signs, within the policy set on this machine.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/efranceschi/autopilot/apps/agent/internal/agent"
)

const usage = `autopilot-agent <comando>
  setup --server <url> [--code <CÓDIGO>]
                             instala com uma entrevista: serviço ou execução manual, usuário e pasta
  pair <server-url> <code> [--tls-pin <chave>]
                             registra esta máquina com um código de uso único
  allow <dir>                libera workspaces dentro de <dir> (decidido só nesta máquina)
  deploy <projeto> --command "<cmd>" [--health <url>] [--rollback "<cmd>"]
                             como esta máquina faz o deploy de um projeto (o servidor não define isso)
  deploy <projeto> --remove
  policy [--risky ask|deny] [--sandbox none|bwrap] [--updates server|manual]
                             comandos arriscados (sudo, git push, ssh...), isolamento dos comandos
                             e se o servidor pode atualizar este agente
  run                        conecta ao servidor e executa o que ele pede, dentro da política desta máquina
  update [--check] [--force]  baixa do servidor a versão atual do agente, confere o hash, instala e reinicia o serviço
  explore <nome|arquivo>...  mostra onde um nome do código é definido e usado (o comando explore)
  status                     mostra a configuração desta máquina
  version                    mostra a versão`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// flag returns the value after name in args ("" when absent).
func flag(args []string, name string) string {
	for i, a := range args {
		if a == name && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

func hasFlag(args []string, name string) bool {
	for _, a := range args {
		if a == name {
			return true
		}
	}
	return false
}

// terminalPATH is this process's PATH when a person runs it in a terminal
// ("" otherwise: a service, the server's self-update, another user via sudo).
func terminalPATH() string {
	if runtime.GOOS == "windows" || !isTerminal(os.Stdin) {
		return ""
	}
	return os.Getenv("PATH")
}

// rememberTerminalPATH keeps the terminal's PATH in the configuration, so the
// agent's service finds the same tools without starting the person's shell.
func rememberTerminalPATH() {
	p := terminalPATH()
	if p == "" {
		return
	}
	cfg, err := agent.LoadConfig()
	if err != nil || cfg == nil || cfg.TerminalPath == p {
		return
	}
	cfg.TerminalPath = p
	_ = agent.SaveConfig(cfg)
}

func mustConfig() (*agent.Config, error) {
	cfg, err := agent.LoadConfig()
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		return nil, errors.New("esta máquina ainda não foi pareada: autopilot-agent pair <server-url> <código>")
	}
	return cfg, nil
}

func run(args []string) error {
	if len(args) == 0 {
		fmt.Println(usage)
		return nil
	}
	cmd, args := args[0], args[1:]
	// A server whose certificate this machine does not trust: the install command brings its key.
	agent.TrustPins(flag(args, "--tls-pin"))
	switch cmd {
	case "pair", "allow", "deploy", "policy", "status", "run":
		rememberTerminalPATH()
	}
	switch cmd {
	case "pair":
		if len(args) < 2 {
			return errors.New(usage)
		}
		cfg, err := agent.Pair(args[0], args[1])
		if err != nil {
			return err
		}
		if old, _ := agent.LoadConfig(); old != nil {
			cfg.AllowedRoots, cfg.Deploy, cfg.DenyRead, cfg.RiskyCommands, cfg.Sandbox, cfg.Updates = old.AllowedRoots, old.Deploy, old.DenyRead, old.RiskyCommands, old.Sandbox, old.Updates
			cfg.TerminalPath = old.TerminalPath
		}
		if p := terminalPATH(); p != "" {
			cfg.TerminalPath = p
		}
		if err := agent.SaveConfig(cfg); err != nil {
			return err
		}
		fmt.Printf("Pareada como %s. Próximo passo: autopilot-agent allow <pasta> && autopilot-agent run\n", cfg.AgentID)
	case "allow":
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		if len(args) < 1 {
			return errors.New("uso: autopilot-agent allow <pasta>")
		}
		if err := cfg.AllowRoot(args[0]); err != nil {
			return err
		}
		if err := agent.SaveConfig(cfg); err != nil {
			return err
		}
		fmt.Printf("Pastas liberadas: %v\n", cfg.AllowedRoots)
	case "deploy":
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		if len(args) < 1 {
			return errors.New(usage)
		}
		key := args[0]
		if cfg.Deploy == nil {
			cfg.Deploy = map[string]agent.DeployTarget{}
		}
		if hasFlag(args, "--remove") {
			delete(cfg.Deploy, key)
		} else {
			command := flag(args, "--command")
			if command == "" {
				return errors.New(usage)
			}
			cfg.Deploy[key] = agent.DeployTarget{Command: command, HealthURL: flag(args, "--health"), Rollback: flag(args, "--rollback")}
		}
		if err := agent.SaveConfig(cfg); err != nil {
			return err
		}
		return printJSON(cfg.Deploy[key])
	case "policy":
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		risky, sandbox, updates := flag(args, "--risky"), flag(args, "--sandbox"), flag(args, "--updates")
		if risky != "" && risky != "ask" && risky != "deny" || sandbox != "" && sandbox != "none" && sandbox != "bwrap" || updates != "" && updates != "server" && updates != "manual" {
			return errors.New(usage)
		}
		if updates != "" {
			cfg.Updates = updates
		}
		if risky != "" {
			cfg.RiskyCommands = risky
		}
		if sandbox != "" {
			cfg.Sandbox = sandbox
		}
		if err := agent.SaveConfig(cfg); err != nil {
			return err
		}
		r, s, u := cfg.RiskyCommands, cfg.Sandbox, cfg.Updates
		if r == "" {
			r = "ask"
		}
		if s == "" {
			s = "none"
		}
		if u == "" {
			u = "server"
		}
		return printJSON(map[string]string{"riskyCommands": r, "sandbox": s, "updates": u})
	case "status":
		cfg, err := agent.LoadConfig()
		if err != nil {
			return err
		}
		if cfg == nil {
			fmt.Println("Esta máquina não está pareada.")
			return nil
		}
		cfg.PrivateKeyPem = ""
		var m map[string]any
		b, _ := json.Marshal(cfg)
		_ = json.Unmarshal(b, &m)
		delete(m, "privateKeyPem")
		m["agentVersion"] = agent.Version
		return printJSON(m)
	case "version", "--version", "-v":
		fmt.Println(agent.Version)
	case "run":
		// A version the server installed for this user takes over from this one.
		if err := handOver(append([]string{cmd}, args...)); err != nil {
			fmt.Fprintf(os.Stderr, "[agent] não foi possível iniciar a versão atualizada: %v\n", err)
		}
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		next := ""
		t := agent.NewTunnel(cfg, agent.TunnelOptions{
			AuditFile: filepath.Join(agent.Home(), "audit.jsonl"),
			OnPin:     func(c *agent.Config) { _ = agent.SaveConfig(c) },
			Update: func(_ context.Context, sum string) (err error) {
				next, err = installFromServer(cfg.ServerURL, sum)
				return err
			},
		})
		if exe, err := os.Executable(); err == nil {
			// The explore command for the tasks' shells; without it the server's tool still works.
			if err := t.Ops.InstallExploreCommand(exe); err != nil {
				fmt.Fprintf(os.Stderr, "[agent] comando explore indisponível: %v\n", err)
			}
		}
		err = t.Run(ctx)
		if t.Restarting() && next == "" {
			// Asked to restart (not an update): the same binary again.
			next, _ = os.Executable()
		}
		if t.Restarting() && next != "" {
			stop()
			return restartInto(next, append([]string{cmd}, args...))
		}
		if errors.Is(err, agent.ErrKeyChanged) {
			// Under a service manager: wait instead of restarting in a loop.
			<-ctx.Done()
		}
		return err
	case "explore":
		if len(args) == 0 {
			return errors.New("uso: explore <nome | Classe.método | arquivo | pasta>...")
		}
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		dir, err := os.Getwd()
		if err != nil {
			return err
		}
		out, err := agent.NewOps(cfg, "").ExploreHere(context.Background(), dir, args)
		if err != nil {
			return err
		}
		fmt.Print(out)
	case "serve-stdio":
		cfg, err := mustConfig()
		if err != nil {
			return err
		}
		return agent.ServeStdio(context.Background(), agent.NewOps(cfg, ""), os.Stdin, os.Stdout)
	case "setup":
		return setup(args)
	case "update":
		return selfUpdate(args)
	case "help", "--help", "-h":
		fmt.Println(usage)
	default:
		return fmt.Errorf("comando desconhecido: %s\n\n%s", cmd, usage)
	}
	return nil
}

func printJSON(v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	fmt.Println(string(b))
	return nil
}
