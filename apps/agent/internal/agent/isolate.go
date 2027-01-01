package agent

// Isolation: what a step runs for a project sees only that project. The server
// asks for it on each call (the project's setting) and this file builds it:
// bubblewrap on Linux, sandbox-exec on macOS.
//
// Inside it exist the system's programs and the tool folders of the PATH, read
// only, the project's folder, the folders a person freed for the project, and a
// home and a temporary folder that belong to the project. The person's own home,
// other projects and the sockets of other programs (Docker, ssh-agent) do not.
// The network is not touched.
//
// Auto Pilot's own git and gh run outside, because they use the person's
// credentials. So what would make git run a program (its configuration and its
// hooks) is read-only inside, and hooks are off in that git (hardenedGit).
//
// It is a fence against mistakes and against a program that looks around, not a
// virtual machine.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Isolation is what one call may see.
type Isolation struct {
	// The project's folder.
	Root string `json:"root"`
	// Folders or files a person freed for the project; "~/" is the home of who runs the agent.
	Extra []string `json:"extra"`
}

const maxExtra = 50

// fence is an isolation ready to run commands in: every path is real.
type fence struct {
	root  string
	extra []string
	home  string // stands for the home folder
	tmp   string // stands for /tmp
	// macOS: the system's own temporary and cache folders, which many tools use whatever TMPDIR says.
	user  userDirs
	bin   string // commands put before the system's own
	tools []string
	// git's folder when it is outside the project's (a worktree, a subfolder of a repository).
	git []string
	// Read-only although inside a folder that can be written.
	locked []string
	gitDir string
}

// view is these operations limited to an isolation: same jobs, smaller world.
func (o *Ops) view(i *Isolation) (*Ops, error) {
	if !CanIsolate() {
		return nil, deny("this agent cannot isolate commands (Linux needs bubblewrap allowed to create namespaces; Windows is not supported): install it, or turn the project's isolation off")
	}
	if len(i.Extra) > maxExtra {
		return nil, argError("too many folders in isolate.extra")
	}
	root, err := o.checkPath(i.Root)
	if err != nil {
		return nil, err
	}
	f, err := newFence(root, i.Extra)
	if err != nil {
		return nil, err
	}
	cfg := *o.cfg
	cfg.AllowedRoots = []string{root}
	for _, e := range f.extra {
		// The files the tools open stay inside what this machine allows.
		if _, err := o.checkPath(e); err == nil {
			cfg.AllowedRoots = append(cfg.AllowedRoots, e)
		}
	}
	v := *o
	v.cfg, v.fence = &cfg, f
	return &v, nil
}

func realHome() string {
	h, _ := os.UserHomeDir()
	if r, err := filepath.EvalSymlinks(h); err == nil {
		return r
	}
	return h
}

func realPath(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return filepath.Clean(p)
}

// holdsSecrets says whether a folder is, or contains, one that never goes in: the
// person's home as a whole and the agent's own folder (it has this machine's key).
func holdsSecrets(p string) bool {
	h, own := realHome(), realPath(Home())
	return (h != "" && isInside(p, h)) || isInside(p, own) || isInside(own, p)
}

var certEnv = regexp.MustCompile(`^(NODE_EXTRA_CA_CERTS|[A-Z_]*(CA_BUNDLE|CERT_FILE|CERT_DIR|CACERT|CAINFO|CA_FILE))$`)

var (
	fenceMu   sync.Mutex
	fenceSeen = map[string]string{} // home → the links it has
)

func newFence(root string, extra []string) (*fence, error) {
	if holdsSecrets(root) {
		return nil, deny("the project's folder holds the home or the agent's folder: it cannot be isolated")
	}
	sum := sha256.Sum256([]byte(root))
	base := filepath.Join(Home(), "isolated", hex.EncodeToString(sum[:8]))
	f := &fence{root: root, home: filepath.Join(base, "home"), tmp: filepath.Join(base, "tmp"), tools: toolFolders()}
	userHome := realHome()
	links := map[string]string{}
	for _, d := range managerHomes {
		if p := filepath.Join(userHome, d); userHome != "" && exists(p) {
			links[d] = p
			f.tools = append(f.tools, realPath(p))
		}
	}
	// The certificates of a company's network, which the environment points to: public, and nothing downloads without them.
	for _, kv := range os.Environ() {
		if k, v, _ := strings.Cut(kv, "="); certEnv.MatchString(k) && filepath.IsAbs(v) && exists(v) && !holdsSecrets(realPath(v)) {
			f.tools = append(f.tools, filepath.Clean(v), realPath(v))
		}
	}
	for _, e := range extra {
		if e == "~" || strings.HasPrefix(e, "~/") {
			e = filepath.Join(userHome, e[1:])
		}
		if !filepath.IsAbs(e) {
			return nil, argError("isolate.extra needs absolute paths: " + e)
		}
		if !exists(e) {
			continue
		}
		real := realPath(e)
		if holdsSecrets(real) {
			return nil, deny("%s cannot be freed: it holds the whole home or the agent's folder", e)
		}
		f.extra = append(f.extra, real)
		if rel, err := filepath.Rel(userHome, filepath.Clean(e)); err == nil && !strings.HasPrefix(rel, "..") {
			links[rel] = real
		}
	}
	f.user = userDirsOf(filepath.Base(base))
	f.findGit()
	fenceMu.Lock()
	defer fenceMu.Unlock()
	for _, d := range []string{f.home, f.tmp} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	if runtime.GOOS == "darwin" {
		f.bin = filepath.Join(base, "bin")
		f.tools = append(f.tools, f.bin)
		if shim := filepath.Join(f.bin, "mktemp"); !exists(shim) {
			_ = os.MkdirAll(f.bin, 0o700)
			if err := os.WriteFile(shim, []byte(mktempShim), 0o700); err != nil {
				return nil, err
			}
		}
	}
	sig, _ := json.Marshal(links) // keys in order
	if fenceSeen[f.home] == string(sig) {
		return f, nil
	}
	_ = os.WriteFile(filepath.Join(base, "project"), []byte(root), 0o600)
	if err := linkHome(base, f.home, links); err != nil {
		return nil, err
	}
	copyGitIdentity(f.home)
	fenceSeen[f.home] = string(sig)
	return f, nil
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// linkHome makes the links of the project's home exactly these, so `~/x` of a
// freed folder or of a version manager is the real one.
func linkHome(base, home string, links map[string]string) error {
	list := filepath.Join(base, "links.json")
	var old []string
	if b, err := os.ReadFile(list); err == nil {
		_ = json.Unmarshal(b, &old)
	}
	for _, rel := range old {
		p := filepath.Join(home, rel)
		if st, err := os.Lstat(p); err == nil && st.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(p)
		}
	}
	// Parents first: a freed ~/.config holds a freed ~/.config/x.
	var names []string
	for rel := range links {
		names = append(names, rel)
	}
	slices.Sort(names)
	var made []string
	for _, rel := range names {
		if slices.ContainsFunc(made, func(m string) bool { return isInside(m, rel) }) {
			continue
		}
		p := filepath.Join(home, rel)
		// What commands left there while it was not freed belongs to this home only.
		// The folder above is checked first: it may be a link a command made.
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			return err
		}
		if !isInside(realPath(home), realPath(filepath.Dir(p))) {
			return deny("the project's home has a link out of it at %s", filepath.Dir(rel))
		}
		if err := os.RemoveAll(p); err != nil {
			return err
		}
		if err := os.Symlink(links[rel], p); err != nil {
			return err
		}
		made = append(made, rel)
	}
	b, _ := json.Marshal(made)
	return os.WriteFile(list, b, 0o600)
}

// copyGitIdentity gives the project's home the person's name in git, and nothing else of their configuration.
func copyGitIdentity(home string) {
	file := filepath.Join(home, ".gitconfig")
	if st, err := os.Lstat(file); err == nil && !st.Mode().IsRegular() {
		return // freed by the person, or not ours
	}
	for _, k := range []string{"user.name", "user.email", "init.defaultBranch"} {
		out, err := exec.Command("git", "config", "--global", "--get", k).Output()
		if v := strings.TrimSpace(string(out)); err == nil && v != "" {
			_ = exec.Command("git", "config", "--file", file, k, v).Run()
		}
	}
}

// CleanIsolated forgets the homes of projects whose folder is gone, and every temporary file. At the agent's start.
func CleanIsolated() {
	dirs, _ := filepath.Glob(filepath.Join(Home(), "isolated", "*"))
	for _, d := range dirs {
		_ = os.RemoveAll(filepath.Join(d, "tmp"))
		for _, u := range darwinDirs() {
			_ = os.RemoveAll(filepath.Join(u, "autopilot-"+filepath.Base(d)))
		}
		if b, err := os.ReadFile(filepath.Join(d, "project")); err == nil && !exists(string(b)) {
			// Some caches are read-only folders, which can't be emptied as they are.
			_ = filepath.WalkDir(d, func(p string, e os.DirEntry, err error) error {
				if err == nil && e.IsDir() {
					_ = os.Chmod(p, 0o700)
				}
				return nil
			})
			_ = os.RemoveAll(d)
		}
	}
}

// ---- tools -------------------------------------------------------------------------

// managerHomes are where version managers keep the versions they installed, which their
// commands look for in the home folder. They hold programs, no credentials.
var managerHomes = []string{".nvm", ".volta", ".rustup", ".pyenv", ".rbenv", ".nodenv", ".goenv", ".jenv", ".asdf", ".tool-versions", ".sdkman/candidates", ".local/share/mise", ".local/share/uv"}

func systemDirs() []string {
	if runtime.GOOS == "darwin" {
		return []string{"/System", "/usr", "/bin", "/sbin", "/opt", "/Library", "/Applications", "/private/etc", "/private/var/db", "/private/var/select", "/dev"}
	}
	return append([]string{"/nix", "/snap", "/home/linuxbrew", "/sys"}, terminalSystemDirs...)
}

func insideAny(dirs []string, p string) bool {
	return slices.ContainsFunc(dirs, func(d string) bool { return isInside(d, p) })
}

var (
	toolsMu   sync.Mutex
	toolsAt   time.Time
	toolsList []string
)

// toolFolders are the folders of the PATH outside the system's, with what their programs need beside them.
func toolFolders() []string {
	toolsMu.Lock()
	defer toolsMu.Unlock()
	if time.Since(toolsAt) > time.Minute {
		toolsList, toolsAt = findTools(filepath.SplitList(commandPATH()), systemDirs(), realHome()), time.Now()
	}
	return slices.Clone(toolsList)
}

func findTools(path, system []string, home string) []string {
	var out []string
	add := func(p string) {
		if !insideAny(system, p) && !insideAny(out, p) && !holdsSecrets(p) && exists(p) {
			out = append(out, p)
		}
	}
	// A tool installed under a prefix of its own (prefix/bin, prefix/lib) needs the prefix. The ones
	// in a prefix shared with the person's data bring only their programs and libraries.
	prefix := func(bin string) {
		up := filepath.Dir(bin)
		if filepath.Base(bin) != "bin" {
			add(bin)
			return
		}
		if up == home || filepath.Dir(up) == home || up == "/" {
			add(bin)
			for _, d := range []string{"lib", "libexec"} {
				if filepath.Dir(up) == home {
					add(filepath.Join(up, d))
				}
			}
			return
		}
		add(up)
	}
	for _, d := range path {
		if !filepath.IsAbs(d) || !exists(d) {
			continue
		}
		prefix(filepath.Clean(d))
		prefix(realPath(d))
		entries, err := os.ReadDir(d)
		if err != nil || insideAny(system, realPath(d)) {
			continue
		}
		for _, e := range entries {
			if e.Type()&os.ModeSymlink == 0 {
				continue
			}
			if to, err := filepath.EvalSymlinks(filepath.Join(d, e.Name())); err == nil {
				prefix(filepath.Dir(to))
			}
		}
	}
	return out
}

// ---- git ---------------------------------------------------------------------------

func (f *fence) findGit() {
	for d := f.root; ; d = filepath.Dir(d) {
		p := filepath.Join(d, ".git")
		if st, err := os.Lstat(p); err == nil {
			dir := p
			if st.Mode().IsRegular() {
				f.locked = append(f.locked, p)
				b, _ := os.ReadFile(p)
				dir = under(d, strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(b)), "gitdir:")))
			}
			common := dir
			if b, err := os.ReadFile(filepath.Join(dir, "commondir")); err == nil {
				common = under(dir, strings.TrimSpace(string(b)))
			}
			common = realPath(common)
			// Only what really is a git folder: a file the project brings must not point anywhere else.
			if holdsSecrets(common) || !exists(filepath.Join(common, "objects")) || !exists(filepath.Join(common, "HEAD")) {
				return
			}
			f.gitDir = common
			if !isInside(f.root, common) {
				f.git = append(f.git, common)
				if !isInside(f.root, p) {
					f.git = append(f.git, p)
				}
			}
			break
		}
		if filepath.Dir(d) == d {
			return
		}
	}
	hooks := filepath.Join(f.gitDir, "hooks")
	_ = os.MkdirAll(hooks, 0o755) // so there is something to lock
	f.locked = append(f.locked, filepath.Join(f.gitDir, "config"), hooks)
	for _, pattern := range []string{
		filepath.Join(f.gitDir, "config.worktree"),
		filepath.Join(f.gitDir, "worktrees", "*", "commondir"),
		filepath.Join(f.gitDir, "worktrees", "*", "config.worktree"),
		filepath.Join(f.root, ".autopilot", "worktrees", "*", ".git"),
	} {
		found, _ := filepath.Glob(pattern)
		f.locked = append(f.locked, found...)
	}
	f.locked = slices.DeleteFunc(f.locked, func(p string) bool { return !exists(p) || realPath(p) != p })
}

func under(dir, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(dir, p)
}

// hardenedGit turns off, for Auto Pilot's own git in an isolated project, what a file of the project could make it run.
func hardenedGit(env map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range env {
		out[k] = v
	}
	n, _ := strconv.Atoi(out["GIT_CONFIG_COUNT"])
	for _, kv := range [][2]string{{"core.hooksPath", os.DevNull}, {"core.fsmonitor", "false"}} {
		out[fmt.Sprintf("GIT_CONFIG_KEY_%d", n)], out[fmt.Sprintf("GIT_CONFIG_VALUE_%d", n)] = kv[0], kv[1]
		n++
	}
	out["GIT_CONFIG_COUNT"] = strconv.Itoa(n)
	return out
}

// ours says whether a call is Auto Pilot's own git or gh, which runs outside.
func (a *ExecArgs) ours() bool {
	return len(a.Argv) > 0 && (a.Argv[0] == "git" || a.Argv[0] == "gh")
}

// ---- the sandbox ---------------------------------------------------------------------

// Sockets and buses of other programs, which do not exist inside.
var outsideEnv = map[string]bool{"SSH_AUTH_SOCK": true, "SSH_AGENT_PID": true, "DBUS_SESSION_BUS_ADDRESS": true, "XDG_RUNTIME_DIR": true, "DOCKER_HOST": true, "TMPDIR": true, "TMP": true, "TEMP": true, "HOME": true, "XAUTHORITY": true}

// env is a command's environment inside: the project's home instead of the person's, in every variable that points there.
func (f *fence) env(env []string) []string {
	h, _ := os.UserHomeDir()
	var out []string
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		if outsideEnv[k] {
			continue
		}
		if k == "PATH" && f.bin != "" {
			v = f.bin + ":" + v
		}
		if k != "PATH" && h != "" && strings.HasPrefix(v, h+"/") && !f.sees(v) {
			v = f.home + v[len(h):]
		}
		out = append(out, k+"="+v)
	}
	out = append(out, "HOME="+f.home)
	if runtime.GOOS == "darwin" {
		out = append(out, f.appleEnv()...)
	}
	return out
}

// userDirs are the folders macOS gives each user under /private/var/folders (confstr). Every program of
// the person shares them, so the project gets a folder of its own inside each, through the suffix the system
// reads from the environment. Apple's own commands ignore it and stay shut out of the shared folders, where other
// programs keep their files: appleEnv and mktempShim send the ones that matter elsewhere.
type userDirs struct {
	suffix string
	// What can be written there.
	dirs []string
}

const dirSuffixEnv = "DIRHELPER_USER_DIR_SUFFIX"

var darwinDirs = sync.OnceValue(func() []string {
	if runtime.GOOS != "darwin" {
		return nil
	}
	var out []string
	for _, k := range []string{"DARWIN_USER_TEMP_DIR", "DARWIN_USER_CACHE_DIR"} {
		if b, err := exec.Command("/usr/bin/getconf", k).Output(); err == nil && strings.HasPrefix(strings.TrimSpace(string(b)), "/") {
			out = append(out, realPath(strings.TrimSpace(string(b))))
		}
	}
	return out
})

func userDirsOf(id string) userDirs {
	u := userDirs{suffix: "autopilot-" + id}
	for _, d := range darwinDirs() {
		own := filepath.Join(d, u.suffix)
		if os.MkdirAll(own, 0o700) == nil {
			u.dirs = append(u.dirs, own)
		}
	}
	return u
}

// mktempShim is macOS's mktemp made to follow TMPDIR, as it does on Linux.
const mktempShim = `#!/bin/sh
d= q= u= t= p=
while getopts dqut:p: o 2>/dev/null; do
  case $o in
    d) d=-d ;; q) q=-q ;; u) u=-u ;; t) t=$OPTARG ;; p) p=$OPTARG ;;
    *) exec /usr/bin/mktemp "$@" ;;
  esac
done
shift $((OPTIND - 1))
[ $# -gt 0 ] && exec /usr/bin/mktemp $d $q $u ${p:+-p "$p"} "$@"
dir=${p:-${TMPDIR:-/tmp}}
exec /usr/bin/mktemp $d $q $u "${dir%/}/${t:-tmp}.XXXXXXXXXX"
`

// appleEnv keeps the caches of Apple's compilers in the project's home.
func (f *fence) appleEnv() []string {
	return []string{"TMPDIR=" + f.tmp + "/", dirSuffixEnv + "=" + f.user.suffix, "CLANG_MODULE_CACHE_PATH=" + filepath.Join(f.home, "Library", "Caches", "clang"), "xcrun_nocache=1"}
}

func (f *fence) wrap(argv []string, cwd string) []string {
	if runtime.GOOS == "darwin" {
		return append([]string{"/usr/bin/sandbox-exec", "-p", f.profile()}, argv...)
	}
	// Its own user namespace: without it, /proc would lead to the files and the environment of the other processes.
	w := []string{"bwrap", "--unshare-user", "--die-with-parent", "--dev", "/dev", "--bind", "/proc", "/proc"}
	both := func(how string, paths ...string) {
		for _, p := range paths {
			w = append(w, how, p, p)
		}
	}
	both("--ro-bind-try", systemDirs()...)
	// Names are often looked up in a file that lives elsewhere.
	if r := realPath("/etc/resolv.conf"); !insideAny(systemDirs(), r) {
		both("--ro-bind-try", r)
	}
	w = append(w, "--bind", f.tmp, "/tmp")
	both("--ro-bind-try", f.tools...)
	both("--bind-try", f.extra...)
	both("--bind-try", f.git...)
	both("--bind", f.home, f.root)
	if f.gitDir != "" {
		both("--bind-try", f.gitDir) // a mount of its own: it can't be moved away and replaced
	}
	both("--ro-bind-try", f.locked...)
	// The folders that lead to the ones above exist only here: writing in them fails instead of being lost.
	w = append(w, "--remount-ro", "/", "--chdir", cwd, "--")
	return append(w, argv...)
}

func sbQuote(p string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(p) + `"`
}

// profile is the isolation in the language of sandbox-exec. The last rule that applies to something wins.
func (f *fence) profile() string {
	var b strings.Builder
	rule := func(head, kind string, paths ...string) {
		if len(paths) == 0 {
			return
		}
		fmt.Fprintf(&b, "(%s", head)
		for _, p := range paths {
			fmt.Fprintf(&b, " (%s %s)", kind, sbQuote(p))
		}
		b.WriteString(")\n")
	}
	write := slices.Concat([]string{f.root, f.home, f.tmp, "/private/tmp"}, f.extra, f.git, f.user.dirs)
	b.WriteString("(version 1)\n(allow default)\n(deny file-write*)\n")
	rule("deny file-read*", "subpath", "/Users", "/Volumes", "/private/var/folders", "/private/var/root", "/private/var/mobile", realPath(Home()))
	rule("deny file-read*", "subpath", f.hide()...)
	// A program finds where it is by looking at each folder above.
	up := map[string]bool{}
	for _, p := range slices.Concat(write, f.tools) {
		for d := filepath.Dir(p); d != "/" && d != "."; d = filepath.Dir(d) {
			up[d] = true
		}
	}
	var above []string
	for d := range up {
		above = append(above, d)
	}
	slices.Sort(above)
	rule("allow file-read-metadata", "literal", above...)
	rule("allow file-read*", "subpath", f.tools...)
	rule("allow file-read* file-write*", "subpath", write...)
	b.WriteString(`(allow file-write* (regex #"^/dev/(null|zero|tty.*|pty.*|ptmx|fd/.*|stdout|stderr|dtracehelper)$"))` + "\n")
	// The ssh-agent's socket.
	b.WriteString(`(deny file-read* file-write* (regex #"^/private/tmp/com\.apple\.launchd\."))` + "\n")
	rule("deny file-write*", "subpath", f.locked...)
	if f.gitDir != "" {
		rule("deny file-write-unlink", "literal", f.gitDir)
	}
	// Docker, the ssh-agent and the like answer on sockets in files; names and logs of the system too.
	b.WriteString("(deny network-outbound (remote unix-socket))\n")
	b.WriteString("(allow network-outbound")
	for _, p := range write {
		fmt.Fprintf(&b, " (remote unix-socket (subpath %s))", sbQuote(p))
	}
	b.WriteString(` (remote unix-socket (path-literal "/private/var/run/mDNSResponder")) (remote unix-socket (path-literal "/private/var/run/syslog")))` + "\n")
	b.WriteString(`(deny network-outbound (remote unix-socket (path-regex #"^/private/tmp/com\.apple\.launchd\.")))` + "\n")
	// Asking another program to do it: the keychain, AppleScript, opening an app.
	b.WriteString(`(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))` + "\n")
	b.WriteString("(deny appleevent-send)\n(deny lsopen)\n(deny job-creation)\n")
	return b.String()
}

// hide are the folders this machine allows, which may be outside the usual places.
func (f *fence) hide() []string {
	pathMu.Lock()
	defer pathMu.Unlock()
	return slices.DeleteFunc(slices.Clone(allowedForPATH), func(p string) bool { return p == "/" })
}

// sees says whether a path exists inside.
func (f *fence) sees(p string) bool {
	return insideAny(systemDirs(), p) || insideAny(f.tools, p) || insideAny(f.extra, p) || insideAny(f.git, p) || insideAny(f.user.dirs, p) ||
		insideAny([]string{f.root, f.home, f.tmp, "/tmp", "/private/tmp", "/proc", "/dev"}, p)
}

var pathInText = regexp.MustCompile(`/[^\s'"` + "`" + `:;,()<>|\[\]{}*?$&=]+`)

// missed tells, after a command failed, which folders it named that exist on this machine and not inside.
func (f *fence) missed(text string) string {
	h := realHome()
	var found []string
	for _, p := range pathInText.FindAllString(text, 2000) {
		p = filepath.Clean(strings.TrimRight(p, "."))
		if isInside(f.home, p) {
			if exists(p) {
				continue
			}
			p = h + p[len(f.home):]
		}
		if f.sees(p) || !exists(p) || isInside(p, h) || p == "/" || isInside(realPath(Home()), p) {
			continue
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() && filepath.Dir(p) != h {
			p = filepath.Dir(p)
		}
		if !slices.Contains(found, p) {
			if found = append(found, p); len(found) == 3 {
				break
			}
		}
	}
	if len(found) == 0 {
		return ""
	}
	return fmt.Sprintf("\n[Auto Pilot] fora do que os comandos deste projeto enxergam: %s. Uma pessoa pode liberar em Configurações.\n", strings.Join(found, ", "))
}

var isolateOnce = sync.OnceValue(func() bool {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" || runtime.GOOS == "linux" && !has("bwrap") {
		return false
	}
	dir, err := os.MkdirTemp("", "ap-isolate-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(dir)
	dir = realPath(dir)
	for _, d := range []string{"project", "home", "tmp"} {
		_ = os.Mkdir(filepath.Join(dir, d), 0o700)
	}
	f := &fence{root: filepath.Join(dir, "project"), home: filepath.Join(dir, "home"), tmp: filepath.Join(dir, "tmp")}
	argv := f.wrap([]string{"/bin/sh", "-c", "echo ok > ok"}, f.root)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = f.root
	return cmd.Run() == nil && exists(filepath.Join(f.root, "ok"))
})

// CanIsolate says whether this machine really isolates a command: it is tried once.
func CanIsolate() bool { return isolateOnce() }
