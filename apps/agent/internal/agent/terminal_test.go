package agent

import (
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

func TestTerminalRefusesWithoutSandbox(t *testing.T) {
	root := t.TempDir()
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	if _, err := run(t, o, "terminal_run", map[string]any{"command": "echo oi", "cwd": root, "approved": true}); !IsDenied(err) {
		t.Fatalf("terminal without sandbox must be refused, got %v", err)
	}
}

func TestTerminalRefusesSudoEvenApproved(t *testing.T) {
	root := t.TempDir()
	o := NewOps(&Config{AllowedRoots: []string{root}, Sandbox: "bwrap"}, "")
	o.bwrap = true
	if _, err := run(t, o, "terminal_run", map[string]any{"command": "sudo ls", "cwd": root, "approved": true}); !IsDenied(err) {
		t.Fatalf("sudo must be refused, got %v", err)
	}
}

func TestTerminalRiskyNeedsApproval(t *testing.T) {
	root := t.TempDir()
	o := NewOps(&Config{AllowedRoots: []string{root}, Sandbox: "bwrap"}, "")
	o.bwrap = true
	_, err := run(t, o, "terminal_run", map[string]any{"command": "git push", "cwd": root})
	if !IsDenied(err) || !strings.Contains(err.Error(), "needs a person's approval") {
		t.Fatalf("git push without approval must ask a person, got %v", err)
	}
}

func TestTerminalRefusesFolderOutsideRoots(t *testing.T) {
	root := t.TempDir()
	o := NewOps(&Config{AllowedRoots: []string{root}, Sandbox: "bwrap"}, "")
	o.bwrap = true
	if _, err := run(t, o, "terminal_run", map[string]any{"command": "ls", "cwd": "/etc", "approved": true}); !IsDenied(err) {
		t.Fatalf("a folder outside the roots must be refused, got %v", err)
	}
}

func TestTerminalRunsInsideSandbox(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bwrap is Linux only")
	}
	if _, err := exec.LookPath("bwrap"); err != nil {
		t.Skip("bwrap not installed")
	}
	root := t.TempDir()
	o := NewOps(&Config{AllowedRoots: []string{root}, Sandbox: "bwrap"}, "")
	o.bwrap = true
	r, err := run(t, o, "terminal_run", map[string]any{"command": "pwd; ls ~ 2>/dev/null; echo fim", "cwd": root})
	if err != nil {
		t.Fatal(err)
	}
	out := r.(*ExecResult).Stdout
	if !strings.Contains(out, root) || !strings.Contains(out, "fim") {
		t.Fatalf("unexpected output: %q", out)
	}
}

func TestTerminalArgsValidate(t *testing.T) {
	a := TerminalArgs{Command: "  "}
	a.defaults()
	if a.validate() == nil {
		t.Fatal("empty command must be refused")
	}
	long := TerminalArgs{Command: strings.Repeat("a", terminalMaxCommand+1), Cwd: "/tmp"}
	long.defaults()
	if long.validate() == nil {
		t.Fatal("too long command must be refused")
	}
}
