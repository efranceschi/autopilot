package agent

// Commands see the PATH of the person's own terminal. An agent started as a
// service (launchd, systemd) gets a bare PATH, without Homebrew, nvm, Volta,
// Cargo or Go, so `npm` or `go` were "command not found" for it while the same
// command worked in the terminal.
//
// Where that PATH comes from:
//   - the PATH the person's terminal had the last time they ran the agent there
//     (setup, allow, run...), kept in the configuration;
//   - on Linux, the login shell of the user that runs the agent, asked once;
//   - well-known tool folders that exist on this machine.
//
// On macOS the agent never starts the person's interactive shell: their
// .zshrc (plugins, completions, scripts that look around the home folder)
// then runs as the agent, and macOS asks the person to let the agent into
// Documents, Downloads, Desktop and the other protected folders, again after
// every update of the agent. For the same reason, PATH folders inside those
// protected folders are left out (unless they are inside a folder allowed on
// this machine): looking up a command there is enough for macOS to ask.

import (
	"bufio"
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	pathOnce sync.Once
	fullPATH string
	// Set by NewOps from the configuration, before the first command.
	pathMu         sync.Mutex
	savedPATH      string
	allowedForPATH []string
)

// usePathConfig tells commandPATH what this machine's configuration says.
func usePathConfig(cfg *Config) {
	pathMu.Lock()
	defer pathMu.Unlock()
	savedPATH, allowedForPATH = cfg.TerminalPath, cfg.AllowedRoots
}

// commandPATH is the PATH commands run with.
func commandPATH() string {
	pathOnce.Do(func() {
		pathMu.Lock()
		saved, roots := savedPATH, allowedForPATH
		pathMu.Unlock()
		login := ""
		if runtime.GOOS != "darwin" {
			login = loginPATH(userShell())
		}
		fullPATH = withoutProtected(mergePATH(saved, login, os.Getenv("PATH"), systemPATH(), knownToolDirs()), roots)
	})
	return fullPATH
}

// protectedDirs are the home folders macOS guards with a permission prompt.
func protectedDirs(home string) []string {
	if home == "" {
		return nil
	}
	var out []string
	for _, d := range []string{"Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Public", "Library/Mobile Documents", "Library/CloudStorage"} {
		out = append(out, filepath.Join(home, d))
	}
	return out
}

// withoutProtected drops, on macOS, PATH folders inside the protected home
// folders or on other volumes, unless they are inside an allowed folder.
func withoutProtected(list string, roots []string) string {
	if runtime.GOOS != "darwin" {
		return list
	}
	home, _ := os.UserHomeDir()
	return filterPATH(list, protectedDirs(home), roots)
}

// filterPATH keeps the absolute folders of list that are not inside any of
// guarded (nor under /Volumes), or that are inside one of allowed.
func filterPATH(list string, guarded, allowed []string) string {
	var out []string
	for _, d := range filepath.SplitList(list) {
		if !filepath.IsAbs(d) {
			continue // "." or a relative folder: depends on where the command runs
		}
		c := filepath.Clean(d)
		keep := !isInside("/Volumes", c)
		for _, g := range guarded {
			if isInside(g, c) {
				keep = false
			}
		}
		for _, r := range allowed {
			if isInside(r, c) {
				keep = true
			}
		}
		if keep {
			out = append(out, d)
		}
	}
	return strings.Join(out, string(os.PathListSeparator))
}

// systemPATH is macOS's own list (/etc/paths and /etc/paths.d), what
// path_helper gives a login shell.
func systemPATH() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	files := []string{"/etc/paths"}
	if more, err := filepath.Glob("/etc/paths.d/*"); err == nil {
		sort.Strings(more)
		files = append(files, more...)
	}
	var dirs []string
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(bytes.NewReader(b))
		for sc.Scan() {
			if l := strings.TrimSpace(sc.Text()); l != "" && !strings.HasPrefix(l, "#") {
				dirs = append(dirs, l)
			}
		}
	}
	return strings.Join(dirs, string(os.PathListSeparator))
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
		for _, d := range []string{".local/bin", ".volta/bin", ".bun/bin", ".cargo/bin", "go/bin", ".deno/bin", ".local/share/pnpm", "Library/pnpm",
			".local/share/mise/shims", ".asdf/shims", ".pyenv/shims", ".rbenv/shims", ".npm-global/bin", ".yarn/bin", ".rd/bin", ".docker/bin"} {
			dirs = append(dirs, filepath.Join(home, d))
		}
		if d := nvmDefaultBin(home); d != "" {
			dirs = append(dirs, d)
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

// nvmDefaultBin is the bin folder of nvm's default Node ("" without nvm):
// what .zshrc would put in the PATH. The alias may be a version ("22",
// "v22.3.0"); anything else ("lts/*", "node") picks the newest installed.
func nvmDefaultBin(home string) string {
	nvm := os.Getenv("NVM_DIR")
	if nvm == "" {
		nvm = filepath.Join(home, ".nvm")
	}
	entries, err := os.ReadDir(filepath.Join(nvm, "versions", "node"))
	if err != nil {
		return ""
	}
	alias := ""
	if b, err := os.ReadFile(filepath.Join(nvm, "alias", "default")); err == nil {
		alias = strings.TrimPrefix(strings.TrimSpace(string(b)), "v")
	}
	best, bestKey := "", ""
	for _, e := range entries {
		name := e.Name()
		v := strings.TrimPrefix(name, "v")
		if alias != "" && alias[0] >= '0' && alias[0] <= '9' && v != alias && !strings.HasPrefix(v, alias+".") {
			continue
		}
		if k := versionKey(v); k > bestKey {
			best, bestKey = name, k
		}
	}
	if best == "" {
		return ""
	}
	return filepath.Join(nvm, "versions", "node", best, "bin")
}

// versionKey makes "22.3.0" sort after "9.11.2" as text.
func versionKey(v string) string {
	var b strings.Builder
	for _, p := range strings.Split(v, ".") {
		n, err := strconv.Atoi(p)
		if err != nil {
			return ""
		}
		b.WriteString(strconv.Itoa(100000 + n))
	}
	return b.String()
}
