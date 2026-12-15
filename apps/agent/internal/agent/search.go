package agent

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/bmatcuk/doublestar/v4"
)

// Folders never listed or searched.
var skipDirs = map[string]bool{".git": true, "node_modules": true, ".autopilot": true}

func (o *Ops) glob(ctx context.Context, a *GlobArgs) (*GlobResult, error) {
	base, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if !doublestar.ValidatePattern(a.Pattern) {
		return nil, argError("invalid glob pattern")
	}
	type hit struct {
		f string
		m time.Time
	}
	var found []hit
	errStop := errors.New("stop")
	err = filepath.WalkDir(base, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		hidden := p != base && a.SkipHidden && strings.HasPrefix(d.Name(), ".")
		if d.IsDir() {
			if p != base && (skipDirs[d.Name()] || hidden) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || hidden {
			return nil
		}
		rel, _ := filepath.Rel(base, p)
		if ok, _ := doublestar.Match(a.Pattern, filepath.ToSlash(rel)); !ok {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		found = append(found, hit{p, info.ModTime()})
		if len(found) > a.Limit*5 {
			return errStop
		}
		return nil
	})
	if err != nil && !errors.Is(err, errStop) {
		return nil, err
	}
	sort.SliceStable(found, func(i, j int) bool { return found[i].m.After(found[j].m) })
	files := make([]string, 0, min(len(found), a.Limit))
	size := 0
	for i := 0; i < len(found) && i < a.Limit; i++ {
		if size += len(found[i].f) + 1; size > a.MaxBytes {
			break
		}
		files = append(files, found[i].f)
	}
	return &GlobResult{Files: files, Truncated: len(files) < len(found)}, nil
}

func (o *Ops) denyPatterns() []string {
	if o.cfg.DenyRead != nil {
		return o.cfg.DenyRead
	}
	return DefaultDenyRead
}

func (o *Ops) grep(ctx context.Context, a *GrepArgs) (*GrepResult, error) {
	base, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if o.rg {
		return o.ripgrep(ctx, base, a)
	}
	return o.walkGrep(ctx, base, a)
}

func (o *Ops) ripgrep(ctx context.Context, base string, a *GrepArgs) (*GrepResult, error) {
	args := []string{"--no-heading", "--color", "never", "--max-columns", "500", "-g", "!.autopilot"}
	for _, g := range o.denyPatterns() {
		args = append(args, "-g", "!"+g)
	}
	if a.IgnoreCase {
		args = append(args, "-i")
	}
	if a.Glob != "" {
		args = append(args, "-g", a.Glob)
	}
	switch a.Mode {
	case "files":
		args = append(args, "-l")
	case "count":
		args = append(args, "-c")
	case "content":
		args = append(args, "-n")
		if a.Context > 0 {
			args = append(args, "-C", strconv.Itoa(a.Context))
		}
	}
	args = append(args, "-e", a.Pattern, base)
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "rg", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 2 {
		msg := stderr.String()
		if msg == "" {
			msg = "grep failed"
		}
		return nil, errors.New(msg[:min(len(msg), 2000)])
	}
	if err != nil && cmd.ProcessState == nil {
		return nil, err
	}
	var lines []string
	for _, l := range strings.Split(stdout.String(), "\n") {
		if l != "" {
			lines = append(lines, l)
		}
	}
	return grepResult(lines, a), nil
}

// grepResult keeps at most limit lines and maxBytes bytes of a search.
func grepResult(lines []string, a *GrepArgs) *GrepResult {
	var b strings.Builder
	n := 0
	for ; n < len(lines) && n < a.Limit; n++ {
		if b.Len()+len(lines[n])+1 > a.MaxBytes {
			break
		}
		if n > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(lines[n])
	}
	return &GrepResult{Output: b.String(), Truncated: n < len(lines)}
}

// walkGrep is the search without ripgrep: enough for small projects.
func (o *Ops) walkGrep(ctx context.Context, base string, a *GrepArgs) (*GrepResult, error) {
	pat := a.Pattern
	if a.IgnoreCase {
		pat = "(?i)" + pat
	}
	re, err := regexp.Compile(pat)
	if err != nil {
		return nil, argError("invalid pattern: " + err.Error())
	}
	var out []string
	errStop := errors.New("stop")
	err = filepath.WalkDir(base, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.IsDir() {
			if p != base && skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !d.Type().IsRegular() || o.unreadable(name) {
			return nil
		}
		if a.Glob != "" {
			if ok, _ := doublestar.Match(a.Glob, name); !ok {
				rel, _ := filepath.Rel(base, p)
				if ok, _ := doublestar.Match(a.Glob, filepath.ToSlash(rel)); !ok {
					return nil
				}
			}
		}
		info, err := d.Info()
		if err != nil || info.Size() > 5*1024*1024 {
			return nil
		}
		buf, err := os.ReadFile(p)
		if err != nil || isBinary(buf) {
			return nil
		}
		var hits []string
		sc := bufio.NewScanner(bytes.NewReader(buf))
		sc.Buffer(make([]byte, 0, 64*1024), 10*1024*1024)
		for i := 1; sc.Scan(); i++ {
			line := sc.Text()
			if re.MatchString(line) {
				hits = append(hits, fmt.Sprintf("%s:%d:%s", p, i, line[:min(len(line), 500)]))
			}
		}
		if len(hits) == 0 {
			return nil
		}
		switch a.Mode {
		case "files":
			out = append(out, p)
		case "count":
			out = append(out, fmt.Sprintf("%s:%d", p, len(hits)))
		default:
			out = append(out, hits...)
		}
		if len(out) > a.Limit {
			return errStop
		}
		return nil
	})
	if err != nil && !errors.Is(err, errStop) {
		return nil, err
	}
	return grepResult(out, a), nil
}
