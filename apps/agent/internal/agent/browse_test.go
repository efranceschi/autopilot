package agent

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func names(r *ListDirResult) string {
	var n []string
	for _, e := range r.Entries {
		s := e.Name + ":" + e.Type
		if e.Denied {
			s += "!"
		}
		n = append(n, s)
	}
	return strings.Join(n, ",")
}

func TestListDir(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	for _, d := range []string{"src", ".git", ".autopilot/worktrees/T-001", "Docs"} {
		os.MkdirAll(filepath.Join(root, d), 0o755)
	}
	os.WriteFile(filepath.Join(root, "b.txt"), []byte("b"), 0o644)
	os.WriteFile(filepath.Join(root, ".env"), []byte("X=1"), 0o644)
	os.Symlink(filepath.Join(root, "b.txt"), filepath.Join(root, "a-link"))
	r, err := run(t, o, "list_dir", map[string]any{"path": root})
	if err != nil {
		t.Fatal(err)
	}
	if got := names(r.(*ListDirResult)); got != "Docs:dir,src:dir,.env:file!,a-link:link,b.txt:file" {
		t.Fatalf("listing: %s", got)
	}
	if _, err := run(t, o, "list_dir", map[string]any{"path": "/etc"}); !IsDenied(err) {
		t.Fatalf("outside root: %v", err)
	}
	// The worktrees folder itself can be listed when asked for by name.
	if r, err = run(t, o, "list_dir", map[string]any{"path": filepath.Join(root, ".autopilot", "worktrees")}); err != nil || names(r.(*ListDirResult)) != "T-001:dir" {
		t.Fatalf("worktrees: %v %v", r, err)
	}
}

func TestBrowseRef(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	g := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
	}
	g("init", "-q", "-b", "main")
	os.WriteFile(filepath.Join(root, "README.md"), []byte("# x\n"), 0o644)
	g("add", "-A")
	g("commit", "-qm", "1")
	g("checkout", "-qb", "release/R1")
	os.MkdirAll(filepath.Join(root, "docs"), 0o755)
	os.WriteFile(filepath.Join(root, "docs", "backlog.md"), []byte("intro\n- BL-02 backup\n"), 0o644)
	os.WriteFile(filepath.Join(root, "docs", ".env"), []byte("BL-02=secret\n"), 0o644)
	os.WriteFile(filepath.Join(root, "bin.dat"), []byte{0, 1, 2}, 0o644)
	g("add", "-A")
	g("commit", "-qm", "2")
	g("checkout", "-q", "main")

	r, err := run(t, o, "list_dir", map[string]any{"path": root, "ref": "release/R1"})
	if err != nil || names(r.(*ListDirResult)) != "docs:dir,bin.dat:file,README.md:file" {
		t.Fatalf("ref root: %v %v", r, err)
	}
	r, err = run(t, o, "list_dir", map[string]any{"path": root, "ref": "release/R1", "sub": "docs"})
	if err != nil || names(r.(*ListDirResult)) != ".env:file!,backlog.md:file" {
		t.Fatalf("ref docs: %v %v", r, err)
	}
	f, err := run(t, o, "read_ref", map[string]any{"path": root, "ref": "release/R1", "sub": "docs/backlog.md"})
	if err != nil || f.(*ReadRefResult).Content != "intro\n- BL-02 backup\n" {
		t.Fatalf("read: %v %v", f, err)
	}
	if _, err := run(t, o, "read_ref", map[string]any{"path": root, "ref": "release/R1", "sub": "docs/.env"}); !IsDenied(err) {
		t.Fatalf("secret: %v", err)
	}
	if f, err = run(t, o, "read_ref", map[string]any{"path": root, "ref": "release/R1", "sub": "bin.dat"}); err != nil || !f.(*ReadRefResult).Binary {
		t.Fatalf("binary: %v %v", f, err)
	}
	if f, err = run(t, o, "read_ref", map[string]any{"path": root, "ref": "release/R1", "sub": "docs/backlog.md", "maxBytes": 5}); err != nil || !f.(*ReadRefResult).TooLarge {
		t.Fatalf("large: %v %v", f, err)
	}
	for _, bad := range []map[string]any{
		{"path": root, "ref": "release/R1", "sub": "../x"},
		{"path": root, "ref": "--output=/tmp/x", "sub": "a"},
		{"path": root, "ref": "a..b", "sub": "a"},
	} {
		if _, err := run(t, o, "read_ref", bad); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
	gr, err := run(t, o, "grep_ref", map[string]any{"path": root, "ref": "release/R1", "pattern": `\bBL-02\b`})
	if err != nil || gr.(*GrepResult).Output != "docs/backlog.md:2:- BL-02 backup" {
		t.Fatalf("grep: %#v %v", gr, err)
	}
	gr, err = run(t, o, "grep_ref", map[string]any{"path": root, "ref": "release/R1", "pattern": `BL-99`})
	if err != nil || gr.(*GrepResult).Output != "" {
		t.Fatalf("no match: %#v %v", gr, err)
	}
}
