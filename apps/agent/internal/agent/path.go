package agent

// Commands see the PATH of the person's own terminal. An agent started as a
// service (launchd, systemd) gets a bare PATH, without Homebrew, nvm, Volta,
// Cargo or Go, so `npm` or `go` were "command not found" for it while the same
// command worked in the terminal. The login shell of the user that runs the
// agent says its PATH once; well-known tool folders that exist are added too.

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

var (
	pathOnce sync.Once
	fullPATH string
)

// commandPATH is the PATH commands run with.
func commandPATH() string {
	pathOnce.Do(func() {
		fullPATH = mergePATH(loginPATH(userShell()), os.Getenv("PATH"), knownToolDirs())
	})
	return fullPATH
}

func userShell() string {
	if runtime.GOOS == "windows" {
		return ""
	}
	if s := os.Getenv("SHELL"); s != "" {
		return s
	}
	if runtime.GOOS == "darwin" {
		return "/bin/zsh"
	}
	return "/bin/bash"
}

const pathStart, pathEnd = "__AP_PATH_START__", "__AP_PATH_END__"

// loginPATH asks the user's shell, as a login and interactive shell (where
// Homebrew and nvm set themselves up), for its PATH; "" when it can't say.
func loginPATH(shell string) string {
	if shell == "" {
		return ""
	}
	script := `printf '` + pathStart + `%s` + pathEnd + `' "$PATH"`
	for _, flags := range [][]string{{"-l", "-i", "-c"}, {"-l", "-c"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		cmd := exec.CommandContext(ctx, shell, append(flags, script)...)
		cmd.Stdin = nil
		setProcessGroup(cmd) // no terminal: an interactive shell can't stop to ask
		cmd.WaitDelay = time.Second
		var out bytes.Buffer
		cmd.Stdout = &out
		_ = cmd.Run()
		cancel()
		s := out.String()
		if i := strings.LastIndex(s, pathStart); i >= 0 {
			if j := strings.Index(s[i:], pathEnd); j > 0 {
				if p := s[i+len(pathStart) : i+j]; p != "" {
					return p
				}
			}
		}
	}
	return ""
}

// knownToolDirs are the usual folders of developer tools that exist on this machine.
func knownToolDirs() string {
	if runtime.GOOS == "windows" {
		return ""
	}
	home, _ := os.UserHomeDir()
	dirs := []string{"/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/go/bin"}
	if home != "" {
		for _, d := range []string{".local/bin", ".volta/bin", ".bun/bin", ".cargo/bin", "go/bin", ".deno/bin", ".local/share/pnpm"} {
			dirs = append(dirs, filepath.Join(home, d))
		}
	}
	var found []string
	for _, d := range dirs {
		if st, err := os.Stat(d); err == nil && st.IsDir() {
			found = append(found, d)
		}
	}
	return strings.Join(found, string(os.PathListSeparator))
}

// mergePATH joins PATH lists in order, each folder once.
func mergePATH(lists ...string) string {
	seen := map[string]bool{}
	var out []string
	for _, l := range lists {
		for _, d := range filepath.SplitList(l) {
			if d == "" || seen[d] {
				continue
			}
			seen[d] = true
			out = append(out, d)
		}
	}
	return strings.Join(out, string(os.PathListSeparator))
}
