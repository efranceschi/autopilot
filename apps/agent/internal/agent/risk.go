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
	{"git_remote", regexp.MustCompile(`\bgit\s+remote\s+(add|set-url|set-head|set-branches|remove|rm|rename|prune|update)\b`)},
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
// Only what leaves the project or cannot be undone needs one; looking (git
// remote -v, sudo -n true, git push --dry-run) never does. inside are the
// folders it may delete in.
func RiskOf(cmd string, inside ...string) *CommandRisk {
	return readRisk(withoutWrittenText(cmd), 0, inside)
}

// RiskOfArgv returns why a command given as argv (run without a shell) needs
// a person, or nil. A shell in it (sh -c '...') still has its script read.
// Only the server builds an argv: its own calls to gh (open or merge the
// project's pull request) are what the project was set up to do.
func RiskOfArgv(argv []string, inside ...string) *CommandRisk {
	r := wordsRisk(argv, 0, inside)
	if r != nil && r.ID == "forge_write" {
		return nil
	}
	return r
}

func mkRisk(id string, words []string) *CommandRisk {
	c := strings.Join(words, " ")
	if len(c) > 300 {
		c = c[:300]
	}
	return &CommandRisk{ID: id, Command: c}
}

func readRisk(src string, depth int, inside []string) *CommandRisk {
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
			if r := wordsRisk(words, depth, inside); r != nil {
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
		// `command -v sudo` only asks where a program is.
		if name == "command" && len(w) > 1 && (w[1] == "-v" || w[1] == "-V") {
			return nil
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

// gitWords is git's own command and what follows it, past git's options.
func gitWords(args []string) []string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-C" || a == "-c" || a == "--git-dir" || a == "--work-tree" || a == "--namespace":
			i++
		case !strings.HasPrefix(a, "-"):
			return args[i:]
		}
	}
	return nil
}

func hasArg(args []string, any ...string) bool {
	for _, a := range args {
		for _, x := range any {
			if a == x {
				return true
			}
		}
	}
	return false
}

func plainArgs(args []string) []string {
	var out []string
	for _, a := range args {
		if !strings.HasPrefix(a, "-") {
			out = append(out, a)
		}
	}
	return out
}

func nth(w []string, i int) string {
	if i < len(w) {
		return w[i]
	}
	return ""
}

func gitRisk(args []string) string {
	w := gitWords(args)
	if len(w) == 0 {
		return ""
	}
	rest := w[1:]
	p := plainArgs(rest)
	switch w[0] {
	case "push":
		if !hasArg(rest, "--dry-run", "-n") {
			return "git_push"
		}
	case "remote":
		if what := nth(p, 0); what != "" && what != "show" && what != "get-url" {
			return "git_remote"
		}
	case "config":
		if !hasArg(rest, "--global", "--system") {
			return ""
		}
		reads := hasArg(rest, "--get", "--get-all", "--get-regexp", "--list", "-l") || nth(p, 0) == "get" || nth(p, 0) == "list" || len(p) < 2
		if !reads || hasArg(rest, "--unset", "--unset-all", "--remove-section", "--rename-section", "--edit", "-e") {
			return "git_global"
		}
	}
	return ""
}

// sudoAsks: sudo that only asks whether it could (sudo -n true, sudo -l, sudo -V).
func sudoAsks(args []string) bool {
	if hasArg(args, "-V", "--version", "-l", "--list") {
		return true
	}
	p := plainArgs(args)
	return hasArg(args, "-n", "--non-interactive") && (len(p) == 0 || (len(p) == 1 && p[0] == "true"))
}

var (
	homePathRe    = regexp.MustCompile(`^(~|\$HOME|\$\{HOME\})/`)
	dotsRe        = regexp.MustCompile(`(^|/)\.\.(/|$)`)
	tempRe        = regexp.MustCompile(`^(/tmp|/private/tmp|/var/tmp|/var/folders|/private/var/folders|\$TMPDIR|\$\{TMPDIR\})/.`)
	remotePathRe  = regexp.MustCompile(`^(rsync|sftp|scp|ssh)://|^[^/\s:]+:`)
	httpRe        = regexp.MustCompile(`(?i)^https?://`)
	localHostRe   = regexp.MustCompile(`(?i)^https?://(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|[^/:?#@]+\.(localhost|test))([/:?#]|$)`)
	dataFlagRe    = regexp.MustCompile(`^(-d.*|--data.*|--json(=.*)?|-F.*|--form.*|-T.*|--upload-file(=.*)?|--post-.*|--body-.*)$`)
	writeMethodRe = regexp.MustCompile(`(?i)^(POST|PUT|PATCH|DELETE)$`)
	httpMethodRe  = regexp.MustCompile(`^(?:-X|--request=|--method=)(.+)$`)
	apiMethodRe   = regexp.MustCompile(`^(?:-X|--method=)(.+)$`)
	apiFieldRe    = regexp.MustCompile(`^(-f|-F|--field|--raw-field|--input|--form)(=|$)`)
	serviceReadRe = regexp.MustCompile(`^(is-|list-|get-)`)
)

// outside: an absolute path (or one in the home folder) that is neither temporary nor in the folders given.
func outside(p string, inside []string) bool {
	if homePathRe.MatchString(p) {
		return true
	}
	if !strings.HasPrefix(p, "/") {
		return false
	}
	if dotsRe.MatchString(p) {
		return true
	}
	if tempRe.MatchString(p) {
		return false
	}
	for _, d := range inside {
		if d != "" && strings.HasPrefix(p, strings.TrimRight(d, "/")+"/") {
			return false
		}
	}
	return true
}

func httpWrites(args []string) bool {
	away := false
	for _, a := range args {
		away = away || (httpRe.MatchString(a) && !localHostRe.MatchString(a))
	}
	if !away || hasArg(args, "-G", "--get") {
		return false
	}
	for i, a := range args {
		if dataFlagRe.MatchString(a) {
			return true
		}
		if (a == "-X" || a == "--request" || a == "--method") && writeMethodRe.MatchString(nth(args, i+1)) {
			return true
		}
		if m := httpMethodRe.FindStringSubmatch(a); m != nil && writeMethodRe.MatchString(m[1]) {
			return true
		}
	}
	return false
}

func set(words string) map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(words) {
		m[w] = true
	}
	return m
}

var (
	forgeVerbs  = set("merge close create comment note delete edit update review reopen upload publish sync fork archive unarchive rename transfer lock unlock pin unpin ready approve revoke rebase run rerun cancel retry trigger enable disable set remove add import")
	forgeLocal  = set("auth config alias extension completion")
	serviceRead = set("status show cat help list print blame")
	infraVerbs  = map[string]map[string]bool{
		"terraform": set("apply destroy import taint"),
		"tofu":      set("apply destroy import taint"),
		"pulumi":    set("up destroy"),
		"kubectl":   set("delete apply create replace patch scale drain edit set rollout"),
		"helm":      set("install upgrade uninstall delete rollback"),
	}
	publishVerbs = map[string]map[string]bool{
		"twine": set("upload"), "cargo": set("publish"), "gem": set("push"), "poetry": set("publish"), "uv": set("publish"), "flit": set("publish"), "bun": set("publish"),
	}
)

// forgeWrites: the calls of gh and glab that change something on the site.
func forgeWrites(args []string) bool {
	if nth(args, 0) == "api" {
		method := ""
		for i, a := range args {
			if a == "-X" || a == "--method" {
				method = nth(args, i+1)
				break
			}
		}
		if method == "" {
			for _, a := range args {
				if m := apiMethodRe.FindStringSubmatch(a); m != nil {
					method = m[1]
					break
				}
			}
		}
		if method != "" {
			return strings.ToUpper(method) != "GET"
		}
		for _, a := range args {
			if apiFieldRe.MatchString(a) {
				return true
			}
		}
		return false
	}
	if hasArg(args, "--help", "-h") {
		return false
	}
	p := plainArgs(args)
	return len(p) > 0 && !forgeLocal[p[0]] && forgeVerbs[nth(p, 1)]
}

func dockerRisk(args []string) string {
	w := plainArgs(args)
	first, second := nth(w, 0), nth(w, 1)
	if first == "push" || first == "login" || (first == "image" && second == "push") {
		return "docker_publish"
	}
	if hasArg(args, "compose") {
		if hasArg(w, "down") && hasArg(args, "-v", "--volumes") {
			return "docker_data"
		}
		if hasArg(w, "push") {
			return "docker_publish"
		}
		return ""
	}
	if (first == "volume" && (second == "rm" || second == "remove" || second == "prune")) || (first == "system" && second == "prune") {
		return "docker_data"
	}
	return ""
}

var recursiveRe = regexp.MustCompile(`^-[a-zA-Z]*[rR]`)
var chmodRRe = regexp.MustCompile(`^-[a-zA-Z]*R`)

func wordsRisk(words []string, depth int, inside []string) *CommandRisk {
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
		if sudoAsks(args) {
			return nil
		}
		return mkRisk("sudo", w)
	case "git":
		if id := gitRisk(args); id != "" {
			return mkRisk(id, w)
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
		if rec {
			for _, a := range plainArgs(args) {
				if outside(a, inside) {
					return mkRisk("rm_outside", w)
				}
			}
		}
		return nil
	case "ssh", "sftp":
		if hasArg(args, "-V") {
			return nil
		}
		return mkRisk("remote_shell", w)
	case "scp", "rsync":
		for _, a := range plainArgs(args) {
			if remotePathRe.MatchString(a) {
				return mkRisk("remote_shell", w)
			}
		}
		return nil
	case "chmod":
		if has(chmodRRe.MatchString) && has(func(a string) bool { return a == "777" }) {
			return mkRisk("chmod_777", w)
		}
		return nil
	case "docker", "podman":
		if id := dockerRisk(args); id != "" {
			return mkRisk(id, w)
		}
		return nil
	case "docker-compose":
		if hasArg(plainArgs(args), "down") && hasArg(args, "-v", "--volumes") {
			return mkRisk("docker_data", w)
		}
		return nil
	case "gh", "glab":
		if forgeWrites(args) {
			return mkRisk("forge_write", w)
		}
		return nil
	case "curl", "wget":
		if httpWrites(args) {
			return mkRisk("http_write", w)
		}
		return nil
	case "crontab":
		if hasArg(args, "-l") {
			return nil
		}
		return mkRisk("cron", w)
	case "systemctl", "launchctl":
		if verb := nth(plainArgs(args), 0); verb == "" || serviceRead[verb] || serviceReadRe.MatchString(verb) {
			return nil
		}
		return mkRisk("service", w)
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
		return readRisk(strings.Join(args, " "), depth+1, inside)
	}
	verb := nth(plainArgs(args), 0)
	if infraVerbs[name][verb] {
		if hasArg(args, "--dry-run", "--dry-run=client", "--dry-run=server") {
			return nil
		}
		return mkRisk("infra", w)
	}
	if publishVerbs[name][verb] {
		if hasArg(args, "--dry-run") {
			return nil
		}
		return mkRisk("pkg_publish", w)
	}
	if strings.HasPrefix(name, "mkfs") {
		return mkRisk("mkfs", w)
	}
	if shells[name] {
		for i, a := range args {
			if a == "-c" && i+1 < len(args) {
				return readRisk(args[i+1], depth+1, inside)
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
