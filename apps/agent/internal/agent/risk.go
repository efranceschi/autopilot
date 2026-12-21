package agent

// Which commands never run without a person. Same rules as the server's
// packages/protocol/src/risk.ts: the command is read the way the shell reads
// it, so only command words count, not text in quotes or in a file being
// written. Both run the cases in packages/protocol/test/risk-cases.json.

import (
	"path"
	"regexp"
	"strings"
)

// CommandRisk says why a command needs a person.
type CommandRisk struct {
	ID      string
	Command string
}

var fallbackRisks = []struct {
	id string
	re *regexp.Regexp
}{
	{"sudo", regexp.MustCompile(`\b(sudo|doas)\b`)},
	{"git_push", regexp.MustCompile(`\bgit\s+push\b`)},
	{"git_remote", regexp.MustCompile(`\bgit\s+remote\b`)},
	{"rm_root", regexp.MustCompile(`(?i)\brm\s+-[a-z]*r[a-z]*f?\s+(/|~|\$HOME)(\s|$)`)},
	{"curl_sh", regexp.MustCompile(`\b(curl|wget)\b[^|]*\|\s*(ba|z|da)?sh\b`)},
	{"remote_shell", regexp.MustCompile(`\b(ssh|scp|rsync)\b`)},
	{"chmod_777", regexp.MustCompile(`\bchmod\s+-R\s+777\b`)},
	{"docker_publish", regexp.MustCompile(`\bdocker\s+(push|login)\b`)},
	{"npm_publish", regexp.MustCompile(`\bnpm\s+publish\b`)},
	{"mkfs", regexp.MustCompile(`\bmkfs\b`)},
	{"dd", regexp.MustCompile(`\bdd\s+if=`)},
}

var (
	shells   = map[string]bool{"sh": true, "bash": true, "zsh": true, "dash": true, "ksh": true}
	wrappers = map[string]bool{"env": true, "nohup": true, "time": true, "command": true, "exec": true, "nice": true, "xargs": true, "timeout": true, "stdbuf": true, "setsid": true}
	assignRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	digitsRe = regexp.MustCompile(`^\d+$`)
)

// IsRiskyCommand reports whether a command needs a person's approval.
func IsRiskyCommand(cmd string) bool {
	return RiskOf(cmd) != nil
}

// RiskOf returns why a command needs a person, or nil.
func RiskOf(cmd string) *CommandRisk {
	return readRisk(withoutWrittenText(cmd), 0)
}

// RiskOfArgv returns why a command given as argv (run without a shell) needs
// a person, or nil. A shell in it (sh -c '...') still has its script read.
func RiskOfArgv(argv []string) *CommandRisk {
	return wordsRisk(argv, 0)
}

func mkRisk(id string, words []string) *CommandRisk {
	c := strings.Join(words, " ")
	if len(c) > 300 {
		c = c[:300]
	}
	return &CommandRisk{ID: id, Command: c}
}

func readRisk(src string, depth int) *CommandRisk {
	if depth > 4 {
		return mkRisk("sudo", []string{src})
	}
	parsed, ok := parseShell(src, depth)
	if !ok {
		for _, f := range fallbackRisks {
			if m := f.re.FindString(src); m != "" {
				return &CommandRisk{ID: f.id, Command: m}
			}
		}
		return nil
	}
	for _, pipeline := range parsed {
		for i, words := range pipeline {
			if r := wordsRisk(words, depth); r != nil {
				return r
			}
			if i > 0 && shells[commandName(words)] {
				prev := commandName(pipeline[i-1])
				if prev == "curl" || prev == "wget" {
					w := append(append(append([]string{}, pipeline[i-1]...), "|"), words...)
					return mkRisk("curl_sh", w)
				}
			}
		}
	}
	return nil
}

func baseName(w string) string { return path.Base(strings.ReplaceAll(w, "\\", "/")) }

func stripWrappers(words []string) []string {
	w := words
	for {
		for len(w) > 0 && assignRe.MatchString(w[0]) {
			w = w[1:]
		}
		name := ""
		if len(w) > 0 {
			name = baseName(w[0])
		}
		if !wrappers[name] {
			return w
		}
		w = w[1:]
		for len(w) > 0 && (strings.HasPrefix(w[0], "-") || (name == "timeout" && len(w[0]) > 0 && w[0][0] >= '0' && w[0][0] <= '9')) {
			w = w[1:]
		}
	}
}

func commandName(words []string) string {
	w := stripWrappers(words)
	if len(w) == 0 {
		return ""
	}
	return baseName(w[0])
}

func gitSub(args []string) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-C" || a == "-c" || a == "--git-dir" || a == "--work-tree" || a == "--namespace":
			i++
		case !strings.HasPrefix(a, "-"):
			return a
		}
	}
	return ""
}

var recursiveRe = regexp.MustCompile(`^-[a-zA-Z]*[rR]`)
var chmodRRe = regexp.MustCompile(`^-[a-zA-Z]*R`)

func wordsRisk(words []string, depth int) *CommandRisk {
	w := stripWrappers(words)
	if len(w) == 0 {
		return nil
	}
	name := baseName(w[0])
	args := w[1:]
	has := func(f func(string) bool) bool {
		for _, a := range args {
			if f(a) {
				return true
			}
		}
		return false
	}
	first := ""
	if len(args) > 0 {
		first = args[0]
	}
	switch name {
	case "sudo", "doas":
		return mkRisk("sudo", w)
	case "git":
		switch gitSub(args) {
		case "push":
			return mkRisk("git_push", w)
		case "remote":
			return mkRisk("git_remote", w)
		}
		return nil
	case "rm":
		rec := has(func(a string) bool { return recursiveRe.MatchString(a) || a == "--recursive" })
		target := has(func(a string) bool {
			switch a {
			case "/", "/*", "~", "~/", "$HOME", "$HOME/", "${HOME}":
				return true
			}
			return false
		})
		if rec && target {
			return mkRisk("rm_root", w)
		}
		return nil
	case "ssh", "scp", "rsync", "sftp":
		return mkRisk("remote_shell", w)
	case "chmod":
		if has(chmodRRe.MatchString) && has(func(a string) bool { return a == "777" }) {
			return mkRisk("chmod_777", w)
		}
		return nil
	case "docker", "podman":
		if first == "push" || first == "login" {
			return mkRisk("docker_publish", w)
		}
		return nil
	case "npm", "pnpm", "yarn":
		if first == "publish" {
			return mkRisk("npm_publish", w)
		}
		return nil
	case "dd":
		if has(func(a string) bool { return strings.HasPrefix(a, "if=") || strings.HasPrefix(a, "of=") }) {
			return mkRisk("dd", w)
		}
		return nil
	case "eval":
		return readRisk(strings.Join(args, " "), depth+1)
	}
	if strings.HasPrefix(name, "mkfs") {
		return mkRisk("mkfs", w)
	}
	if shells[name] {
		for i, a := range args {
			if a == "-c" && i+1 < len(args) {
				return readRisk(args[i+1], depth+1)
			}
		}
	}
	return nil
}

// parseShell splits shell text into pipelines of simple commands (lists of
// words); command substitutions become pipelines of their own. ok is false
// when the text cannot be read (an unclosed quote or paren).
func parseShell(src string, depth int) ([][][]string, bool) {
	if depth > 5 {
		return nil, false
	}
	var pipelines, extra [][][]string
	var pipeline [][]string
	var words []string
	var word strings.Builder
	inWord, skipNext := false, false
	endWord := func() {
		if inWord {
			if skipNext {
				skipNext = false
			} else {
				words = append(words, word.String())
			}
		}
		word.Reset()
		inWord = false
	}
	endCommand := func() {
		endWord()
		if len(words) > 0 {
			pipeline = append(pipeline, words)
		}
		words = nil
	}
	endPipeline := func() {
		endCommand()
		if len(pipeline) > 0 {
			pipelines = append(pipelines, pipeline)
		}
		pipeline = nil
	}
	at := func(i int) byte {
		if i < len(src) {
			return src[i]
		}
		return 0
	}
	sub := func(start int, close byte) (int, bool) {
		level := 1
		i := start
		for i < len(src) {
			c := src[i]
			switch {
			case c == '\\':
				i += 2
			case c == '\'':
				j := strings.IndexByte(src[i+1:], '\'')
				if j < 0 {
					return 0, false
				}
				i += j + 2
			case c == '"':
				i++
				for i < len(src) && src[i] != '"' {
					if src[i] == '\\' {
						i += 2
					} else {
						i++
					}
				}
				if i >= len(src) {
					return 0, false
				}
				i++
			default:
				if close == ')' && c == '(' {
					level++
				}
				if c == close {
					level--
				}
				if level == 0 {
					inner, ok := parseShell(src[start:i], depth+1)
					if !ok {
						return 0, false
					}
					extra = append(extra, inner...)
					return i + 1, true
				}
				i++
			}
		}
		return 0, false
	}
	i := 0
	for i < len(src) {
		c := src[i]
		switch {
		case c == '\\':
			if at(i+1) == '\n' {
				i += 2
				continue
			}
			if i+1 < len(src) {
				word.WriteByte(src[i+1])
			}
			inWord = true
			i += 2
		case c == '\'':
			j := strings.IndexByte(src[i+1:], '\'')
			if j < 0 {
				return nil, false
			}
			word.WriteString(src[i+1 : i+1+j])
			inWord = true
			i += j + 2
		case c == '"':
			inWord = true
			i++
			for {
				if i >= len(src) {
					return nil, false
				}
				d := src[i]
				if d == '"' {
					i++
					break
				}
				switch {
				case d == '\\':
					if i+1 < len(src) {
						word.WriteByte(src[i+1])
					}
					i += 2
				case d == '$' && at(i+1) == '(':
					end, ok := sub(i+2, ')')
					if !ok {
						return nil, false
					}
					word.WriteString(src[i:end])
					i = end
				case d == '`':
					end, ok := sub(i+1, '`')
					if !ok {
						return nil, false
					}
					word.WriteString(src[i:end])
					i = end
				default:
					word.WriteByte(d)
					i++
				}
			}
		case c == '$' && at(i+1) == '(':
			end, ok := sub(i+2, ')')
			if !ok {
				return nil, false
			}
			word.WriteString(src[i:end])
			inWord = true
			i = end
		case c == '`':
			end, ok := sub(i+1, '`')
			if !ok {
				return nil, false
			}
			word.WriteString(src[i:end])
			inWord = true
			i = end
		case c == '#' && !inWord:
			for i < len(src) && src[i] != '\n' {
				i++
			}
		case c == ' ' || c == '\t':
			endWord()
			i++
		case c == '|':
			if at(i+1) == '|' {
				endPipeline()
				i += 2
			} else {
				endCommand()
				if at(i+1) == '&' {
					i += 2
				} else {
					i++
				}
			}
		case c == ';' || c == '\n' || c == '&' || c == '(' || c == ')':
			if c == '&' && (at(i+1) == '>' || (inWord && digitsRe.MatchString(word.String()) && len(word.String()) == 1)) {
				endWord()
				i++
				continue
			}
			endPipeline()
			if (c == '&' && at(i+1) == '&') || (c == ';' && at(i+1) == ';') {
				i += 2
			} else {
				i++
			}
		case c == '>' || c == '<':
			if inWord && digitsRe.MatchString(word.String()) {
				word.Reset()
				inWord = false
			}
			endWord()
			for i < len(src) && (src[i] == '>' || src[i] == '<' || src[i] == '&' || src[i] == '|') {
				i++
			}
			if i < len(src) && src[i] >= '0' && src[i] <= '9' && src[i-1] == '&' {
				for i < len(src) && src[i] >= '0' && src[i] <= '9' {
					i++
				}
			} else {
				skipNext = true
			}
		default:
			word.WriteByte(c)
			inWord = true
			i++
		}
	}
	endPipeline()
	return append(pipelines, extra...), true
}
