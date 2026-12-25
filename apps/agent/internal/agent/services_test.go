//go:build !windows

package agent

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPortWait(t *testing.T) {
	if !has("python3") {
		t.Skip("python3")
	}
	o, root := newTestOps(t)
	r, err := run(t, o, "port", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	port := r.(*PortResult).Port
	wait := func(cmd string) *PortWaitResult {
		t.Helper()
		id := execOf(t, o, map[string]any{"command": cmd, "cwd": root, "background": true}).JobID
		r, err := run(t, o, "port_wait", map[string]any{"jobId": id, "port": port, "idleMs": 1500, "remindMs": 20000})
		if err != nil {
			t.Fatal(err)
		}
		return r.(*PortWaitResult)
	}
	if r := wait("echo quebrou; exit 3"); r.Ready || r.Running || r.Code == nil || *r.Code != 3 || !strings.Contains(r.Stdout, "quebrou") {
		t.Fatalf("ended: %+v", r)
	}
	if r := wait("sleep 30"); r.Ready || r.State != StateIdle {
		t.Fatalf("idle: %+v", r)
	}
	if r := wait(fmt.Sprintf("sleep 0.5; exec python3 -m http.server %d --bind 127.0.0.1", port)); !r.Ready || !r.Running {
		t.Fatalf("ready: %+v", r)
	}
	b, _ := run(t, o, "port", map[string]any{"port": port})
	if b.(*PortResult).Free {
		t.Fatal("the port is taken")
	}
}

func TestHTTP(t *testing.T) {
	o, _ := newTestOps(t)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login":
			http.SetCookie(w, &http.Cookie{Name: "s", Value: "1", Path: "/"})
			http.Redirect(w, r, "/me", http.StatusFound)
		case "/me":
			c, _ := r.Cookie("s")
			fmt.Fprintf(w, `{"cookie":%t}`, c != nil)
		case "/bin":
			w.Write([]byte{0, 1, 2})
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, strings.Repeat("é", 300))
		}
	}))
	defer srv.Close()
	r, err := run(t, o, "http", map[string]any{"maxBody": 100, "requests": []map[string]any{
		{"url": srv.URL + "/login", "method": "post", "body": "a=1"}, {"url": srv.URL + "/me"}, {"url": srv.URL + "/bin"}, {"url": srv.URL + "/x"}, {"url": "http://127.0.0.1:1/"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	a := r.(map[string][]HTTPAnswer)["answers"]
	if a[0].Status != 302 || a[0].Headers["Location"] != "/me" {
		t.Fatalf("%+v", a[0])
	}
	if !strings.Contains(a[1].Body, "\"cookie\": true") {
		t.Fatalf("%+v", a[1])
	}
	if a[2].Body != "" || a[2].Bytes != 3 {
		t.Fatalf("%+v", a[2])
	}
	if a[3].Status != 404 || !a[3].Truncated || len([]rune(a[3].Body)) != 100 {
		t.Fatalf("%+v", a[3])
	}
	if a[4].Error == "" {
		t.Fatalf("%+v", a[4])
	}
	// Reaching an address outside this machine needs a person, a read included; "localhost.x" is not this machine.
	for _, u := range []string{"https://example.com/x", "http://localhost.example.com/", "http://127.0.0.1.nip.io/"} {
		for _, method := range []string{"DELETE", "GET"} {
			if _, err := run(t, o, "http", map[string]any{"requests": []map[string]any{{"url": u, "method": method}}}); !IsDenied(err) {
				t.Fatalf("%s %s: %v", method, u, err)
			}
		}
	}
	if _, err := run(t, o, "http", map[string]any{"requests": []map[string]any{{"url": "file:///etc/passwd"}}}); err == nil {
		t.Fatal("only http")
	}
}
