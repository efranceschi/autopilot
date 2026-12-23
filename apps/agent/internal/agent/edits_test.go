package agent

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func editOf(t *testing.T, o *Ops, changes ...map[string]any) (*EditFilesResult, error) {
	t.Helper()
	r, err := run(t, o, "edit_files", map[string]any{"changes": changes})
	if err != nil {
		return nil, err
	}
	return r.(*EditFilesResult), nil
}

func put(t *testing.T, path, text string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(path), 0o755)
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func is(t *testing.T, path, want string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil || string(b) != want {
		t.Fatalf("%s: %q %v, want %q", path, b, err, want)
	}
}

func TestEditFilesAppliesAll(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	p := func(s string) string { return filepath.Join(root, filepath.FromSlash(s)) }
	put(t, p("a.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n")
	put(t, p("b.txt"), "x x x\n")
	put(t, p("dir/c.txt"), "c")
	put(t, p("old/d.txt"), "d")
	r, err := editOf(t, o,
		map[string]any{"kind": "replace", "path": p("a.txt"), "old": "8", "new": "oito"},
		map[string]any{"kind": "replace", "path": p("a.txt"), "old": "2\n", "new": "dois\ndois e meio\n"},
		map[string]any{"kind": "replace", "path": p("b.txt"), "old": "x", "new": "y", "all": true},
		map[string]any{"kind": "create", "path": p("new/deep/e.txt"), "content": "e\n"},
		map[string]any{"kind": "move", "path": p("dir"), "to": p("moved/dir")},
		map[string]any{"kind": "replace", "path": p("moved/dir/c.txt"), "old": "c", "new": "C"},
		map[string]any{"kind": "overwrite", "path": p("b.txt"), "content": "z", "expectedSha256": sha([]byte("y y y\n"))},
		map[string]any{"kind": "delete", "path": p("old")},
	)
	if err != nil {
		t.Fatal(err)
	}
	is(t, p("a.txt"), "1\ndois\ndois e meio\n3\n4\n5\n6\n7\noito\n9\n")
	is(t, p("b.txt"), "z")
	is(t, p("new/deep/e.txt"), "e\n")
	is(t, p("moved/dir/c.txt"), "C")
	entries, _ := os.ReadDir(root)
	if len(entries) != 4 {
		t.Fatalf("left over: %v", entries)
	}
	// Line numbers are the ones of the file as it ended up.
	if x := r.Changes[0].Excerpts[0]; x.Line != 7 || !strings.HasPrefix(x.Text, "6\n7\noito\n9") {
		t.Fatalf("%+v", x)
	}
	if r.Changes[2].Replacements != 3 {
		t.Fatalf("%+v", r.Changes[2])
	}
}

func TestEditFilesAppliesNothingOnFailure(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	p := func(s string) string { return filepath.Join(root, filepath.FromSlash(s)) }
	put(t, p("a.txt"), "um\n  total = price * amount\ntrês\n")
	put(t, p("b.txt"), "b")
	good := []map[string]any{
		{"kind": "replace", "path": p("a.txt"), "old": "um", "new": "1"},
		{"kind": "create", "path": p("x/y/z.txt"), "content": "z"},
		{"kind": "delete", "path": p("b.txt")},
		{"kind": "move", "path": p("a.txt"), "to": p("m/a.txt")},
	}
	for want, bad := range map[string]map[string]any{
		"Closest, lines 2-2":     {"kind": "replace", "path": p("m/a.txt"), "old": "total = price * quantity", "new": "0"},
		"already exists":         {"kind": "create", "path": p("m/a.txt"), "content": "z"},
		"changed since":          {"kind": "overwrite", "path": p("m/a.txt"), "content": "z", "expectedSha256": "x"},
		"not found":              {"kind": "delete", "path": p("none")},
		"outside the folders":    {"kind": "create", "path": "/etc/autopilot-test", "content": "z"},
		"allowed folder itself":  {"kind": "delete", "path": root},
		"destination already ex": {"kind": "move", "path": p("m"), "to": p("x")},
	} {
		_, err := editOf(t, o, append(append([]map[string]any{}, good...), bad)...)
		if err == nil || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "Nothing was changed") {
			t.Fatalf("%s: %v", want, err)
		}
		is(t, p("a.txt"), "um\n  total = price * amount\ntrês\n")
		is(t, p("b.txt"), "b")
		if entries, _ := os.ReadDir(root); len(entries) != 2 {
			t.Fatalf("%s left something: %v", want, entries)
		}
	}
}

func TestEditFilesAmbiguousSecretAndLineEnds(t *testing.T) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	p := func(s string) string { return filepath.Join(root, s) }
	put(t, p("a.txt"), "x\ny\nx\n")
	put(t, p(".env"), "K=1")
	put(t, p("win.txt"), "a\r\nb\r\nc\r\n")
	if _, err := editOf(t, o, map[string]any{"kind": "replace", "path": p("a.txt"), "old": "x", "new": "z"}); err == nil || !strings.Contains(err.Error(), "2 times (lines 1, 3)") {
		t.Fatal(err)
	}
	if _, err := editOf(t, o, map[string]any{"kind": "move", "path": p(".env"), "to": p("e.txt")}); !IsDenied(err) {
		t.Fatal(err)
	}
	if _, err := editOf(t, o, map[string]any{"kind": "replace", "path": p("win.txt"), "old": "a\nb", "new": "1\n2"}); err != nil {
		t.Fatal(err)
	}
	is(t, p("win.txt"), "1\r\n2\r\nc\r\n")
	if runtime.GOOS != "windows" {
		// Deleting a link takes the link, not what it points to.
		os.Symlink(p("a.txt"), p("link"))
		if _, err := editOf(t, o, map[string]any{"kind": "delete", "path": p("link")}); err != nil {
			t.Fatal(err)
		}
		is(t, p("a.txt"), "x\ny\nx\n")
	}
}
