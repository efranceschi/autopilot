package agent

// The terminal of the project's panel: one command at a time, typed by a person
// who manages the project. It runs like any command of a step, with the same
// risky-command rules, except that the sandbox is stricter: the command sees
// only the system's programs (read-only), the allowed folders and /tmp. The
// person's home folder, its SSH keys and the rest of the disk do not exist
// inside it. Without that sandbox on this machine, the terminal is refused.

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// terminalMaxCommand is the longest command text the terminal takes.
const terminalMaxCommand = 4000

// terminalSystemDirs are the parts of the system a command needs to run
// programs. Read-only, and only the ones that exist here.
var terminalSystemDirs = []string{"/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt"}

// terminalSandboxed wraps a command so it sees only the system's programs, the
// allowed folders and /tmp. Only on Linux with bubblewrap.
func (o *Ops) terminalSandboxed(argv []string, cwd string) []string {
	w := []string{"bwrap", "--die-with-parent", "--unshare-pid", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"}
	for _, d := range terminalSystemDirs {
		if _, err := os.Stat(d); err == nil {
			w = append(w, "--ro-bind", d, d)
		}
	}
	for _, r := range o.roots() {
		w = append(w, "--bind", r, r)
	}
	w = append(w, "--chdir", cwd, "--")
	return append(w, argv...)
}

// terminalRun runs one command typed in the terminal. Sudo is refused even when
// approved: it has no password here, and it would leave the sandbox's rules.
func (o *Ops) terminalRun(ctx context.Context, a *TerminalArgs, onOutput OutputFunc) (*ExecResult, error) {
	if _, err := o.checkPath(a.Cwd); err != nil {
		return nil, err
	}
	if r := RiskOf(a.Command); r != nil && r.ID == "sudo" {
		return nil, deny("sudo is not available in the terminal")
	}
	if err := o.checkCommand(a.Command, a.Approved); err != nil {
		return nil, err
	}
	if runtime.GOOS != "linux" {
		return nil, deny("the terminal runs only on Linux agents with bwrap for now")
	}
	if _, err := exec.LookPath("bwrap"); err != nil {
		return nil, deny("the terminal needs bwrap installed on this agent")
	}
	cmd := a.Command
	args := &ExecArgs{
		Command:   &cmd,
		Cwd:       a.Cwd,
		TimeoutMs: a.TimeoutMs,
		MaxOutput: 200_000,
		MaxStream: DefaultMaxStream,
		Approved:  a.Approved,
		Terminal:  true,
	}
	return o.exec(ctx, args, nil, onOutput)
}

// TerminalArgs is one command typed in the terminal.
type TerminalArgs struct {
	Command   string `json:"command"`
	Cwd       string `json:"cwd"`
	Approved  bool   `json:"approved"`
	TimeoutMs int    `json:"timeoutMs"`
}

func (a *TerminalArgs) defaults() {
	if a.TimeoutMs == 0 {
		a.TimeoutMs = 600_000
	}
}

func (a *TerminalArgs) validate() error {
	if strings.TrimSpace(a.Command) == "" {
		return argError("command is empty")
	}
	if len(a.Command) > terminalMaxCommand {
		return argError("command is too long")
	}
	if err := checkPathArg("cwd", a.Cwd); err != nil {
		return err
	}
	return between("timeoutMs", a.TimeoutMs, 1000, 600_000)
}
