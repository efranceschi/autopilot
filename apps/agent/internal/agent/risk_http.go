package agent

// Where a call goes: asking a service of this machine is free, reaching
// another address needs a person, because even a read can carry data away in
// what it asks for. Same rules as the server's packages/protocol/src/risk.ts.

import (
	"regexp"
	"strings"
)

var (
	httpToolRe   = regexp.MustCompile(`\b(curl|wget)\b`)
	urlRe        = regexp.MustCompile("(?i)https?://[^\\s'\"`)<>]+")
	addressRe    = regexp.MustCompile(`(?i)^(?:([a-z][a-z0-9+.-]*)://)?([^/?#\\]*)(\\?)`)
	portRe       = regexp.MustCompile(`:(\d*|\$\w+|\$\{\w+(:-\d+)?\})$`)
	localSiteRe  = regexp.MustCompile(`^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|[a-z0-9._-]+\.(localhost|test))$`)
	assignWordRe = regexp.MustCompile(`^([A-Za-z_]\w*\+?=|-|[A-Za-z_]\w*$)`)
	assignPartRe = regexp.MustCompile(`(?s)^([A-Za-z_]\w*)(\+?)=(.*)$`)
	varRe        = regexp.MustCompile(`\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})`)
	splitsRe     = regexp.MustCompile(`\s|^-`)
	proxyEnvRe   = regexp.MustCompile(`(?i)^(https?|all)_proxy=`)
	placeRe      = regexp.MustCompile(`^(-I|--replace)`)
	readMethodRe = regexp.MustCompile(`(?i)^(GET|HEAD|OPTIONS)$`)
	declares     = set("export local readonly declare typeset")
)

// hereURL says whether an address is of this machine; one that can't be told is not.
func hereURL(raw string) bool {
	m := addressRe.FindStringSubmatch(raw)
	if m == nil || m[3] != "" {
		return m != nil && strings.EqualFold(m[1], "file")
	}
	if strings.EqualFold(m[1], "file") {
		return true
	}
	// What comes before the last @ is a user, not the site: http://localhost@evil.com
	host := strings.ToLower(m[2][strings.LastIndex(m[2], "@")+1:])
	return localSiteRe.MatchString(portRe.ReplaceAllString(host, ""))
}

// assignments is what the command line itself gives each variable; nil when that depends on the moment.
func assignments(parsed [][][]string) map[string]*string {
	vars := map[string]*string{}
	put := func(name string, value *string) {
		if old, seen := vars[name]; seen && (old == nil || value == nil || *old != *value) {
			value = nil
		}
		vars[name] = value
	}
	for _, pipeline := range parsed {
		for _, words := range pipeline {
			for len(words) > 0 && wrappers[words[0]] {
				words = words[1:]
			}
			if first := nth(words, 0); first == "for" || first == "read" || first == "select" {
				for _, v := range words[1:] {
					put(v, nil)
				}
			}
			if declares[nth(words, 0)] {
				words = words[1:]
			}
			only := true
			for _, w := range words {
				only = only && assignWordRe.MatchString(w)
			}
			if !only {
				continue
			}
			for _, w := range words {
				if m := assignPartRe.FindStringSubmatch(w); m != nil {
					if m[2] != "" {
						put(m[1], nil)
					} else {
						put(m[1], &m[3])
					}
				}
			}
		}
	}
	return vars
}

// expand puts the known variables in a word; false when it is not the single address it looks like.
func expand(word string, vars map[string]*string) (string, bool) {
	out := word
	for i := 0; i < 4; i++ {
		out = varRe.ReplaceAllStringFunc(out, func(all string) string {
			if v := vars[strings.Trim(all, "${}")]; v != nil {
				return *v
			}
			return all
		})
	}
	return out, out == word || !splitsRe.MatchString(out)
}

type httpFlags struct {
	short        string // options that take a value
	long         map[string]bool
	sends, moves *regexp.Regexp // those that send data, and those that can change where the call goes
}

var httpFlagsOf = map[string]httpFlags{
	"curl": {
		short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
		long:  set("url request data data-ascii data-binary data-raw data-urlencode json form form-string upload-file header user-agent user output output-dir write-out max-time connect-timeout retry retry-delay retry-max-time cookie cookie-jar referer cacert capath cert key cert-type key-type pass range continue-at limit-rate max-redirs max-filesize dump-header interface local-port proxy-user proxy-header noproxy resolve connect-to unix-socket abstract-unix-socket config proxy preproxy socks4 socks4a socks5 socks5-hostname ciphers tls-max aws-sigv4 oauth2-bearer rate speed-limit speed-time time-cond trace trace-ascii stderr netrc-file pinnedpubkey proto proto-redir proto-default parallel-max etag-save etag-compare keepalive-time url-query variable doh-url dns-servers"),
		sends: regexp.MustCompile(`^(d|F|T|data.*|json|form.*|upload-file)$`),
		moves: regexp.MustCompile(`^(K|x|config|resolve|connect-to|proxy|preproxy|socks.*|doh-url|dns-servers)$`),
	},
	"wget": {
		short: "aoeiBtOTwQPUlARDIX",
		long:  set("output-document output-file append-output directory-prefix header user-agent user password http-user http-password tries timeout dns-timeout connect-timeout read-timeout wait waitretry quota limit-rate referer load-cookies save-cookies post-data post-file body-data body-file method level accept reject domains ca-certificate certificate private-key base input-file execute config max-redirect progress report-speed cut-dirs secure-protocol prefer-family bind-address"),
		sends: regexp.MustCompile(`^(post-.*|body-.*)$`),
		moves: regexp.MustCompile(`^(e|i|B|execute|input-file|config|base)$`),
	},
}

// httpRisk: what a curl or wget does at another address; "" when it stays on this machine.
func httpRisk(name string, before, args []string, vars map[string]*string) string {
	flags := httpFlagsOf[name]
	var targets []string
	xargs, placed, away, sends, get := false, false, false, false, false
	method := ""
	for _, x := range before {
		xargs = xargs || baseName(x) == "xargs"
		placed = placed || placeRe.MatchString(x)
		away = away || proxyEnvRe.MatchString(x)
	}
	// xargs adds words that are not written here, unless it is told where they go.
	away = away || xargs && !placed
	option := func(key, value string) {
		sends = sends || flags.sends.MatchString(key)
		away = away || flags.moves.MatchString(key)
		switch key {
		case "url":
			targets = append(targets, value)
		case "X", "request", "method":
			method = value
		}
	}
options:
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--":
			targets = append(targets, args[i+1:]...)
			break options
		case strings.HasPrefix(a, "--"):
			key, value, joined := strings.Cut(a[2:], "=")
			get = get || key == "get"
			if flags.long[key] {
				if !joined {
					i++
					value = nth(args, i)
				}
				option(key, value)
			}
		case strings.HasPrefix(a, "-") && len(a) > 1:
			for j := 1; j < len(a); j++ {
				get = get || name == "curl" && a[j] == 'G'
				if strings.IndexByte(flags.short, a[j]) < 0 {
					continue
				}
				value := a[j+1:]
				if value == "" {
					i++
					value = nth(args, i)
				}
				option(a[j:j+1], value)
				break
			}
		default:
			targets = append(targets, a)
		}
	}
	for _, t := range targets {
		url, one := expand(t, vars)
		away = away || !one || !hereURL(url)
	}
	switch {
	case !away:
		return ""
	case method != "" && !readMethodRe.MatchString(method), method == "" && sends && !get:
		return "http_write"
	}
	return "http_read"
}
