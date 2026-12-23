package agent

// A list of changes to files, applied whole or not at all.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type EditChange struct {
	// replace, create, overwrite, move or delete.
	Kind string `json:"kind"`
	Path string `json:"path"`
	Old  string `json:"old"`
	New  string `json:"new"`
	All  bool   `json:"all"`
	// create and overwrite: the whole file.
	Content string `json:"content"`
	// overwrite: the hash the file had when the caller saw it.
	ExpectedSha256 string `json:"expectedSha256"`
	To             string `json:"to"`
}

type EditFilesArgs struct {
	Changes []EditChange `json:"changes"`
}

func (a *EditFilesArgs) defaults() {}
func (a *EditFilesArgs) validate() error {
	if err := between("changes", len(a.Changes), 1, 200); err != nil {
		return err
	}
	for i, c := range a.Changes {
		if err := checkPathArg("path", c.Path); err != nil {
			return err
		}
		switch c.Kind {
		case "replace":
			if c.Old == "" {
				return argError(fmt.Sprintf("change %d: old is required", i+1))
			}
		case "create", "delete":
		case "overwrite":
			if c.ExpectedSha256 == "" {
				return argError(fmt.Sprintf("change %d: expectedSha256 is required", i+1))
			}
		case "move":
			if err := checkPathArg("to", c.To); err != nil {
				return err
			}
		default:
			return argError(fmt.Sprintf("change %d: unknown kind %q", i+1, c.Kind))
		}
	}
	return nil
}

// Excerpt is a piece of a file as it is after all the changes.
type Excerpt struct {
	Line  int    `json:"line"`
	Text  string `json:"text"`
	count int
}

type EditedFile struct {
	Kind         string    `json:"kind"`
	Path         string    `json:"path"`
	Replacements int       `json:"replacements,omitempty"`
	Sha256       string    `json:"sha256,omitempty"`
	Excerpts     []Excerpt `json:"excerpts,omitempty"`
	real         string
}

type EditFilesResult struct {
	Changes []EditedFile `json:"changes"`
}

const (
	excerptContext = 2
	excerptLines   = 40
	maxExcerpts    = 5
)

// batch holds what a list of changes has done so far, and how to undo it.
// Contents stay in memory until a move or a delete needs the disk.
type editBatch struct {
	o       *Ops
	files   map[string]*pendingFile
	order   []string
	undo    []func() error
	discard []string
}

type pendingFile struct {
	data  []byte
	dirty bool
}

func (b *editBatch) load(real string) (*pendingFile, error) {
	if f, ok := b.files[real]; ok {
		return f, nil
	}
	if err := b.o.checkReadable(real); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(real)
	if err != nil {
		return nil, err
	}
	f := &pendingFile{data: data}
	b.put(real, f)
	return f, nil
}

func (b *editBatch) put(real string, f *pendingFile) {
	if _, ok := b.files[real]; !ok {
		b.order = append(b.order, real)
	}
	b.files[real] = f
}

func (b *editBatch) exists(real string) bool {
	if _, ok := b.files[real]; ok {
		return true
	}
	_, err := os.Lstat(real)
	return err == nil
}

// flush writes what is pending. The contents are forgotten: what comes next reads the disk.
func (b *editBatch) flush() error {
	for _, real := range b.order {
		f := b.files[real]
		if !f.dirty {
			continue
		}
		before, err := os.ReadFile(real)
		switch {
		case errors.Is(err, os.ErrNotExist):
			made := firstMissing(filepath.Dir(real))
			b.undo = append(b.undo, func() error {
				err := os.Remove(real)
				if errors.Is(err, os.ErrNotExist) {
					err = nil
				}
				removeEmpty(filepath.Dir(real), made)
				return err
			})
		case err != nil:
			return err
		default:
			b.undo = append(b.undo, func() error { return atomicWrite(real, before) })
		}
		if err := atomicWrite(real, f.data); err != nil {
			return err
		}
	}
	b.files, b.order = map[string]*pendingFile{}, nil
	return nil
}

// firstMissing is the highest folder of dir that does not exist yet ("" when all do).
func firstMissing(dir string) string {
	missing := ""
	for {
		if _, err := os.Lstat(dir); err == nil {
			return missing
		}
		missing = dir
		up := filepath.Dir(dir)
		if up == dir {
			return missing
		}
		dir = up
	}
}

// removeEmpty takes away the folders made for a change, from dir up to top.
func removeEmpty(dir, top string) {
	if top == "" {
		return
	}
	for {
		if os.Remove(dir) != nil || dir == top {
			return
		}
		dir = filepath.Dir(dir)
	}
}

func (b *editBatch) rename(from, to string) error {
	made := firstMissing(filepath.Dir(to))
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	if err := os.Rename(from, to); err != nil {
		removeEmpty(filepath.Dir(to), made)
		return err
	}
	b.undo = append(b.undo, func() error {
		err := os.Rename(to, from)
		removeEmpty(filepath.Dir(to), made)
		return err
	})
	return nil
}

func (b *editBatch) rollback() error {
	var failed error
	for _, u := range slices.Backward(b.undo) {
		if err := u(); err != nil && failed == nil {
			failed = err
		}
	}
	return failed
}

// notRoot refuses to move or delete an allowed folder, or one that holds it.
func (o *Ops) notRoot(real string) error {
	for _, r := range o.roots() {
		if isInside(real, r) {
			return deny("an allowed folder itself cannot be moved or removed")
		}
	}
	return nil
}

func (o *Ops) editFiles(a *EditFilesArgs) (*EditFilesResult, error) {
	b := &editBatch{o: o, files: map[string]*pendingFile{}}
	res := &EditFilesResult{}
	fail := func(i int, err error) error {
		if len(a.Changes) > 1 {
			c := a.Changes[i]
			err = fmt.Errorf("change %d of %d (%s %s): %w", i+1, len(a.Changes), c.Kind, c.Path, err)
		}
		if back := b.rollback(); back != nil {
			return fmt.Errorf("%w. Undoing the changes before it also failed: %v", err, back)
		}
		return fmt.Errorf("%w\nNothing was changed.", err)
	}
	for i := range a.Changes {
		done, err := b.apply(&a.Changes[i], res)
		if err != nil {
			return nil, fail(i, err)
		}
		res.Changes = append(res.Changes, *done)
	}
	if err := b.flush(); err != nil {
		return nil, fail(len(a.Changes)-1, err)
	}
	for _, d := range b.discard {
		_ = os.RemoveAll(d)
	}
	final := map[string][]byte{}
	for i := range res.Changes {
		c := &res.Changes[i]
		if c.Kind == "delete" || c.Kind == "move" {
			continue
		}
		data, ok := final[c.real]
		if !ok {
			var err error
			if data, err = os.ReadFile(c.real); err != nil {
				c.Excerpts = nil // moved or deleted by a later change of the list
				continue
			}
			final[c.real] = data
		}
		c.Sha256 = sha(data)
		if c.Kind != "replace" {
			continue
		}
		lines := strings.Split(string(data), "\n")
		for j := range c.Excerpts {
			x := &c.Excerpts[j]
			from := max(0, min(x.Line-1-excerptContext, len(lines)))
			to := max(from, min(x.Line-1+x.count+excerptContext, len(lines), from+excerptLines))
			x.Line, x.Text = from+1, strings.Join(lines[from:to], "\n")
		}
	}
	return res, nil
}

func (b *editBatch) apply(c *EditChange, res *EditFilesResult) (*EditedFile, error) {
	real, err := b.o.checkPath(c.Path)
	if err != nil {
		return nil, err
	}
	out := &EditedFile{Kind: c.Kind, Path: c.Path, real: real}
	switch c.Kind {
	case "create":
		if b.exists(real) {
			return nil, errors.New("the file already exists: use replace, or overwrite after seeing it whole")
		}
		b.put(real, &pendingFile{data: []byte(c.Content), dirty: true})
	case "overwrite":
		f, err := b.load(real)
		if err != nil {
			return nil, err
		}
		if !f.dirty && sha(f.data) != c.ExpectedSha256 {
			return nil, errors.New("the file changed since it was read: read it again")
		}
		f.data, f.dirty = []byte(c.Content), true
	case "replace":
		f, err := b.load(real)
		if err != nil {
			return nil, err
		}
		if isBinary(f.data) {
			return nil, errors.New("binary file: its text cannot be replaced")
		}
		if err := replaceIn(f, c, out, res); err != nil {
			return nil, err
		}
	case "move", "delete":
		if err := b.flush(); err != nil {
			return nil, err
		}
		if err := b.o.notRoot(real); err != nil {
			return nil, err
		}
		// The path itself, not where a link at its end points to.
		dir, err := b.o.checkPath(filepath.Dir(filepath.Clean(c.Path)))
		if err != nil {
			return nil, err
		}
		from := filepath.Join(dir, filepath.Base(filepath.Clean(c.Path)))
		if _, err := os.Lstat(from); err != nil {
			return nil, fmt.Errorf("not found: %s", c.Path)
		}
		if c.Kind == "delete" {
			away := filepath.Join(dir, "."+newID("autopilot-del-"))
			if err := b.rename(from, away); err != nil {
				return nil, err
			}
			b.discard = append(b.discard, away)
			break
		}
		// A secret under another name would be readable.
		if err := b.o.checkReadable(from); err != nil {
			return nil, err
		}
		to, err := b.o.checkPath(c.To)
		if err != nil {
			return nil, err
		}
		if _, err := os.Lstat(to); err == nil {
			return nil, fmt.Errorf("the destination already exists: %s", c.To)
		}
		if err := b.rename(from, to); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// replaceIn changes the text in memory, and keeps where each change ended up.
func replaceIn(f *pendingFile, c *EditChange, out *EditedFile, res *EditFilesResult) error {
	text, old, with := string(f.data), c.Old, c.New
	n := strings.Count(text, old)
	if n == 0 && strings.Contains(text, "\r\n") && !strings.Contains(old, "\r") {
		// A file with Windows line ends: the caller saw plain ones.
		old, with = strings.ReplaceAll(old, "\n", "\r\n"), strings.ReplaceAll(strings.ReplaceAll(with, "\r\n", "\n"), "\n", "\r\n")
		n = strings.Count(text, old)
	}
	if n == 0 {
		return errors.New("no exact match for the old text." + closest(text, c.Old))
	}
	if n > 1 && !c.All {
		var at []string
		for i, from := 0, 0; i < n && i < 10; i++ {
			p := from + strings.Index(text[from:], old)
			at = append(at, fmt.Sprint(1+strings.Count(text[:p], "\n")))
			from = p + len(old)
		}
		return fmt.Errorf("the old text appears %d times (lines %s): include a neighbouring line to make it unique, or set all", n, strings.Join(at, ", "))
	}
	delta := strings.Count(with, "\n") - strings.Count(old, "\n")
	line, from := 1, 0
	var starts []int
	for range n {
		p := strings.Index(text[from:], old)
		line += strings.Count(text[from:from+p], "\n")
		starts = append(starts, line)
		line += strings.Count(old, "\n")
		from += p + len(old)
	}
	// Earlier changes of this file further down moved by what these added.
	for i := range res.Changes {
		if e := &res.Changes[i]; e.real == out.real {
			for j := range e.Excerpts {
				moved := 0
				for _, s := range starts {
					if s < e.Excerpts[j].Line {
						moved += delta
					}
				}
				e.Excerpts[j].Line += moved
			}
		}
	}
	for i, s := range starts {
		if i == maxExcerpts {
			break
		}
		out.Excerpts = append(out.Excerpts, Excerpt{Line: s + i*delta, count: 1 + strings.Count(with, "\n")})
	}
	out.Replacements = n
	f.data, f.dirty = []byte(strings.ReplaceAll(text, old, with)), true
	return nil
}

// closest names the lines most like the text that was not found.
func closest(text, old string) string {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	want := strings.Split(strings.Trim(strings.ReplaceAll(old, "\r\n", "\n"), "\n"), "\n")
	if len(want) > 60 {
		want = want[:60]
	}
	exactOnly := len(lines)*len(want) > 200_000
	grams := make([]map[string]int, len(want))
	for i, w := range want {
		grams[i] = bigrams(strings.TrimSpace(w))
	}
	best, at := 0.0, -1
	for s := range lines {
		score := 0.0
		for i, w := range want {
			if s+i >= len(lines) {
				break
			}
			l, w := strings.TrimSpace(lines[s+i]), strings.TrimSpace(w)
			switch {
			case w == "":
			case l == w:
				score++
			case !exactOnly:
				score += alike(grams[i], l) * 0.9
			}
		}
		if score > best {
			best, at = score, s
		}
	}
	if at < 0 || best < 0.4*float64(len(want)) {
		return " Nothing in the file looks like it."
	}
	to := min(at+len(want), len(lines), at+30)
	return fmt.Sprintf(" Closest, lines %d-%d:\n%s", at+1, to, strings.Join(lines[at:to], "\n"))
}

func bigrams(s string) map[string]int {
	if len(s) > 300 {
		s = s[:300]
	}
	m := map[string]int{}
	for i := 0; i+2 <= len(s); i++ {
		m[s[i:i+2]]++
	}
	return m
}

// alike is 1 for the same pairs of letters and 0 for none in common.
func alike(a map[string]int, s string) float64 {
	b := bigrams(s)
	common, total := 0, 0
	for k, n := range b {
		common += min(n, a[k])
		total += n
	}
	for _, n := range a {
		total += n
	}
	if total == 0 {
		return 0
	}
	return 2 * float64(common) / float64(total)
}
