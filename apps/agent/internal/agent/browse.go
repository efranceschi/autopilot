package agent

// Read-only browsing for the server's file viewer: a folder's entries, and the
// files of a git ref (a release branch the person's folder does not have
// checked out). The same policy as every other operation applies: paths inside
// the allowed folders only, and files named like secrets are listed as such
// but never read or searched.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Folders a listing leaves out: git's own data and Auto Pilot's worktrees.
var hiddenInListing = map[string]bool{".git": true, ".autopilot": true}

var refRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`)

type ListDirArgs struct {
	// A folder; with ref, the repository's folder.
	Path string `json:"path"`
	// A git ref: list its tree instead of the folder on disk.
	Ref string `json:"ref"`
	// With ref: the folder inside the repository ("" is its root).
	Sub   string `json:"sub"`
	Limit int    `json:"limit"`
}

func (a *ListDirArgs) defaults() { a.Limit = 2000 }
func (a *ListDirArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if err := checkRefArgs(a.Ref, a.Sub, true); err != nil {
		return err
	}
	return between("limit", a.Limit, 1, 10_000)
}

type ReadRefArgs struct {
	// The repository's folder.
	Path     string `json:"path"`
	Ref      string `json:"ref"`
	Sub      string `json:"sub"`
	MaxBytes int64  `json:"maxBytes"`
}

func (a *ReadRefArgs) defaults() { a.MaxBytes = 1 << 20 }
func (a *ReadRefArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.Ref == "" || a.Sub == "" {
		return argError("ref and sub are required")
	}
	if err := checkRefArgs(a.Ref, a.Sub, false); err != nil {
		return err
	}
	if a.MaxBytes < 1 || a.MaxBytes > 50*1024*1024 {
		return argError("maxBytes out of range")
	}
	return nil
}

type GrepRefArgs struct {
	Path string `json:"path"`
	Ref  string `json:"ref"`
	// A regular expression (git grep -E).
	Pattern string `json:"pattern"`
	Limit   int    `json:"limit"`
}

func (a *GrepRefArgs) defaults() { a.Limit = 50 }
func (a *GrepRefArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.Ref == "" {
		return argError("ref is required")
	}
	if err := checkRefArgs(a.Ref, "", true); err != nil {
		return err
	}
	if a.Pattern == "" || len(a.Pattern) > 1000 {
		return argError("pattern must have 1 to 1000 characters")
	}
	return between("limit", a.Limit, 1, 1000)
}

func checkRefArgs(ref, sub string, subOptional bool) error {
	if ref != "" && (!refRe.MatchString(ref) || strings.Contains(ref, "..")) {
		return argError("invalid ref")
	}
	if sub == "" {
		if subOptional {
			return nil
		}
		return argError("sub is required")
	}
	if len(sub) > maxPath || strings.HasPrefix(sub, "/") || strings.Contains(sub, "\\") {
		return argError("sub must be a relative path")
	}
	for _, part := range strings.Split(sub, "/") {
		if part == "" || part == "." || part == ".." {
			return argError("sub must be a relative path")
		}
	}
	return nil
}

type DirEntry struct {
	Name string `json:"name"`
	// file, dir, link (a link to a file) or other.
	Type string `json:"type"`
	Size *int64 `json:"size,omitempty"`
	// Named like a secret: listed, never read.
	Denied bool `json:"denied,omitempty"`
}

type ListDirResult struct {
	Entries   []DirEntry `json:"entries"`
	Truncated bool       `json:"truncated"`
}

type ReadRefResult struct {
	Content  string `json:"content"`
	Size     int64  `json:"size"`
	Binary   bool   `json:"binary,omitempty"`
	TooLarge bool   `json:"tooLarge,omitempty"`
}

// sortEntries puts folders first, then by name.
func sortEntries(e []DirEntry) {
	sort.SliceStable(e, func(i, j int) bool {
		di, dj := e[i].Type == "dir", e[j].Type == "dir"
		if di != dj {
			return di
		}
		return strings.ToLower(e[i].Name) < strings.ToLower(e[j].Name)
	})
}

func (o *Ops) listDir(ctx context.Context, a *ListDirArgs) (*ListDirResult, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if a.Ref != "" {
		return o.listRef(ctx, real, a)
	}
	st, err := os.Stat(real)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("not a folder: %s", a.Path)
	}
	items, err := os.ReadDir(real)
	if err != nil {
		return nil, err
	}
	res := &ListDirResult{Entries: []DirEntry{}}
	for _, it := range items {
		name := it.Name()
		if hiddenInListing[name] {
			continue
		}
		if len(res.Entries) == a.Limit {
			res.Truncated = true
			break
		}
		e := DirEntry{Name: name, Type: "other"}
		info, err := os.Stat(filepath.Join(real, name)) // follows links
		switch {
		case err != nil:
		case info.IsDir():
			e.Type = "dir"
		case info.Mode().IsRegular():
			e.Type = "file"
			if it.Type()&os.ModeSymlink != 0 {
				e.Type = "link"
			}
			size := info.Size()
			e.Size = &size
		}
		if e.Type != "dir" && o.unreadable(name) {
			e.Denied = true
		}
		res.Entries = append(res.Entries, e)
	}
	sortEntries(res.Entries)
	return res, nil
}

// gitIn runs a read-only git command in the repository at dir.
func gitIn(ctx context.Context, dir string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(commandEnv(nil), "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0="+dir)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return stdout.Bytes(), errors.New("git " + args[0] + ": " + msg[:min(len(msg), 500)])
	}
	return stdout.Bytes(), nil
}

func (o *Ops) listRef(ctx context.Context, repo string, a *ListDirArgs) (*ListDirResult, error) {
	out, err := gitIn(ctx, repo, "ls-tree", "-z", "--long", a.Ref+":"+a.Sub)
	if err != nil {
		return nil, err
	}
	res := &ListDirResult{Entries: []DirEntry{}}
	for _, rec := range strings.Split(string(out), "\x00") {
		meta, name, ok := strings.Cut(rec, "\t")
		if !ok || hiddenInListing[name] {
			continue
		}
		f := strings.Fields(meta) // mode type object size
		if len(f) < 4 {
			continue
		}
		if len(res.Entries) == a.Limit {
			res.Truncated = true
			break
		}
		e := DirEntry{Name: name, Type: "other"}
		switch {
		case f[1] == "tree":
			e.Type = "dir"
		case f[1] == "blob" && f[0] == "120000":
			e.Type = "other" // a link inside the repository: nothing to show
		case f[1] == "blob":
			e.Type = "file"
			if n, err := strconv.ParseInt(f[3], 10, 64); err == nil {
				e.Size = &n
			}
		}
		if e.Type != "dir" && o.unreadable(name) {
			e.Denied = true
		}
		res.Entries = append(res.Entries, e)
	}
	sortEntries(res.Entries)
	return res, nil
}

func (o *Ops) readRef(ctx context.Context, a *ReadRefArgs) (*ReadRefResult, error) {
	repo, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if name := filepath.Base(a.Sub); o.unreadable(name) {
		return nil, deny("this machine does not let files named %s be read", name)
	}
	obj := a.Ref + ":" + a.Sub
	kind, err := gitIn(ctx, repo, "cat-file", "-t", obj)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(kind)) != "blob" {
		return nil, fmt.Errorf("not a file: %s", a.Sub)
	}
	sz, err := gitIn(ctx, repo, "cat-file", "-s", obj)
	if err != nil {
		return nil, err
	}
	size, _ := strconv.ParseInt(strings.TrimSpace(string(sz)), 10, 64)
	res := &ReadRefResult{Size: size}
	if size > a.MaxBytes {
		res.TooLarge = true
		return res, nil
	}
	buf, err := gitIn(ctx, repo, "cat-file", "blob", obj)
	if err != nil {
		return nil, err
	}
	if isBinary(buf) {
		res.Binary = true
		return res, nil
	}
	res.Content = string(buf)
	return res, nil
}

// grepRef searches a ref's files (paths relative to the repository), leaving
// out the files this machine never reads.
func (o *Ops) grepRef(ctx context.Context, a *GrepRefArgs) (*GrepResult, error) {
	repo, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	args := []string{"grep", "-n", "-I", "-E", "--full-name", "-e", a.Pattern, a.Ref, "--", "."}
	for _, g := range o.denyPatterns() {
		args = append(args, ":(exclude,glob)**/"+g)
	}
	out, err := gitIn(ctx, repo, args...)
	if err != nil && len(out) == 0 {
		if strings.HasSuffix(err.Error(), "git grep: exit status 1") {
			return &GrepResult{}, nil // no match
		}
		return nil, err
	}
	var lines []string
	for _, l := range strings.Split(string(out), "\n") {
		if l = strings.TrimPrefix(l, a.Ref+":"); l != "" {
			lines = append(lines, l)
		}
	}
	return grepResult(lines, &GrepArgs{Limit: a.Limit, MaxBytes: 100_000}), nil
}
