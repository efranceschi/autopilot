// Package codeindex keeps, for a project folder, where each name is defined and
// used, and answers "explore" queries with the code itself, so Claude does not
// have to search and read its way to it. Python is analyzed with a syntax tree;
// every other text file gets a plain whole-word search.
package codeindex

import (
	"path/filepath"
	"strings"
)

// Def is one definition. Scope is the enclosing class or function ("A.b").
type Def struct {
	Name, Kind, Scope string
	Line, End         int
	// Local: a variable or parameter that only exists inside its function.
	Local bool
}

// Ref is one use of a name.
type Ref struct {
	Name, Scope string
	Line        int
	Local       bool
}

// FileInfo is what one file defines and uses.
type FileInfo struct {
	Defs []Def
	Refs []Ref
}

// Language analyzes the files of one programming language. A new language is
// one implementation added to languages.
type Language interface {
	Extensions() []string
	// Analyze returns false when it cannot make sense of the file; it is then
	// searched as plain text, as files of unknown languages are.
	Analyze(src []byte) (*FileInfo, bool)
}

var languages = []Language{python{}}

var byExtension = func() map[string]Language {
	m := map[string]Language{}
	for _, l := range languages {
		for _, e := range l.Extensions() {
			m[e] = l
		}
	}
	return m
}()

func languageOf(path string) Language { return byExtension[strings.ToLower(filepath.Ext(path))] }
