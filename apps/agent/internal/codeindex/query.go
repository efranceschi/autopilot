package codeindex

import (
	"context"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// DefaultBytes is the most one answer takes: about 3k tokens of Claude's context.
const DefaultBytes = 12 * 1024

const (
	maxUses      = 30
	maxDefs      = 6
	maxBodyLines = 120
)

// out collects the answer to one query within its share of the budget.
type out struct {
	b     strings.Builder
	limit int
	cut   bool
}

func (o *out) line(format string, a ...any) bool {
	s := fmt.Sprintf(format, a...)
	if o.b.Len()+len(s)+1 > o.limit {
		o.cut = true
		return false
	}
	o.b.WriteString(s)
	o.b.WriteByte('\n')
	return true
}

type source struct {
	x     *Index
	lines map[string][]string
}

func (s *source) of(rel string) []string {
	l, ok := s.lines[rel]
	if !ok {
		b, err := os.ReadFile(filepath.Join(s.x.Root, filepath.FromSlash(rel)))
		if err == nil && !isBinary(b) {
			l = strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n")
		}
		s.lines[rel] = l
	}
	return l
}

func (s *source) at(rel string, n int) string {
	l := s.of(rel)
	if n < 1 || n > len(l) {
		return ""
	}
	t := strings.TrimSpace(l[n-1])
	if len(t) > 160 {
		t = t[:160] + "…"
	}
	return t
}

var testPath = regexp.MustCompile(`(^|/)(tests?|__tests__|spec)/|(^|/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec)\.[a-z]+|tests\.py|conftest\.py)$`)

// Explore answers each query: a file or folder of the project is outlined; a
// name (or Class.name) comes with its definitions, uses and tests.
func (x *Index) Explore(ctx context.Context, queries []string, maxBytes int) (string, bool, error) {
	if err := x.Refresh(ctx); err != nil {
		return "", false, err
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	if maxBytes <= 0 {
		maxBytes = DefaultBytes
	}
	src := &source{x: x, lines: map[string][]string{}}
	var all strings.Builder
	cut := false
	for i, q := range queries {
		o := &out{limit: max(500, (maxBytes-all.Len())/(len(queries)-i))}
		q = strings.TrimSpace(q)
		rel := strings.TrimPrefix(filepath.ToSlash(q), "./")
		if filepath.IsAbs(q) {
			if r, err := filepath.Rel(x.Root, q); err == nil {
				rel = filepath.ToSlash(r)
			}
		}
		rel = strings.TrimSuffix(path.Clean(rel), "/")
		switch {
		case x.files[rel] != nil:
			x.outline(o, src, rel)
		case x.isDir(rel):
			x.folder(o, src, rel)
		default:
			x.name(o, src, q)
		}
		if o.cut {
			o.b.WriteString("(resposta cortada: peça um nome ou arquivo por vez para ver o resto)\n")
			cut = true
		}
		all.WriteString(o.b.String())
		if i < len(queries)-1 {
			all.WriteByte('\n')
		}
	}
	return all.String(), cut, nil
}

func (x *Index) isDir(rel string) bool {
	if rel == "." {
		return true
	}
	for f := range x.files {
		if strings.HasPrefix(f, rel+"/") {
			return true
		}
	}
	return false
}

var declaration = regexp.MustCompile(`^\s*(export\s+)?(default\s+)?(public\s+|private\s+|protected\s+|static\s+|async\s+)*(function|class|interface|type|enum|def|func|struct|trait|impl|const\s+\w+\s*=\s*(async\s*)?(\(|function))\b`)

func (x *Index) outline(o *out, src *source, rel string) {
	e := x.files[rel]
	lines := src.of(rel)
	o.line("== %s (%d linhas)", rel, len(lines))
	if e.Info == nil {
		o.line("(esqueleto aproximado)")
		for i, l := range lines {
			if declaration.MatchString(l) && !o.line("%6d  %s", i+1, strings.TrimRight(src.at(rel, i+1), "{ ")) {
				return
			}
		}
		return
	}
	for _, d := range e.Info.Defs {
		if d.Local || d.Kind == "attribute" {
			continue
		}
		indent := ""
		if d.Scope != "" {
			indent = strings.Repeat("  ", strings.Count(d.Scope, ".")+1)
		}
		span := fmt.Sprintf("%d", d.Line)
		if d.End > d.Line {
			span = fmt.Sprintf("%d-%d", d.Line, d.End)
		}
		head := src.at(rel, d.Line)
		// Skip the decorators to the line that names it.
		for n := d.Line; strings.HasPrefix(head, "@") && n < d.End; n++ {
			head = src.at(rel, n+1)
		}
		if !o.line("%-9s %s%s", span, indent, head) {
			return
		}
	}
}

func (x *Index) folder(o *out, src *source, rel string) {
	o.line("== %s/", strings.TrimPrefix(rel, "."))
	for _, f := range x.paths() {
		if rel != "." && !strings.HasPrefix(f, rel+"/") {
			continue
		}
		var names []string
		if info := x.files[f].Info; info != nil {
			for _, d := range info.Defs {
				if d.Scope == "" && (d.Kind == "class" || d.Kind == "function") {
					names = append(names, d.Name)
				}
			}
		}
		s := strings.Join(names, ", ")
		if len(s) > 200 {
			s = s[:200] + "…"
		}
		if s != "" {
			s = ": " + s
		}
		if !o.line("%s%s", f, s) {
			return
		}
	}
}

type hit struct {
	file string
	def  Def
	ref  Ref
}

func inScope(scope, want string) bool {
	return want == "" || scope == want || strings.HasSuffix(scope, "."+want)
}

// name answers for one identifier.
func (x *Index) name(o *out, src *source, q string) {
	name, owner := q, ""
	if i := strings.LastIndex(q, "."); i > 0 && i < len(q)-1 {
		owner, name = q[:i], q[i+1:]
	}
	var defs, locals, uses, tests []hit
	localUses := 0
	var files []string
	for f := range x.names[name] {
		files = append(files, f)
	}
	sort.Strings(files)
	for _, f := range files {
		info := x.files[f].Info
		for _, d := range info.Defs {
			if d.Name != name {
				continue
			}
			if d.Local {
				locals = append(locals, hit{file: f, def: d})
			} else if inScope(d.Scope, owner) {
				defs = append(defs, hit{file: f, def: d})
			}
		}
		seen := map[int]bool{}
		for _, r := range info.Refs {
			if r.Name != name || seen[r.Line] {
				continue
			}
			if r.Local {
				localUses++
				continue
			}
			seen[r.Line] = true
			if testPath.MatchString(f) {
				tests = append(tests, hit{file: f, ref: r})
			} else {
				uses = append(uses, hit{file: f, ref: r})
			}
		}
	}
	// Definitions first: what something is matters more than a variable of the same name.
	rank := map[string]int{"class": 0, "function": 0, "method": 0, "constant": 1, "variable": 1, "attribute": 2}
	sort.SliceStable(defs, func(i, j int) bool {
		a, b := defs[i], defs[j]
		if ta, tb := testPath.MatchString(a.file), testPath.MatchString(b.file); ta != tb {
			return tb
		}
		return rank[a.def.Kind] < rank[b.def.Kind]
	})
	o.line("== %s", q)
	// Bodies take at most 70% of the share, so there is room for who uses it.
	budget := o.limit * 7 / 10
	for i, h := range defs {
		if i == maxDefs {
			o.line("Também definido em: %s", places(defs[i:]))
			break
		}
		x.body(o, src, h, budget)
	}
	if len(defs) == 0 && len(locals) > 0 {
		var where []hit
		for _, l := range locals {
			where = append(where, l)
		}
		o.line("Variável local ou parâmetro. Aparece em: %s", scopes(where))
		for i, h := range locals {
			if i == maxUses || !o.line("  %s:%d  %s", h.file, h.def.Line, src.at(h.file, h.def.Line)) {
				break
			}
		}
	}
	x.uses(o, src, "Usos", uses)
	x.uses(o, src, "Testes", tests)
	if len(defs) > 0 && localUses > 0 {
		o.line("(também é nome de variável local em outras funções)")
	}
	known := len(defs)+len(locals)+len(uses)+len(tests) > 0
	other := x.textSearch(o, src, name, known)
	if len(defs)+len(locals)+len(uses)+len(tests)+other == 0 {
		o.line("Não encontrado.")
		if near := x.similar(name); len(near) > 0 {
			o.line("Nomes parecidos: %s", strings.Join(near, ", "))
		}
	}
}

func (x *Index) body(o *out, src *source, h hit, budget int) {
	d := h.def
	full := d.Name
	if d.Scope != "" {
		full = d.Scope + "." + d.Name
	}
	end := d.End
	if d.Kind != "class" && d.Kind != "function" && d.Kind != "method" {
		end = min(d.End, d.Line+5)
	}
	if !o.line("-- %s:%d-%d  %s %s", h.file, d.Line, d.End, d.Kind, full) {
		return
	}
	lines := src.of(h.file)
	for n := d.Line; n <= end && n <= len(lines); n++ {
		if n-d.Line >= maxBodyLines || o.b.Len() > budget {
			o.line("       … (continua até a linha %d: leia com offset %d)", d.End, n)
			return
		}
		l := lines[n-1]
		if len(l) > 200 {
			l = l[:200] + "…"
		}
		o.line("%6d\t%s", n, l)
	}
}

func (x *Index) uses(o *out, src *source, title string, hits []hit) {
	if len(hits) == 0 {
		return
	}
	o.line("%s (%d):", title, len(hits))
	if len(hits) <= maxUses {
		for _, h := range hits {
			scope := h.ref.Scope
			if scope != "" {
				scope = "  [" + scope + "]"
			}
			if !o.line("  %s:%d%s  %s", h.file, h.ref.Line, scope, src.at(h.file, h.ref.Line)) {
				return
			}
		}
		return
	}
	// A very common name: how often per file, and where.
	var order []string
	byFile := map[string][]string{}
	for _, h := range hits {
		if byFile[h.file] == nil {
			order = append(order, h.file)
		}
		byFile[h.file] = append(byFile[h.file], fmt.Sprint(h.ref.Line))
	}
	for _, f := range order {
		l := byFile[f]
		more := ""
		if len(l) > 8 {
			l, more = l[:8], "…"
		}
		if !o.line("  %s (%d): linhas %s%s", f, len(byFile[f]), strings.Join(l, ", "), more) {
			return
		}
	}
}

// textSearch looks for the whole word in the files with no analysis (other
// languages, templates, a Python file that would not parse). When the name is
// not known from the analyzed code, the block around a declaration comes too;
// when it is, documentation is left out.
func (x *Index) textSearch(o *out, src *source, name string, known bool) int {
	word, err := regexp.Compile(`(^|[^\w$])` + regexp.QuoteMeta(name) + `($|[^\w$])`)
	if err != nil {
		return 0
	}
	found, shown, blocks := 0, 0, 0
	for _, f := range x.paths() {
		if x.files[f].Info != nil || strings.HasSuffix(f, ".lock") || strings.HasSuffix(f, ".min.js") || known && prose[strings.ToLower(path.Ext(f))] {
			continue
		}
		lines := src.of(f)
		for i, l := range lines {
			if !word.MatchString(l) {
				continue
			}
			if found == 0 {
				o.line("Em outros arquivos (busca aproximada por texto):")
			}
			found++
			if shown >= maxUses {
				continue
			}
			shown++
			o.line("  %s:%d  %s", f, i+1, src.at(f, i+1))
			if !known && blocks < 3 && declaration.MatchString(l) {
				blocks++
				for n := i + 1; n < blockEnd(lines, i); n++ {
					t := lines[n]
					if len(t) > 200 {
						t = t[:200] + "…"
					}
					o.line("%6d\t%s", n+1, t)
				}
			}
		}
	}
	if found > shown {
		o.line("  (mais %d; use grep para ver todos)", found-shown)
	}
	return found
}

var prose = map[string]bool{".md": true, ".txt": true, ".rst": true, ".po": true}

func indentOf(l string) int { return len(l) - len(strings.TrimLeft(l, " \t")) }

// blockEnd guesses where the block opened at line i ends, by braces or else by indentation.
func blockEnd(lines []string, i int) int {
	limit := min(len(lines), i+40)
	depth, braces := 0, false
	for n := i; n < limit; n++ {
		depth += strings.Count(lines[n], "{") - strings.Count(lines[n], "}")
		braces = braces || strings.Contains(lines[n], "{")
		if braces && depth <= 0 {
			return n + 1
		}
		if !braces && n > i && strings.TrimSpace(lines[n]) != "" && indentOf(lines[n]) <= indentOf(lines[i]) {
			return n
		}
	}
	return limit
}

func (x *Index) similar(name string) []string {
	low := strings.ToLower(name)
	var near []string
	for n := range x.names {
		if len(low) >= 3 && strings.Contains(strings.ToLower(n), low) {
			near = append(near, n)
		}
	}
	sort.Strings(near)
	return near[:min(len(near), 12)]
}

func places(h []hit) string {
	var s []string
	for _, x := range h[:min(len(h), 12)] {
		s = append(s, fmt.Sprintf("%s:%d", x.file, x.def.Line))
	}
	return strings.Join(s, ", ")
}

func scopes(h []hit) string {
	seen := map[string]bool{}
	var s []string
	for _, x := range h {
		k := x.file + " " + x.def.Scope
		if !seen[k] && len(s) < 12 {
			seen[k] = true
			s = append(s, k)
		}
	}
	return strings.Join(s, ", ")
}
