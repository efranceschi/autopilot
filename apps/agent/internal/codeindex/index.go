package codeindex

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/gob"
	"encoding/hex"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	cacheVersion = 1
	maxFiles     = 20_000
	// Bigger files are generated or data: they are neither analyzed nor searched.
	maxFileBytes = 1 << 20
)

// Folders never indexed, whatever .gitignore says. .autopilot/ holds the worktrees, each indexed on its own.
var skipDirs = map[string]bool{".git": true, ".autopilot": true, "node_modules": true, "__pycache__": true, ".venv": true, "venv": true}

type entry struct {
	MTime int64
	Size  int64
	Hash  string
	// Info is nil for a file of no known language, or one that could not be analyzed.
	Info *FileInfo
}

type cacheFile struct {
	Version int
	Head    string
	Files   map[string]*entry
}

// Index is what one folder (a checkout or a worktree) defines and uses.
type Index struct {
	Root string

	mu    sync.Mutex
	files map[string]*entry
	// names is the reverse index: a name → the files that define or use it.
	names   map[string]map[string]struct{}
	head    string
	cache   string
	allow   func(rel string) bool
	shared  *contents
	changed bool
}

// contents keeps analyses by file content, so a branch switch or another
// worktree of the same project does not analyze the same code again.
type contents struct {
	mu sync.Mutex
	m  map[string]*FileInfo
}

func newContents() *contents { return &contents{m: map[string]*FileInfo{}} }

func (c *contents) analyze(key string, src []byte, l Language) *FileInfo {
	c.mu.Lock()
	info, ok := c.m[key]
	c.mu.Unlock()
	if ok {
		return info
	}
	info, good := l.Analyze(src)
	if !good {
		info = nil
	}
	c.mu.Lock()
	if len(c.m) > 2*maxFiles {
		c.m = map[string]*FileInfo{}
	}
	c.m[key] = info
	c.mu.Unlock()
	return info
}

// open prepares the index of root, starting from what was saved in cache ("" keeps nothing).
func open(root, cache string, allow func(rel string) bool, shared *contents) *Index {
	x := &Index{Root: root, cache: cache, allow: allow, shared: shared, files: map[string]*entry{}, names: map[string]map[string]struct{}{}}
	if cache == "" {
		return x
	}
	f, err := os.Open(cache)
	if err != nil {
		return x
	}
	defer f.Close()
	var c cacheFile
	if gob.NewDecoder(f).Decode(&c) != nil || c.Version != cacheVersion {
		return x
	}
	x.head = c.Head
	for rel, e := range c.Files {
		x.put(rel, e)
	}
	return x
}

func (x *Index) put(rel string, e *entry) {
	x.drop(rel)
	x.files[rel] = e
	if e.Info == nil {
		return
	}
	add := func(name string) {
		set := x.names[name]
		if set == nil {
			set = map[string]struct{}{}
			x.names[name] = set
		}
		set[rel] = struct{}{}
	}
	for _, d := range e.Info.Defs {
		add(d.Name)
	}
	for _, r := range e.Info.Refs {
		add(r.Name)
	}
}

func (x *Index) drop(rel string) {
	e := x.files[rel]
	if e == nil {
		return
	}
	delete(x.files, rel)
	if e.Info == nil {
		return
	}
	remove := func(name string) {
		if set := x.names[name]; set != nil {
			delete(set, rel)
			if len(set) == 0 {
				delete(x.names, name)
			}
		}
	}
	for _, d := range e.Info.Defs {
		remove(d.Name)
	}
	for _, r := range e.Info.Refs {
		remove(r.Name)
	}
}

func git(ctx context.Context, root string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// core.fsmonitor in a repository's config names a program git would run, outside any sandbox.
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "core.fsmonitor=false", "-C", root}, args...)...)
	// Only reads: never take a lock a task's git command would trip on.
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0")
	return cmd.Output()
}

// list returns the files to index, relative to root with "/": what git does not
// ignore, or every file when the folder is not a repository.
func (x *Index) list(ctx context.Context) ([]string, error) {
	var out []string
	keep := func(rel string) {
		for _, part := range strings.Split(path.Dir(rel), "/") {
			if skipDirs[part] {
				return
			}
		}
		if len(out) < maxFiles && (x.allow == nil || x.allow(rel)) {
			out = append(out, rel)
		}
	}
	if b, err := git(ctx, x.Root, "ls-files", "-z", "-co", "--exclude-standard"); err == nil {
		for _, rel := range strings.Split(string(b), "\x00") {
			if rel != "" {
				keep(rel)
			}
		}
		return out, nil
	}
	err := filepath.WalkDir(x.Root, func(p string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil || len(out) >= maxFiles {
			return filepath.SkipAll
		}
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != x.Root && skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(x.Root, p)
		keep(filepath.ToSlash(rel))
		return nil
	})
	return out, err
}

// Refresh brings the index up to what is on disk now. Every query does it
// first, so an answer is never older than the files. When HEAD moved (another
// branch, a merge, a rebase) every file is read again instead of trusting its date.
func (x *Index) Refresh(ctx context.Context) error {
	x.mu.Lock()
	defer x.mu.Unlock()
	head := ""
	if b, err := git(ctx, x.Root, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"); err == nil {
		head = string(b)
	}
	moved := head != x.head
	files, err := x.list(ctx)
	if err != nil {
		return err
	}
	present := map[string]bool{}
	// A folder turned into a link must not lead the index outside the project.
	realRoot, err := filepath.EvalSymlinks(x.Root)
	if err != nil {
		return err
	}
	dirs := map[string]bool{}
	inside := func(dir string) bool {
		ok, seen := dirs[dir]
		if !seen {
			real, err := filepath.EvalSymlinks(filepath.Join(realRoot, filepath.FromSlash(dir)))
			ok = err == nil && real == filepath.Join(realRoot, filepath.FromSlash(dir))
			dirs[dir] = ok
		}
		return ok
	}
	now := time.Now()
	for _, rel := range files {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		full := filepath.Join(x.Root, filepath.FromSlash(rel))
		// Lstat: a link could point outside the folder.
		st, err := os.Lstat(full)
		if err != nil || !st.Mode().IsRegular() || st.Size() > maxFileBytes || !inside(path.Dir(rel)) {
			continue
		}
		present[rel] = true
		old := x.files[rel]
		// A file written a moment ago may be written again within the same timestamp.
		fresh := now.Sub(st.ModTime()) < 2*time.Second
		if old != nil && !moved && !fresh && old.MTime == st.ModTime().UnixNano() && old.Size == st.Size() {
			continue
		}
		src, err := os.ReadFile(full)
		if err != nil {
			delete(present, rel)
			continue
		}
		sum := sha256.Sum256(src)
		hash := hex.EncodeToString(sum[:])
		e := &entry{MTime: st.ModTime().UnixNano(), Size: st.Size(), Hash: hash}
		if old != nil && old.Hash == hash {
			old.MTime, old.Size = e.MTime, e.Size
			x.changed = true
			continue
		}
		if l := languageOf(rel); l != nil && !isBinary(src) {
			e.Info = x.shared.analyze(filepath.Ext(rel)+hash, src, l)
		}
		x.put(rel, e)
		x.changed = true
	}
	for rel := range x.files {
		if !present[rel] {
			x.drop(rel)
			x.changed = true
		}
	}
	if moved {
		x.head, x.changed = head, true
	}
	x.save()
	return nil
}

// save keeps the index for the next process (the shell command starts one per call).
func (x *Index) save() {
	if x.cache == "" || !x.changed {
		return
	}
	x.changed = false
	if os.MkdirAll(filepath.Dir(x.cache), 0o700) != nil {
		return
	}
	f, err := os.CreateTemp(filepath.Dir(x.cache), "tmp-*")
	if err != nil {
		return // a sandbox may forbid it: the next call analyzes again
	}
	err = gob.NewEncoder(f).Encode(cacheFile{Version: cacheVersion, Head: x.head, Files: x.files})
	if cerr := f.Close(); err != nil || cerr != nil || os.Rename(f.Name(), x.cache) != nil {
		os.Remove(f.Name())
	}
}

func (x *Index) paths() []string {
	out := make([]string, 0, len(x.files))
	for rel := range x.files {
		out = append(out, rel)
	}
	sort.Strings(out)
	return out
}

func isBinary(b []byte) bool { return bytes.IndexByte(b[:min(len(b), 8000)], 0) >= 0 }
