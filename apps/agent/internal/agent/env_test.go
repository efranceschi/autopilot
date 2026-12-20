package agent

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCommandEnvKeepsSSHAgentSocketOnly(t *testing.T) {
	t.Setenv("SSH_AUTH_SOCK", "/tmp/ssh-x/agent.1")
	t.Setenv("GITHUB_TOKEN", "secret")
	t.Setenv("MY_AUTH_HEADER", "secret")
	env := strings.Join(commandEnv(nil), "\n")
	if !strings.Contains(env, "SSH_AUTH_SOCK=/tmp/ssh-x/agent.1") {
		t.Fatal("SSH_AUTH_SOCK should reach commands")
	}
	if strings.Contains(env, "GITHUB_TOKEN") || strings.Contains(env, "MY_AUTH_HEADER") {
		t.Fatal("credential-looking variables must not reach commands")
	}
	if !strings.Contains(env, "GIT_TERMINAL_PROMPT=0") {
		t.Fatal("git must never prompt")
	}
}

func TestLoginPATHAndMerge(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("posix shells")
	}
	dir := t.TempDir()
	// A shell that prints noise around the PATH, like a busy .zshrc.
	shell := filepath.Join(dir, "fakesh")
	os.WriteFile(shell, []byte("#!/bin/sh\necho 'bem-vindo'\nPATH=/opt/tools/bin:/usr/bin\nshift $(($#-1))\neval \"$1\"\necho fim\n"), 0o755)
	if got := loginPATH(shell); got != "/opt/tools/bin:/usr/bin" {
		t.Fatalf("login PATH: %q", got)
	}
	if got := loginPATH(filepath.Join(dir, "missing")); got != "" {
		t.Fatalf("no shell: %q", got)
	}
	if got := mergePATH("/a:/b", "/b:/c", "", "/a:/d"); got != "/a:/b:/c:/d" {
		t.Fatalf("merge: %q", got)
	}
	env := strings.Join(commandEnv(nil), "\n")
	if strings.Count(env, "\nPATH=")+strings.Count(env[:min(len(env), 5)], "PATH=") != 1 {
		t.Fatalf("exactly one PATH: %s", env)
	}
}
