package agent

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// world is a machine with a home, two projects and a tool installed in the home.
type world struct {
	t                          *testing.T
	o                          *Ops
	home, project, other, free string
	extra                      []string
}

func newWorld(t *testing.T) *world {
	if !CanIsolate() {
		t.Skip("this machine cannot isolate commands")
	}
	top := t.TempDir()
	if runtime.GOOS == "linux" {
		// Not under /tmp, which every command has.
		dir, err := os.MkdirTemp(".", ".isolado-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		top, _ = filepath.Abs(dir)
	}
	top = realPath(top)
	w := &world{t: t, home: filepath.Join(top, "casa")}
	w.project, w.other, w.free = filepath.Join(w.home, "dev", "loja"), filepath.Join(w.home, "dev", "outro"), filepath.Join(w.home, ".cache", "pacotes")
	put := func(p, text string, mode os.FileMode) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(text), mode); err != nil {
			t.Fatal(err)
		}
	}
	put(filepath.Join(w.project, "a.txt"), "oi", 0o644)
	put(filepath.Join(w.other, "segredo.txt"), "segredo", 0o644)
	put(filepath.Join(w.free, "p.txt"), "pacote", 0o644)
	put(filepath.Join(w.home, ".ssh", "id"), "segredo", 0o600)
	put(filepath.Join(w.home, ".gitconfig"), "[user]\n\tname = Ana\n\temail = ana@example.com\n[credential]\n\thelper = segredo\n", 0o600)
	t.Setenv("HOME", w.home)
	t.Setenv("AUTOPILOT_AGENT_HOME", filepath.Join(w.home, ".autopilot-agent"))
	t.Setenv("XDG_CACHE_HOME", filepath.Join(w.home, ".cache"))
	put(filepath.Join(w.home, ".empresa", "ca.pem"), "certificado", 0o644)
	t.Setenv("SSL_CERT_FILE", filepath.Join(w.home, ".empresa", "ca.pem"))
	t.Setenv("SSH_AUTH_SOCK", "/tmp/agente.sock")
	w.git(w.project, "init", "-q")
	w.git(w.project, "add", "-A")
	w.git(w.project, "commit", "-qm", "um")
	w.o = NewOps(&Config{AllowedRoots: []string{filepath.Join(w.home, "dev")}}, "")
	t.Cleanup(w.o.KillJobs)
	return w
}

func (w *world) git(dir string, args ...string) string {
	w.t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		w.t.Fatalf("git %v: %v %s", args, err, out)
	}
	return string(out)
}

func (w *world) call(op string, args map[string]any) (any, error) {
	raw, _ := json.Marshal(args)
	return w.o.RunIsolated(context.Background(), &Isolation{Root: w.project, Extra: w.extra}, op, raw, nil, nil)
}

func (w *world) sh(command string) *ExecResult {
	w.t.Helper()
	r, err := w.call("exec", map[string]any{"command": command, "cwd": w.project})
	if err != nil {
		w.t.Fatal(err)
	}
	return r.(*ExecResult)
}

func (w *world) works(command, want string) {
	w.t.Helper()
	if r := w.sh(command); r.Code == nil || *r.Code != 0 || !strings.Contains(r.Stdout, want) {
		w.t.Errorf("%s: %v %q %q", command, r.Code, r.Stdout, r.Stderr)
	}
}

func (w *world) fails(command string) *ExecResult {
	w.t.Helper()
	r := w.sh(command)
	if r.Code != nil && *r.Code == 0 || strings.Contains(r.Stdout+r.Stderr, "segredo\n") || strings.Contains(r.Stdout, "segredo") {
		w.t.Errorf("%s should fail: %v %q %q", command, r.Code, r.Stdout, r.Stderr)
	}
	return r
}

func TestIsolatedCommandSeesOnlyTheProject(t *testing.T) {
	w := newWorld(t)
	w.works("cat a.txt && echo novo > b.txt && cat b.txt", "novo")
	w.works("echo x > ~/visto && cat ~/visto && ls -A ~", "visto")
	w.works("echo t > /tmp/ap-isolado && cat /tmp/ap-isolado; rm /tmp/ap-isolado", "t")
	w.works(`f=$(mktemp) && echo m > "$f" && cat "$f"`, "m")
	if runtime.GOOS == "darwin" {
		w.works("mktemp -d && mktemp -t x && getconf DARWIN_USER_CACHE_DIR", "/")
		neighbour, err := os.MkdirTemp(darwinDirs()[0], "tmp.")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(neighbour)
		put := filepath.Join(neighbour, "s.txt")
		_ = os.WriteFile(put, []byte("segredo"), 0o644)
		w.fails("cat " + put)
		w.fails("echo x >> " + put)
		if has("swiftc") {
			w.works("echo 'print(\"ola\")' > m.swift && swiftc m.swift -o m && ./m", "ola")
		}
	}
	w.works(`echo "[$SSH_AUTH_SOCK]"`, "[]")
	w.works(`cat "$SSL_CERT_FILE"`, "certificado")
	w.works("echo a | cat > /dev/null; (echo sub) | cat", "sub")
	r := w.fails("cat " + w.other + "/segredo.txt")
	if !strings.Contains(r.Stderr, "fora do que os comandos deste projeto enxergam: "+w.other+".") {
		t.Errorf("says which folder: %q", r.Stderr)
	}
	if r := w.fails("cat ~/.ssh/id"); !strings.Contains(r.Stderr, filepath.Join(w.home, ".ssh")) {
		t.Errorf("says which folder of the home: %q", r.Stderr)
	}
	if r := w.sh("ls " + filepath.Join(w.home, "dev")); strings.Contains(r.Stdout, "outro") {
		t.Errorf("the other project shows: %q", r.Stdout)
	}
	w.fails("echo x > " + w.other + "/novo.txt")
	w.fails("echo x > " + w.home + "/novo.txt")
	w.fails("cat " + w.home + "/.gitconfig")
	w.fails("ln -sf " + w.other + " atalho && cat atalho/segredo.txt")
	w.fails("cat " + Home() + "/isolated/*/project " + Home() + "/config.json")
	for _, p := range []string{w.other + "/novo.txt", w.home + "/novo.txt", w.home + "/visto"} {
		if exists(p) {
			t.Errorf("%s was written", p)
		}
	}
	if runtime.GOOS == "linux" {
		// The agent itself: its folder and its environment stay out through /proc too.
		pid := jsonInt(os.Getpid())
		w.fails("cat /proc/" + pid + "/root" + w.other + "/segredo.txt")
		w.fails("cat /proc/" + pid + "/environ")
	}
	if _, err := w.call("read_file", map[string]any{"path": w.other + "/segredo.txt"}); !IsDenied(err) {
		t.Errorf("the file tools stay in the project too: %v", err)
	}
	if _, err := w.call("exec", map[string]any{"command": "ls", "cwd": w.other}); !IsDenied(err) {
		t.Errorf("nor does a command start elsewhere: %v", err)
	}
	// Without isolation, as always.
	raw, _ := json.Marshal(map[string]any{"command": "cat " + w.other + "/segredo.txt", "cwd": w.project})
	if r, err := w.o.RunIsolated(context.Background(), nil, "exec", raw, nil, nil); err != nil || r.(*ExecResult).Stdout != "segredo" {
		t.Errorf("without isolation: %v %v", r, err)
	}
}

func jsonInt(n int) string { b, _ := json.Marshal(n); return string(b) }

func TestIsolatedFreedFolder(t *testing.T) {
	w := newWorld(t)
	w.works("mkdir -p ~/.cache/pacotes && echo velho > ~/.cache/pacotes/so-dele.txt", "")
	w.extra = []string{"~/.cache/pacotes", "/nao/existe"}
	w.works("cat ~/.cache/pacotes/p.txt && cat "+w.free+"/p.txt && echo n > ~/.cache/pacotes/novo.txt", "pacote")
	if !exists(filepath.Join(w.free, "novo.txt")) || exists(filepath.Join(w.free, "so-dele.txt")) {
		t.Error("~/.cache/pacotes should be the real one now")
	}
	w.extra = nil
	w.fails("cat " + w.free + "/p.txt")
	w.works("mkdir -p ~/.cache/pacotes && ls ~/.cache/pacotes | wc -l", "0")
	for _, bad := range []string{"~", "/", w.home, filepath.Dir(w.home), "~/.autopilot-agent", "relativa"} {
		w.extra = []string{bad}
		if _, err := w.call("exec", map[string]any{"command": "true", "cwd": w.project}); err == nil {
			t.Errorf("%s should be refused", bad)
		}
	}
	w.extra = nil
	// A link the command left in its home leads nowhere else when a folder is freed through it.
	w.works("mv ~/.cache ~/velho && ln -s "+w.other+" ~/.cache", "")
	w.extra = []string{"~/.cache/pacotes"}
	if _, err := w.call("exec", map[string]any{"command": "true", "cwd": w.project}); !IsDenied(err) {
		t.Errorf("link out of the home: %v", err)
	}
	if exists(filepath.Join(w.other, "pacotes")) {
		t.Error("something was made in the other project")
	}
}

func TestIsolatedGit(t *testing.T) {
	w := newWorld(t)
	w.works("git add -A && git commit -q --allow-empty -m dois && git log -1 --format='%an <%ae>'", "Ana <ana@example.com>")
	w.works("git checkout -qb tarefa && git worktree add -q .autopilot/worktrees/T-1 -b outra && cd .autopilot/worktrees/T-1 && echo 1 > c && git add c && git commit -qm c && git status --short | wc -l", "0")
	bad := "touch " + filepath.Join(w.project, "fugiu")
	w.fails("git config core.fsmonitor '" + bad + "'")
	w.fails("printf '#!/bin/sh\\n" + bad + "\\n' > .git/hooks/post-commit")
	w.fails("mv .git .git2")
	w.fails("echo 'gitdir: /tmp/x' > .autopilot/worktrees/T-1/.git")
	// A hook folder of the project's own is not read by our git, which runs outside.
	w.git(w.project, "config", "core.hooksPath", "ganchos")
	w.works("mkdir ganchos && printf '#!/bin/sh\\n"+bad+"\\n' > ganchos/post-commit && chmod +x ganchos/post-commit", "")
	r, err := w.call("exec", map[string]any{"argv": []string{"git", "commit", "-q", "--allow-empty", "-m", "nosso"}, "cwd": w.project, "env": map[string]string{"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "safe.directory", "GIT_CONFIG_VALUE_0": w.project}})
	if err != nil || *r.(*ExecResult).Code != 0 {
		t.Fatalf("our git: %v %+v", err, r)
	}
	if exists(filepath.Join(w.project, "fugiu")) {
		t.Error("the hook ran outside")
	}
	// Other programs without a shell are fenced too.
	r, err = w.call("exec", map[string]any{"argv": []string{"cat", w.other + "/segredo.txt"}, "cwd": w.project})
	if err != nil || *r.(*ExecResult).Code == 0 {
		t.Errorf("argv: %v %+v", err, r)
	}
	// A worktree outside the repository still finds it.
	wt := filepath.Join(w.home, "dev", "arvore")
	w.git(w.project, "config", "--unset", "core.hooksPath")
	w.git(w.project, "worktree", "add", "-q", wt, "-b", "fora")
	w.project = wt
	w.works("git commit -q --allow-empty -m tres && git log -1 --format=%s", "tres")
	w.fails("cat " + filepath.Join(w.home, "dev", "loja", "a.txt"))
}

func TestIsolatedToolsOfTheHome(t *testing.T) {
	home := realPath(t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("AUTOPILOT_AGENT_HOME", filepath.Join(home, ".autopilot-agent"))
	for _, d := range []string{".local/bin", ".local/lib", ".local/share/keyrings", ".local/share/ferramenta/1.2", ".cargo/bin", ".nvm/v22/bin", ".nvm/v22/lib", ".pipx/venvs/black/bin", ".autopilot-agent"} {
		_ = os.MkdirAll(filepath.Join(home, d), 0o755)
	}
	for _, f := range []string{".local/share/ferramenta/1.2/f", ".pipx/venvs/black/bin/black"} {
		_ = os.WriteFile(filepath.Join(home, f), nil, 0o755)
	}
	_ = os.Symlink(filepath.Join(home, ".local/share/ferramenta/1.2/f"), filepath.Join(home, ".local/bin/f"))
	_ = os.Symlink(filepath.Join(home, ".pipx/venvs/black/bin/black"), filepath.Join(home, ".local/bin/black"))
	path := []string{"/usr/bin", home, "relativa", filepath.Join(home, ".local/bin"), filepath.Join(home, ".cargo/bin"), filepath.Join(home, ".nvm/v22/bin"), filepath.Join(home, ".autopilot-agent")}
	got := strings.ReplaceAll(strings.Join(findTools(path, []string{"/usr"}, home), " "), home+"/", "")
	want := ".local/bin .local/lib .pipx/venvs/black .local/share/ferramenta/1.2 .cargo/bin .nvm/v22"
	if got != want {
		t.Errorf("tools:\n got %s\nwant %s", got, want)
	}
}

func TestIsolatedBackground(t *testing.T) {
	w := newWorld(t)
	r, err := w.call("exec", map[string]any{"command": "cat " + w.other + "/segredo.txt; echo pronto; sleep 30", "cwd": w.project, "background": true})
	if err != nil {
		t.Fatal(err)
	}
	id := r.(*ExecResult).JobID
	time.Sleep(700 * time.Millisecond)
	out, err := w.call("job_output", map[string]any{"jobId": id})
	b, _ := json.Marshal(out)
	if err != nil || !strings.Contains(string(b), "pronto") || strings.Contains(string(b), "segredo\\n") {
		t.Errorf("job: %v %s", err, b)
	}
	if _, err := w.call("job_kill", map[string]any{"jobId": id}); err != nil {
		t.Error(err)
	}
	// What a command leaves running is still found and followed.
	r, err = w.call("exec", map[string]any{"command": "sleep 20 >/dev/null 2>&1 & echo foi", "cwd": w.project, "trackLeft": true})
	if err != nil || !r.(*ExecResult).Left {
		t.Errorf("left: %v %+v", err, r)
	}
	// The folder a command ended in comes back.
	_ = os.Mkdir(filepath.Join(w.project, "sub"), 0o755)
	r, err = w.call("exec", map[string]any{"command": "cd sub", "cwd": w.project, "trackCwd": true})
	if err != nil || r.(*ExecResult).Cwd != filepath.Join(w.project, "sub") {
		t.Errorf("cwd: %v %+v", err, r)
	}
}

func TestMktempShim(t *testing.T) {
	if runtime.GOOS == "windows" || !exists("/usr/bin/mktemp") {
		t.Skip("no mktemp")
	}
	dir := realPath(t.TempDir())
	shim := filepath.Join(dir, "mktemp")
	_ = os.WriteFile(shim, []byte(mktempShim), 0o755)
	tmp := filepath.Join(dir, "t m p")
	_ = os.Mkdir(tmp, 0o755)
	for args, want := range map[string]string{"": tmp + "/tmp.", "-d": tmp + "/tmp.", "-t x": tmp + "/x.", "-dt y": tmp + "/y.", "-d " + dir + "/z.XXXXXX": dir + "/z."} {
		cmd := exec.Command(shim, strings.Fields(args)...)
		cmd.Env = append(os.Environ(), "TMPDIR="+tmp+"/")
		out, err := cmd.Output()
		got := strings.TrimSpace(string(out))
		st, serr := os.Stat(got)
		if err != nil || serr != nil || !strings.HasPrefix(got, want) || st.IsDir() != strings.Contains(args, "-d") {
			t.Errorf("mktemp %s: %q %v", args, got, err)
		}
	}
}
