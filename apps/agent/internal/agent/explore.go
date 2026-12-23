package agent

// The code index: Claude asks for a name, a file or a folder of the project and
// gets the code, who uses it and the tests, in one answer. The server calls it
// as the "explore" operation; a person can use it as autopilot-agent explore.

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/efranceschi/autopilot/apps/agent/internal/codeindex"
)

// ExploreArgs asks about the folder at Path (a checkout or a worktree).
type ExploreArgs struct {
	Path     string   `json:"path"`
	Queries  []string `json:"queries"`
	MaxBytes int      `json:"maxBytes"`
}

func (a *ExploreArgs) defaults() { a.MaxBytes = codeindex.DefaultBytes }
func (a *ExploreArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if len(a.Queries) < 1 || len(a.Queries) > 10 {
		return argError("queries must have 1 to 10 names, files or folders")
	}
	for _, q := range a.Queries {
		if strings.TrimSpace(q) == "" || len(q) > 500 {
			return argError("a query is empty or too long")
		}
	}
	return between("maxBytes", a.MaxBytes, 1000, 100_000)
}

type ExploreResult struct {
	Output    string `json:"output"`
	Truncated bool   `json:"truncated"`
}

func (o *Ops) newIndexes() *codeindex.Manager {
	return codeindex.NewManager(filepath.Join(Home(), "codecache"), func(rel string) bool { return !o.unreadable(filepath.Base(rel)) })
}

func (o *Ops) explore(ctx context.Context, a *ExploreArgs, watch bool) (*ExploreResult, error) {
	root, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		return nil, argError("path is not a folder: " + a.Path)
	}
	out, cut, err := o.indexes.Explore(ctx, root, a.Queries, a.MaxBytes, watch)
	if err != nil {
		return nil, err
	}
	return &ExploreResult{Output: out, Truncated: cut}, nil
}

// ExploreHere answers the explore command run in dir: about the checkout dir
// is in, with file names taken relative to dir.
func (o *Ops) ExploreHere(ctx context.Context, dir string, queries []string) (string, error) {
	root, err := o.checkPath(dir)
	if err != nil {
		return "", err
	}
	here := root
	for p := here; ; p = filepath.Dir(p) {
		if _, err := os.Lstat(filepath.Join(p, ".git")); err == nil {
			if _, err := o.checkPath(p); err == nil {
				root = p
			}
			break
		}
		if filepath.Dir(p) == p {
			break
		}
	}
	for i, q := range queries {
		if !filepath.IsAbs(q) && here != root {
			if _, err := os.Stat(filepath.Join(here, q)); err == nil {
				queries[i] = filepath.Join(here, q)
			}
		}
	}
	a := &ExploreArgs{Path: root, Queries: queries, MaxBytes: codeindex.DefaultBytes}
	if err := a.validate(); err != nil {
		return "", err
	}
	r, err := o.explore(ctx, a, false)
	if err != nil {
		return "", err
	}
	return r.Output, nil
}

// DropExploreCommand removes the explore shortcut earlier versions wrote for the
// tasks' shells: the agent is one file, and Claude has the index as a tool.
func (o *Ops) DropExploreCommand() {
	dir := filepath.Join(Home(), "bin")
	for _, name := range []string{"explore", "explore.cmd"} {
		_ = os.Remove(filepath.Join(dir, name))
	}
	_ = os.Remove(dir) // only when empty
	o.indexes.PruneCache(30 * 24 * time.Hour)
}
