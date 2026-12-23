package agent

// Services a step starts (an app, a database) and HTTP calls to them.

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// PortArgs asks for a free port, or whether one given is free.
type PortArgs struct {
	Port int `json:"port"`
}

func (a *PortArgs) defaults()       {}
func (a *PortArgs) validate() error { return between("port", a.Port, 0, 65535) }

type PortResult struct {
	Port int  `json:"port"`
	Free bool `json:"free"`
}

func (o *Ops) port(a *PortArgs) (*PortResult, error) {
	if a.Port > 0 {
		return &PortResult{Port: a.Port, Free: !accepts(a.Port)}, nil
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer l.Close()
	return &PortResult{Port: l.Addr().(*net.TCPAddr).Port, Free: true}, nil
}

func accepts(port int) bool {
	for _, host := range []string{"127.0.0.1", "::1"} {
		c, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), time.Second)
		if err == nil {
			c.Close()
			return true
		}
	}
	return false
}

// PortWaitArgs waits for a background command to accept connections on a port.
type PortWaitArgs struct {
	JobWaitArgs
	Port int `json:"port"`
}

func (a *PortWaitArgs) validate() error {
	if err := between("port", a.Port, 1, 65535); err != nil {
		return err
	}
	return a.JobWaitArgs.validate()
}

type PortWaitResult struct {
	JobOutputResult
	Ready bool `json:"ready"`
}

// detachedWait is how long a port may take to open after a command that ended
// well (docker compose up -d leaves the service starting).
const detachedWait = 30 * time.Second

func (o *Ops) portWait(ctx context.Context, a *PortWaitArgs, stepID *string) (*PortWaitResult, error) {
	j, err := o.job(a.JobID, stepID)
	if err != nil {
		return nil, err
	}
	from := time.Now()
	idle := time.Duration(a.IdleMs) * time.Millisecond
	var ended time.Time
	answer := func(ready bool, state string) (*PortWaitResult, error) {
		if ready && !j.finished() {
			time.Sleep(100 * time.Millisecond) // the line that says it is up is often printed just after
		}
		return &PortWaitResult{Ready: ready, JobOutputResult: *o.jobAnswer(a.JobID, j, state)}, nil
	}
	for {
		if accepts(a.Port) {
			return answer(true, j.state(idle, from))
		}
		if j.finished() {
			if ended.IsZero() {
				ended = time.Now()
			}
			if j.code == nil || *j.code != 0 || time.Since(ended) > detachedWait {
				return answer(false, StateDone)
			}
		} else {
			j.look()
			if j.state(idle, from) == StateIdle {
				return answer(false, StateIdle)
			}
			if time.Since(from) > time.Duration(a.RemindMs)*time.Millisecond {
				return answer(false, StateWorking)
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
}

type HTTPRequest struct {
	Method  string            `json:"method"`
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

type HTTPArgs struct {
	Requests  []HTTPRequest `json:"requests"`
	Approved  bool          `json:"approved"`
	TimeoutMs int           `json:"timeoutMs"`
	MaxBody   int           `json:"maxBody"`
}

func (a *HTTPArgs) defaults() { a.TimeoutMs, a.MaxBody = 60_000, 20_000 }
func (a *HTTPArgs) validate() error {
	if err := between("requests", len(a.Requests), 1, 50); err != nil {
		return err
	}
	for i := range a.Requests {
		r := &a.Requests[i]
		if r.Method == "" {
			r.Method = http.MethodGet
		}
		r.Method = strings.ToUpper(r.Method)
		u, err := url.Parse(r.URL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
			return argError(fmt.Sprintf("request %d: url must be a whole http or https address", i+1))
		}
	}
	if err := between("timeoutMs", a.TimeoutMs, 100, 3_600_000); err != nil {
		return err
	}
	return between("maxBody", a.MaxBody, 100, 1_000_000)
}

type HTTPAnswer struct {
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Status    int               `json:"status"`
	Headers   map[string]string `json:"headers"`
	Body      string            `json:"body"`
	Bytes     int64             `json:"bytes"`
	Truncated bool              `json:"truncated"`
	Error     string            `json:"error,omitempty"`
	Ms        int64             `json:"ms"`
}

// thisMachine says whether an address is of this machine only.
func thisMachine(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// httpBytes is the most of an answer that is read.
const httpBytes = 5 << 20

func (o *Ops) http(ctx context.Context, a *HTTPArgs) (map[string][]HTTPAnswer, error) {
	for _, r := range a.Requests {
		u, _ := url.Parse(r.URL)
		if !thisMachine(u.Hostname()) && !slices.Contains([]string{"GET", "HEAD", "OPTIONS"}, r.Method) {
			if err := o.checkRisk(&CommandRisk{Command: r.Method + " " + u.Scheme + "://" + u.Host + u.Path}, a.Approved); err != nil {
				return nil, err
			}
		}
	}
	jar, _ := cookiejar.New(nil)
	out := []HTTPAnswer{}
	for _, r := range a.Requests {
		u, _ := url.Parse(r.URL)
		tr := &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true}
		if thisMachine(u.Hostname()) {
			tr.Proxy = nil
			tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // a local app's own certificate
		}
		client := &http.Client{
			Transport: tr, Jar: jar, Timeout: time.Duration(a.TimeoutMs) * time.Millisecond,
			// Shown, not followed: the caller sees where it goes, and a request never leaves the machine by one.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
		out = append(out, httpDo(ctx, client, r, a.MaxBody))
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return map[string][]HTTPAnswer{"answers": out}, nil
}

func httpDo(ctx context.Context, client *http.Client, r HTTPRequest, maxBody int) (ans HTTPAnswer) {
	ans = HTTPAnswer{Method: r.Method, URL: r.URL, Headers: map[string]string{}}
	at := time.Now()
	defer func() { ans.Ms = time.Since(at).Milliseconds() }()
	req, err := http.NewRequestWithContext(ctx, r.Method, r.URL, strings.NewReader(r.Body))
	if err != nil {
		ans.Error = err.Error()
		return
	}
	for k, v := range r.Headers {
		if strings.EqualFold(k, "host") {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	if r.Body != "" && req.Header.Get("Content-Type") == "" {
		if json.Valid([]byte(r.Body)) {
			req.Header.Set("Content-Type", "application/json")
		} else {
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
	}
	res, err := client.Do(req)
	if err != nil {
		ans.Error = err.Error()
		return
	}
	defer res.Body.Close()
	ans.Status = res.StatusCode
	for k, v := range res.Header {
		ans.Headers[k] = strings.Join(v, "\n")
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, httpBytes))
	if err != nil {
		ans.Error = err.Error()
	}
	ans.Bytes = int64(len(body))
	if isBinary(body) || !utf8.Valid(body) && !strings.HasPrefix(res.Header.Get("Content-Type"), "text/") {
		return
	}
	if json.Valid(body) {
		var b bytes.Buffer
		if json.Indent(&b, body, "", "  ") == nil {
			body = b.Bytes()
		}
	}
	text := strings.ToValidUTF8(string(body), "�")
	if utf8.RuneCountInString(text) > maxBody {
		text, ans.Truncated = string([]rune(text)[:maxBody]), true
	}
	ans.Body = text
	return
}
