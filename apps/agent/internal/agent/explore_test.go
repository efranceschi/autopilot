package agent

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

func TestExploreCommandOnPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("sh script")
	}
	home := t.TempDir()
	t.Setenv("AUTOPILOT_AGENT_HOME", home)
	o := NewOps(&Config{AllowedRoots: []string{home}}, "")
	// "echo" stands for the agent's binary: it shows what the script passes on.
	echo, err := exec.LookPath("echo")
	if err != nil {
		t.Skip(err)
	}
	if err := o.InstallExploreCommand(echo); err != nil {
		t.Fatal(err)
	}
	cmd := "explore 'um nome' outro"
	raw, _ := json.Marshal(map[string]any{"command": cmd, "cwd": home})
	r, err := run(t, o, "exec", json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(r)
	if !strings.Contains(string(b), "explore um nome outro") {
		t.Fatal(string(b))
	}
}
