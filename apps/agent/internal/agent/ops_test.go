package agent

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func tempRoot(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func run(t *testing.T, o *Ops, op string, args any) (any, error) {
	t.Helper()
	b, _ := json.Marshal(args)
	return o.Run(context.Background(), op, b, nil, nil)
}

func TestPolicy(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	if _, err := run(t, o, "read_file", map[string]any{"path": "/etc/hostname"}); !IsDenied(err) {
		t.Fatalf("outside root: %v", err)
	}
	os.WriteFile(filepath.Join(root, ".env"), []byte("X=1"), 0o600)
	if _, err := run(t, o, "read_file", map[string]any{"path": filepath.Join(root, ".env")}); !IsDenied(err) {
		t.Fatalf(".env: %v", err)
	}
	os.Symlink("/etc", filepath.Join(root, "link"))
	if _, err := run(t, o, "write_file", map[string]any{"path": filepath.Join(root, "link", "x"), "content": "x"}); !IsDenied(err) {
		t.Fatalf("symlink escape: %v", err)
	}
	if _, err := run(t, o, "exec", map[string]any{"command": "sudo true", "cwd": root}); !IsDenied(err) {
		t.Fatalf("risky: %v", err)
	}
	if _, err := run(t, o, "remove", map[string]any{"path": root, "recursive": true}); !IsDenied(err) {
		t.Fatalf("remove root: %v", err)
	}
	// An argv runs without a shell: text in an argument is not a command.
	if _, err := run(t, o, "exec", map[string]any{"argv": []string{"echo", "Release v1\n\nThen run `sudo systemctl restart app`; ssh host"}, "cwd": root}); err != nil {
		t.Fatalf("argv with risky words in an argument: %v", err)
	}
	if _, err := run(t, o, "exec", map[string]any{"argv": []string{"git", "push", "origin", "main"}, "cwd": root}); !IsDenied(err) || !strings.Contains(err.Error(), "git push origin main") {
		t.Fatalf("argv git push must be refused and named: %v", err)
	}
	if _, err := run(t, o, "exec", map[string]any{"argv": []string{"sh", "-c", "sudo true"}, "cwd": root}); !IsDenied(err) {
		t.Fatalf("argv sh -c sudo: %v", err)
	}
	if _, err := run(t, o, "exec", map[string]any{"cwd": root}); err == nil || IsDenied(err) {
		t.Fatalf("missing command must be an argument error: %v", err)
	}
}

func TestFilesAndExec(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, filepath.Join(root, "audit.jsonl"))
	f := filepath.Join(root, "a", "b.txt")
	w, err := run(t, o, "write_file", map[string]any{"path": f, "content": "um\ndois\ntrês\n", "expectedSha256": nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := run(t, o, "write_file", map[string]any{"path": f, "content": "x", "expectedSha256": nil}); err == nil {
		t.Fatal("must refuse to overwrite an existing file when it must not exist")
	}
	r, err := run(t, o, "read_file", map[string]any{"path": f, "offset": 2, "limit": 1})
	if err != nil {
		t.Fatal(err)
	}
	rr := r.(*ReadFileResult)
	if rr.Content != "dois" || *rr.TotalLines != 4 || rr.Sha256 != w.(*WriteFileResult).Sha256 {
		t.Fatalf("read: %+v", rr)
	}
	if _, err := run(t, o, "edit_file", map[string]any{"path": f, "oldString": "dois", "newString": "2", "expectedSha256": rr.Sha256}); err != nil {
		t.Fatal(err)
	}
	g, err := run(t, o, "glob", map[string]any{"pattern": "**/*.txt", "path": root})
	if err != nil || len(g.(*GlobResult).Files) != 1 {
		t.Fatalf("glob: %v %v", g, err)
	}
	gr, err := run(t, o, "grep", map[string]any{"pattern": "^2$", "path": root, "mode": "content"})
	if err != nil || !strings.Contains(gr.(*GrepResult).Output, ":2:2") {
		t.Fatalf("grep: %+v %v", gr, err)
	}
	var streamed strings.Builder
	b, _ := json.Marshal(map[string]any{"command": "cat b.txt; cd ..; echo erro >&2; (exit 3)", "cwd": filepath.Join(root, "a"), "trackCwd": true})
	e, err := o.Run(context.Background(), "exec", b, nil, func(s, c string) { streamed.WriteString(c) })
	if err != nil {
		t.Fatal(err)
	}
	er := e.(*ExecResult)
	if *er.Code != 3 || er.Stdout != "um\n2\ntrês\n" || er.Stderr != "erro\n" || er.Cwd != root || !strings.Contains(streamed.String(), "erro") {
		t.Fatalf("exec: %+v", er)
	}
	to, _ := run(t, o, "exec", map[string]any{"command": "sleep 5", "cwd": root, "timeoutMs": 200})
	if !to.(*ExecResult).TimedOut {
		t.Fatal("timeout")
	}
	bg, _ := run(t, o, "exec", map[string]any{"command": "echo oi", "cwd": root, "background": true})
	id := bg.(*ExecResult).JobID
	var got strings.Builder
	for {
		j, err := run(t, o, "job_output", map[string]any{"jobId": id})
		if err != nil {
			t.Fatal(err)
		}
		jr := j.(*JobOutputResult)
		got.WriteString(jr.Stdout)
		if !jr.Running {
			if got.String() != "oi\n" || *jr.Code != 0 {
				t.Fatalf("job: %+v", jr)
			}
			break
		}
	}
	audit, _ := os.ReadFile(filepath.Join(root, "audit.jsonl"))
	if !strings.Contains(string(audit), `"op":"write_file"`) {
		t.Fatalf("audit: %s", audit)
	}
	out, _ := json.Marshal(er)
	if !strings.Contains(string(out), `"signal":null`) {
		t.Fatalf("signal must be null: %s", out)
	}
}

func gitT(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", cwd}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %s", args, out)
	}
	return strings.TrimSpace(string(out))
}

func TestDeploy(t *testing.T) {
	var healthyNow atomic.Bool
	healthyNow.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if healthyNow.Load() {
			w.WriteHeader(200)
		} else {
			w.WriteHeader(503)
		}
	}))
	defer srv.Close()
	root := tempRoot(t)
	out := t.TempDir()
	ws := filepath.Join(root, "blog")
	os.Mkdir(ws, 0o755)
	gitT(t, ws, "init", "-q", "-b", "main")
	gitT(t, ws, "config", "user.email", "t@t")
	gitT(t, ws, "config", "user.name", "t")
	for _, v := range []string{"1", "2"} {
		os.WriteFile(filepath.Join(ws, "VERSION"), []byte(v), 0o644)
		gitT(t, ws, "add", "-A")
		gitT(t, ws, "commit", "-qm", v)
		gitT(t, ws, "tag", "v0."+v+".0")
	}
	target := DeployTarget{
		Command:   "cp VERSION " + out + "/live && echo \"deploy $AUTOPILOT_TAG\"",
		HealthURL: srv.URL, Rollback: "cp VERSION " + out + "/live && echo \"rollback to $AUTOPILOT_TAG\"",
		HealthTries: 2, HealthDelayMs: 20,
	}
	o := NewOps(&Config{AllowedRoots: []string{root}, Deploy: map[string]DeployTarget{"blog": target}}, "")
	args := map[string]any{"projectKey": "blog", "version": "0.2.0", "tag": "v0.2.0", "previousTag": "v0.1.0"}

	r, err := run(t, o, "deploy", args)
	if err != nil {
		t.Fatal(err)
	}
	if d := r.(*DeployResult); !d.Deployed || !*d.Healthy || d.RolledBack {
		t.Fatalf("deploy: %+v", d)
	}
	if b, _ := os.ReadFile(filepath.Join(out, "live")); string(b) != "2" {
		t.Fatalf("live: %s", b)
	}
	if n := len(strings.Split(gitT(t, ws, "worktree", "list"), "\n")); n != 1 {
		t.Fatalf("worktrees left: %d", n)
	}

	healthyNow.Store(false)
	r, _ = run(t, o, "deploy", args)
	if d := r.(*DeployResult); d.Deployed || *d.Healthy || !d.RolledBack || !strings.Contains(d.Log, "rollback to v0.1.0") {
		t.Fatalf("rollback: %+v", d)
	}
	if b, _ := os.ReadFile(filepath.Join(out, "live")); string(b) != "1" {
		t.Fatalf("live after rollback: %s", b)
	}

	r, _ = run(t, NewOps(&Config{AllowedRoots: []string{root}}, ""), "deploy", args)
	if d := r.(*DeployResult); !d.Skipped || d.Deployed {
		t.Fatalf("skip: %+v", d)
	}
}

func TestTrafficCuts(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	f := filepath.Join(root, "min.js")
	os.WriteFile(f, []byte(strings.Repeat("ação", 1000)+"\nfim\n"), 0o644)

	// Long lines are cut here, not after the trip.
	r, err := run(t, o, "read_file", map[string]any{"path": f, "maxLineChars": 10})
	if err != nil {
		t.Fatal(err)
	}
	rf := r.(*ReadFileResult)
	if rf.Content != "açãoaçãoaç…\nfim\n" {
		t.Fatalf("cut: %q", rf.Content)
	}
	// A file the server already holds comes back as just its hash.
	r, _ = run(t, o, "read_file", map[string]any{"path": f, "ifSha256": rf.Sha256})
	if u := r.(*ReadFileResult); !u.Unchanged || u.Content != "" || u.Sha256 != rf.Sha256 {
		t.Fatalf("unchanged: %+v", u)
	}
	os.WriteFile(f, []byte("mudou\n"), 0o644)
	r, _ = run(t, o, "read_file", map[string]any{"path": f, "ifSha256": rf.Sha256})
	if u := r.(*ReadFileResult); u.Unchanged || u.Content != "mudou\n" {
		t.Fatalf("changed: %+v", u)
	}
	// Policy still comes first.
	os.WriteFile(filepath.Join(root, ".env"), []byte("X=1"), 0o600)
	if _, err := run(t, o, "read_file", map[string]any{"path": filepath.Join(root, ".env"), "ifSha256": "x"}); !IsDenied(err) {
		t.Fatalf(".env: %v", err)
	}

	// Searches stop at maxBytes.
	for i := range 200 {
		os.WriteFile(filepath.Join(root, fmt.Sprintf("arquivo-com-nome-comprido-%03d.txt", i)), []byte("agulha\n"), 0o644)
	}
	g, _ := run(t, o, "glob", map[string]any{"pattern": "*.txt", "path": root, "maxBytes": 2000})
	if gr := g.(*GlobResult); !gr.Truncated || len(strings.Join(gr.Files, "\n")) > 2000 || len(gr.Files) == 0 {
		t.Fatalf("glob: %d files, truncated %v", len(gr.Files), gr.Truncated)
	}
	s, _ := run(t, o, "grep", map[string]any{"pattern": "agulha", "path": root, "mode": "content", "maxBytes": 2000})
	if gr := s.(*GrepResult); !gr.Truncated || len(gr.Output) > 2000 || gr.Output == "" {
		t.Fatalf("grep: %d bytes, truncated %v", len(gr.Output), gr.Truncated)
	}

	// Live output stops at maxStream; the result keeps head and tail.
	var live strings.Builder
	b, _ := json.Marshal(map[string]any{"command": "seq 1 20000", "cwd": root, "maxStream": 5000})
	res, err := o.Run(context.Background(), "exec", b, nil, func(_, c string) { live.WriteString(c) })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(live.String(), "saída ao vivo cortada") || live.Len() > 5200 {
		t.Fatalf("live: %d bytes", live.Len())
	}
	if er := res.(*ExecResult); !er.liveCut || !strings.HasSuffix(strings.TrimSpace(er.Stdout), "20000") {
		t.Fatalf("result: cut=%v", er.liveCut)
	}
}

func TestLargeReads(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	// Text: whole lines up to maxContentBytes; the rest is for a read with offset.
	f := filepath.Join(root, "longo.txt")
	os.WriteFile(f, []byte(strings.Repeat(strings.Repeat("x", 99)+"\n", 3000)), 0o644)
	r, err := run(t, o, "read_file", map[string]any{"path": f, "limit": 2000, "maxContentBytes": 10_000})
	if err != nil {
		t.Fatal(err)
	}
	if rf := r.(*ReadFileResult); len(strings.Split(rf.Content, "\n")) != 100 || *rf.TotalLines != 3001 {
		t.Fatalf("lines: %d of %d", len(strings.Split(rf.Content, "\n")), *rf.TotalLines)
	}
	// Images: shrunk to the edge asked, JPEG when opaque.
	big := image.NewRGBA(image.Rect(0, 0, 2000, 1500))
	rand.Read(big.Pix)
	for i := 3; i < len(big.Pix); i += 4 {
		big.Pix[i] = 0xff
	}
	var b bytes.Buffer
	png.Encode(&b, big)
	img := filepath.Join(root, "foto.png")
	os.WriteFile(img, b.Bytes(), 0o644)
	r, err = run(t, o, "read_file", map[string]any{"path": img, "encoding": "base64", "maxBytes": 50 << 20, "maxImageEdge": 1568})
	if err != nil {
		t.Fatal(err)
	}
	rf := r.(*ReadFileResult)
	raw, _ := unb64(rf.Content)
	cfg, format, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || format != "jpeg" || cfg.Width != 1568 || cfg.Height != 1176 || rf.MimeType != "image/jpeg" || rf.Width != 1568 {
		t.Fatalf("shrunk: %v %s %dx%d %+v", err, format, cfg.Width, cfg.Height, rf.MimeType)
	}
	if rf.Sha256 != sha(b.Bytes()) || len(raw) >= b.Len()/2 {
		t.Fatalf("hash must be the file's; %d of %d bytes", len(raw), b.Len())
	}
	// Large in pixels but small in bytes (a flat screenshot): smaller as it is.
	var flat bytes.Buffer
	png.Encode(&flat, image.NewRGBA(image.Rect(0, 0, 4000, 3000)))
	os.WriteFile(filepath.Join(root, "liso.png"), flat.Bytes(), 0o644)
	r, _ = run(t, o, "read_file", map[string]any{"path": filepath.Join(root, "liso.png"), "encoding": "base64", "maxBytes": 50 << 20, "maxImageEdge": 1568})
	if raw, _ := unb64(r.(*ReadFileResult).Content); len(raw) > flat.Len() {
		t.Fatalf("flat: sent %d bytes for a %d-byte file", len(raw), flat.Len())
	}
	// A small image goes as it is.
	var s bytes.Buffer
	png.Encode(&s, image.NewRGBA(image.Rect(0, 0, 10, 10)))
	small := filepath.Join(root, "icone.png")
	os.WriteFile(small, s.Bytes(), 0o644)
	r, _ = run(t, o, "read_file", map[string]any{"path": small, "encoding": "base64", "maxImageEdge": 1568})
	if rf := r.(*ReadFileResult); rf.MimeType != "" || rf.Content != b64(s.Bytes()) {
		t.Fatalf("small: %+v", rf.MimeType)
	}
}

func TestFullOutputStaysOnMachine(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	path := filepath.Join(root, ".autopilot", "saidas", "a.log")
	r, err := run(t, o, "exec", map[string]any{"command": "seq 1 50000", "cwd": root, "saveFullTo": path})
	if err != nil {
		t.Fatal(err)
	}
	er := r.(*ExecResult)
	full, _ := os.ReadFile(path)
	if !er.Truncated || er.FullOutput != path || !strings.HasSuffix(string(full), "49999\n50000\n") || !strings.HasPrefix(string(full), "1\n2\n") {
		t.Fatalf("full: %v %q %d bytes", er.Truncated, er.FullOutput, len(full))
	}
	// Short output: no file is kept.
	short := filepath.Join(root, ".autopilot", "saidas", "b.log")
	r, _ = run(t, o, "exec", map[string]any{"command": "echo oi", "cwd": root, "saveFullTo": short})
	if _, err := os.Stat(short); err == nil || r.(*ExecResult).FullOutput != "" {
		t.Fatal("short output must not leave a file")
	}
	// Outside the allowed folders: the command runs, nothing is saved.
	r, err = run(t, o, "exec", map[string]any{"command": "seq 1 50000", "cwd": root, "saveFullTo": "/tmp/fora.log"})
	if err != nil || r.(*ExecResult).FullOutput != "" {
		t.Fatalf("outside: %v", err)
	}
}

func TestWorkspaceProjectFolder(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	ws := func(args map[string]any) (*WorkspaceResult, error) {
		r, err := run(t, o, "workspace", args)
		if err != nil {
			return nil, err
		}
		return r.(*WorkspaceResult), nil
	}
	if r, err := ws(map[string]any{"projectKey": "app"}); err != nil || r.Path != filepath.Join(root, "app") {
		t.Fatalf("default folder: %+v %v", r, err)
	}
	if r, err := ws(map[string]any{"projectKey": "app", "path": "clientes/loja"}); err != nil || r.Path != filepath.Join(root, "clientes", "loja") {
		t.Fatalf("relative folder: %+v %v", r, err)
	}
	abs := filepath.Join(root, "outro")
	if r, err := ws(map[string]any{"projectKey": "app", "path": abs}); err != nil || r.Path != abs {
		t.Fatalf("absolute folder: %+v %v", r, err)
	}
	if _, err := ws(map[string]any{"projectKey": "app", "path": "/etc/app"}); !IsDenied(err) {
		t.Fatalf("outside root: %v", err)
	}
	if _, err := ws(map[string]any{"projectKey": "app", "path": "../fora"}); !IsDenied(err) {
		t.Fatalf("escape with ..: %v", err)
	}
}

func TestFoldersListAndCreate(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	f := func(args map[string]any) (*FoldersResult, error) {
		r, err := run(t, o, "folders", args)
		if err != nil {
			return nil, err
		}
		return r.(*FoldersResult), nil
	}
	for _, d := range []string{"loja", "blog", ".oculta", "clientes/acme"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(root, "notas.txt"), []byte("x"), 0o644)
	r, err := f(map[string]any{})
	if err != nil || !r.Exists || r.Root != root || strings.Join(r.Folders, ",") != "blog,clientes,loja" {
		t.Fatalf("root listing: %+v %v", r, err)
	}
	if r, err = f(map[string]any{"path": "clientes"}); err != nil || strings.Join(r.Folders, ",") != "acme" {
		t.Fatalf("subfolder listing: %+v %v", r, err)
	}
	if r, err = f(map[string]any{"path": "novo/app"}); err != nil || r.Exists || r.Created {
		t.Fatalf("missing folder must not be created: %+v %v", r, err)
	}
	if _, err := os.Stat(filepath.Join(root, "novo")); err == nil {
		t.Fatal("listing created a folder")
	}
	if r, err = f(map[string]any{"path": "novo/app", "create": true}); err != nil || !r.Exists || !r.Created || r.Path != filepath.Join(root, "novo", "app") {
		t.Fatalf("create: %+v %v", r, err)
	}
	if r, err = f(map[string]any{"path": "notas.txt"}); err != nil || !r.NotFolder || r.Exists {
		t.Fatalf("file: %+v %v", r, err)
	}
	if _, err := f(map[string]any{"path": "/etc"}); !IsDenied(err) {
		t.Fatalf("outside root: %v", err)
	}
	if _, err := f(map[string]any{"path": "../fora", "create": true}); !IsDenied(err) {
		t.Fatalf("escape with ..: %v", err)
	}
}

func TestGlobSkipHidden(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	os.MkdirAll(filepath.Join(root, ".cache", "pip"), 0o755)
	os.WriteFile(filepath.Join(root, ".cache", "pip", "a.body"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(root, ".env"), []byte("x"), 0o644)
	os.MkdirAll(filepath.Join(root, "src"), 0o755)
	os.WriteFile(filepath.Join(root, "src", "app.py"), []byte("x"), 0o644)
	files := func(skip bool) int {
		r, err := run(t, o, "glob", map[string]any{"pattern": "**/*", "path": root, "skipHidden": skip})
		if err != nil {
			t.Fatal(err)
		}
		return len(r.(*GlobResult).Files)
	}
	if n := files(false); n != 3 {
		t.Fatalf("without skipHidden: %d files", n)
	}
	if n := files(true); n != 1 {
		t.Fatalf("with skipHidden: %d files", n)
	}
}
