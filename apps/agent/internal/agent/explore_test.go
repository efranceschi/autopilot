package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExploreOperation(t *testing.T) {
	t.Setenv("AUTOPILOT_AGENT_HOME", t.TempDir())
	root := t.TempDir()
	root, _ = filepath.EvalSymlinks(root)
	for name, text := range map[string]string{"app.py": "def greet():\n    return 'oi'\n", ".env": "def greet(): secret\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	raw, _ := json.Marshal(map[string]any{"path": root, "queries": []string{"greet"}})
	r, err := run(t, o, "explore", json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	out := r.(*ExploreResult).Output
	if !strings.Contains(out, "function greet") || strings.Contains(out, "secret") {
		t.Fatal(out)
	}
	raw, _ = json.Marshal(map[string]any{"path": filepath.Dir(root), "queries": []string{"greet"}})
	if _, err := run(t, o, "explore", json.RawMessage(raw)); !IsDenied(err) {
		t.Fatal("outside the allowed folders must be refused", err)
	}
}

func TestDropExploreCommand(t *testing.T) {
	home := t.TempDir()
	t.Setenv("AUTOPILOT_AGENT_HOME", home)
	o := NewOps(&Config{AllowedRoots: []string{home}}, "")
	bin := filepath.Join(home, "bin")
	os.MkdirAll(bin, 0o755)
	os.WriteFile(filepath.Join(bin, "explore"), []byte("x"), 0o755)
	o.DropExploreCommand()
	if _, err := os.Stat(bin); !os.IsNotExist(err) {
		t.Fatal("the shortcut and its folder must be gone", err)
	}
	os.MkdirAll(bin, 0o755)
	os.WriteFile(filepath.Join(bin, "other"), []byte("x"), 0o755)
	o.DropExploreCommand()
	if _, err := os.Stat(filepath.Join(bin, "other")); err != nil {
		t.Fatal("what is not ours stays", err)
	}
}
