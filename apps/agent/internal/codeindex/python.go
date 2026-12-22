package codeindex

import (
	"bytes"
	"strings"
	"sync"

	ts "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
)

type python struct{}

func (python) Extensions() []string { return []string{".py", ".pyi"} }

var pythonGrammar = sync.OnceValue(grammars.PythonLanguage)

func (python) Analyze(src []byte) (info *FileInfo, ok bool) {
	// A merge left unresolved is not Python: it is searched as text.
	if bytes.HasPrefix(src, []byte("<<<<<<< ")) || bytes.Contains(src, []byte("\n<<<<<<< ")) {
		return nil, false
	}
	// A file the parser cannot take must never bring the agent down.
	defer func() {
		if recover() != nil {
			info, ok = nil, false
		}
	}()
	lang := pythonGrammar()
	parser := ts.NewParser(lang)
	parser.SetTimeoutMicros(2_000_000)
	tree, err := parser.Parse(src)
	if err != nil || tree == nil {
		return nil, false
	}
	defer tree.Release()
	root := tree.RootNode()
	w := &pyWalk{lang: lang, src: src, info: &FileInfo{}, seen: map[string]bool{}}
	w.walk(root, pyScope{}, 0)
	if root.HasError() && len(w.info.Defs) == 0 {
		return nil, false
	}
	return w.info, true
}

type pyScope struct {
	name    string
	inClass bool
	// class is the innermost class, where self.x belongs.
	class  string
	locals map[string]bool // names local to the enclosing functions
}

func (s pyScope) inside(name string) string {
	if s.name == "" {
		return name
	}
	return s.name + "." + name
}

type pyWalk struct {
	lang *ts.Language
	src  []byte
	info *FileInfo
	seen map[string]bool
}

func (w *pyWalk) text(n *ts.Node) string { return string(w.src[n.StartByte():n.EndByte()]) }
func (w *pyWalk) kind(n *ts.Node) string { return n.Type(w.lang) }
func (w *pyWalk) field(n *ts.Node, name string) *ts.Node {
	return n.ChildByFieldName(name, w.lang)
}
func line(n *ts.Node) int { return int(n.StartPoint().Row) + 1 }

func (w *pyWalk) def(d Def) {
	key := d.Scope + "\x00" + d.Name + "\x00" + d.Kind
	// A variable assigned again is a use of the one already defined.
	if d.Kind != "function" && d.Kind != "method" && d.Kind != "class" {
		if w.seen[key] {
			w.info.Refs = append(w.info.Refs, Ref{Name: d.Name, Scope: d.Scope, Line: d.Line, Local: d.Local})
			return
		}
		w.seen[key] = true
	}
	w.info.Defs = append(w.info.Defs, d)
}

// targets calls fn for every plain name or self.x bound by an assignment's left side.
func (w *pyWalk) targets(n *ts.Node, fn func(n *ts.Node, attribute bool)) {
	if n == nil {
		return
	}
	switch w.kind(n) {
	case "identifier":
		fn(n, false)
	case "attribute":
		obj, attr := w.field(n, "object"), w.field(n, "attribute")
		if obj != nil && attr != nil && (w.text(obj) == "self" || w.text(obj) == "cls") {
			fn(attr, true)
		}
	case "pattern_list", "tuple_pattern", "list_pattern", "list_splat_pattern", "tuple", "list", "as_pattern_target":
		for i := 0; i < n.ChildCount(); i++ {
			w.targets(n.Child(i), fn)
		}
	}
}

// binding returns the left side when the node binds names.
func (w *pyWalk) binding(n *ts.Node) *ts.Node {
	switch w.kind(n) {
	case "assignment", "augmented_assignment", "for_statement", "for_in_clause":
		return w.field(n, "left")
	case "as_pattern":
		return w.field(n, "alias")
	case "named_expression":
		return w.field(n, "name")
	}
	return nil
}

// localsOf lists what a function binds: its parameters and what its body
// assigns, leaving out nested functions and names declared global or nonlocal.
func (w *pyWalk) localsOf(fn *ts.Node, outer map[string]bool) (map[string]bool, []*ts.Node) {
	locals := map[string]bool{}
	for k := range outer {
		locals[k] = true
	}
	var params []*ts.Node
	if p := w.field(fn, "parameters"); p != nil {
		for i := 0; i < p.NamedChildCount(); i++ {
			c := p.NamedChild(i)
			name := c
			if n := w.field(c, "name"); n != nil {
				name = n
			}
			for name != nil && w.kind(name) != "identifier" {
				name = name.NamedChild(0)
			}
			if name != nil {
				params = append(params, name)
				if t := w.text(name); t != "self" && t != "cls" {
					locals[t] = true
				}
			}
		}
	}
	global := map[string]bool{}
	var visit func(n *ts.Node, depth int)
	visit = func(n *ts.Node, depth int) {
		switch w.kind(n) {
		case "function_definition", "class_definition":
			return
		case "global_statement", "nonlocal_statement":
			for i := 0; i < n.NamedChildCount(); i++ {
				global[w.text(n.NamedChild(i))] = true
			}
		}
		w.targets(w.binding(n), func(t *ts.Node, attribute bool) {
			if !attribute {
				locals[w.text(t)] = true
			}
		})
		if depth < maxDepth {
			for i := 0; i < n.ChildCount(); i++ {
				visit(n.Child(i), depth+1)
			}
		}
	}
	if body := w.field(fn, "body"); body != nil {
		visit(body, 0)
	}
	for k := range global {
		delete(locals, k)
	}
	return locals, params
}

// maxDepth bounds the recursion on generated or pathological code.
const maxDepth = 400

func (w *pyWalk) walk(n *ts.Node, s pyScope, depth int) {
	if n == nil || depth > maxDepth {
		return
	}
	children := func(skip ...*ts.Node) {
	next:
		for i := 0; i < n.ChildCount(); i++ {
			c := n.Child(i)
			for _, k := range skip {
				if k != nil && c.StartByte() == k.StartByte() && c.EndByte() == k.EndByte() {
					continue next
				}
			}
			w.walk(c, s, depth+1)
		}
	}
	switch w.kind(n) {
	case "decorated_definition":
		target := w.field(n, "definition")
		for i := 0; i < n.ChildCount(); i++ {
			c := n.Child(i)
			if target != nil && c.StartByte() == target.StartByte() {
				before := len(w.info.Defs)
				w.walk(c, s, depth+1)
				if len(w.info.Defs) > before {
					w.info.Defs[before].Line = line(n) // the decorators are part of it
				}
				continue
			}
			w.walk(c, s, depth+1)
		}
	case "class_definition":
		name := w.field(n, "name")
		if name == nil {
			children()
			return
		}
		id := w.text(name)
		w.def(Def{Name: id, Kind: "class", Scope: s.name, Line: line(n), End: int(n.EndPoint().Row) + 1, Local: s.locals != nil})
		inner := pyScope{name: s.inside(id), inClass: true, class: s.inside(id), locals: s.locals}
		for i := 0; i < n.ChildCount(); i++ {
			if c := n.Child(i); c.StartByte() != name.StartByte() {
				w.walk(c, inner, depth+1)
			}
		}
	case "function_definition":
		name := w.field(n, "name")
		if name == nil {
			children()
			return
		}
		id := w.text(name)
		kind := "function"
		if s.inClass {
			kind = "method"
		}
		w.def(Def{Name: id, Kind: kind, Scope: s.name, Line: line(n), End: int(n.EndPoint().Row) + 1, Local: s.locals != nil})
		locals, params := w.localsOf(n, s.locals)
		inner := pyScope{name: s.inside(id), class: s.class, locals: locals}
		for _, p := range params {
			if t := w.text(p); t != "self" && t != "cls" {
				w.def(Def{Name: t, Kind: "parameter", Scope: inner.name, Line: line(p), End: line(p), Local: true})
			}
		}
		for i := 0; i < n.ChildCount(); i++ {
			c := n.Child(i)
			if c.StartByte() == name.StartByte() {
				continue
			}
			if w.kind(c) == "parameters" {
				w.parameterUses(c, s, depth+1)
				continue
			}
			w.walk(c, inner, depth+1)
		}
	case "assignment":
		left := w.field(n, "left")
		w.targets(left, func(t *ts.Node, attribute bool) {
			id := w.text(t)
			d := Def{Name: id, Scope: s.name, Line: line(t), End: int(n.EndPoint().Row) + 1}
			switch {
			case attribute:
				d.Kind, d.Scope = "attribute", s.class
			case s.locals != nil && s.locals[id]:
				d.Kind, d.Local = "local", true
			case strings.ToUpper(id) == id && strings.ToLower(id) != id:
				d.Kind = "constant"
			default:
				d.Kind = "variable"
			}
			w.def(d)
		})
		// The names bound above are not uses; anything else on the left (a[i], obj.x) is.
		if left != nil && w.kind(left) != "identifier" {
			w.walk(left, s, depth+1)
		}
		children(left)
	case "identifier":
		id := w.text(n)
		if id != "self" && id != "cls" {
			w.info.Refs = append(w.info.Refs, Ref{Name: id, Scope: s.name, Line: line(n), Local: s.locals[id]})
		}
	case "attribute":
		w.walk(w.field(n, "object"), s, depth+1)
		if a := w.field(n, "attribute"); a != nil {
			w.info.Refs = append(w.info.Refs, Ref{Name: w.text(a), Scope: s.name, Line: line(a)})
		}
	default:
		children()
	}
}

// parameterUses records the types and default values of a parameter list, not the names.
func (w *pyWalk) parameterUses(n *ts.Node, s pyScope, depth int) {
	for i := 0; i < n.NamedChildCount(); i++ {
		p := n.NamedChild(i)
		for _, f := range []string{"type", "value"} {
			if c := w.field(p, f); c != nil {
				w.walk(c, s, depth+1)
			}
		}
	}
}
