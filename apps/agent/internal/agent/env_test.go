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

func TestFilterPATHLeavesProtectedFoldersOut(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("posix paths")
	}
	guarded := protectedDirs("/Users/ana")
	list := strings.Join([]string{
		"/opt/homebrew/bin",
		"/Users/ana/Documents/flutter/bin",
		"/Users/ana/Downloads/tools",
		"/Users/ana/Desktop",
		"/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/bin",
		"/Volumes/USB/bin",
		"/Users/ana/Documents/autopilot/app/node_modules/.bin",
		".",
		"bin",
		"/Users/ana/.cargo/bin",
	}, ":")
	got := filterPATH(list, guarded, []string{"/Users/ana/Documents/autopilot"})
	want := "/opt/homebrew/bin:/Users/ana/Documents/autopilot/app/node_modules/.bin:/Users/ana/.cargo/bin"
	if got != want {
		t.Fatalf("filtered PATH:\n got %q\nwant %q", got, want)
	}
}

func TestNVMDefaultBin(t *testing.T) {
	home := t.TempDir()
	t.Setenv("NVM_DIR", "")
	if got := nvmDefaultBin(home); got != "" {
		t.Fatalf("no nvm: %q", got)
	}
	for _, v := range []string{"v9.11.2", "v20.10.0", "v22.3.0", "v22.12.1"} {
		os.MkdirAll(filepath.Join(home, ".nvm", "versions", "node", v, "bin"), 0o755)
	}
	if got := nvmDefaultBin(home); !strings.HasSuffix(got, "v22.12.1/bin") {
		t.Fatalf("newest without alias: %q", got)
	}
	os.MkdirAll(filepath.Join(home, ".nvm", "alias"), 0o755)
	os.WriteFile(filepath.Join(home, ".nvm", "alias", "default"), []byte("20\n"), 0o644)
	if got := nvmDefaultBin(home); !strings.HasSuffix(got, "v20.10.0/bin") {
		t.Fatalf("alias 20: %q", got)
	}
	os.WriteFile(filepath.Join(home, ".nvm", "alias", "default"), []byte("lts/*\n"), 0o644)
	if got := nvmDefaultBin(home); !strings.HasSuffix(got, "v22.12.1/bin") {
		t.Fatalf("alias lts: %q", got)
	}
}
