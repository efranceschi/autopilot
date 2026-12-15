package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func spki(t *testing.T, pub ed25519.PublicKey) string {
	b, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return b64(b)
}

type fakeServer struct {
	*httptest.Server
	mu      sync.Mutex
	conn    *websocket.Conn
	results []map[string]any
	ready   chan struct{}
}

func newFakeServer(t *testing.T, serverKey string) *fakeServer {
	f := &fakeServer{ready: make(chan struct{})}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		f.mu.Lock()
		f.conn = c
		f.mu.Unlock()
		ctx := context.Background()
		c.Write(ctx, websocket.MessageText, []byte(`{"type":"challenge","nonce":"`+strings.Repeat("n", 32)+`"}`))
		for {
			_, raw, err := c.Read(ctx)
			if err != nil {
				return
			}
			var m map[string]any
			json.Unmarshal(raw, &m)
			switch m["type"] {
			case "auth":
				w, _ := json.Marshal(map[string]any{"type": "welcome", "agentId": "a", "heartbeatSec": 30, "serverKey": serverKey, "serverTime": nowMs()})
				c.Write(ctx, websocket.MessageText, w)
				close(f.ready)
			case "tool.result":
				f.mu.Lock()
				f.results = append(f.results, m)
				f.mu.Unlock()
			}
		}
	}))
	return f
}

func (f *fakeServer) send(t *testing.T, m any) {
	b, _ := json.Marshal(m)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.conn.Write(context.Background(), websocket.MessageText, b)
}

func agentConfig(t *testing.T, ws, pinned string, roots []string) *Config {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	der, _ := x509.MarshalPKCS8PrivateKey(priv)
	return &Config{WsURL: ws, AgentID: "a", PrivateKeyPem: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), AllowedRoots: roots, MaxParallelSteps: 1, ServerPublicKey: pinned}
}

func TestSignedCalls(t *testing.T) {
	serverPub, serverPriv, _ := ed25519.GenerateKey(rand.Reader)
	_, forger, _ := ed25519.GenerateKey(rand.Reader)
	root := tempRoot(t)
	srv := newFakeServer(t, spki(t, serverPub))
	defer srv.Close()
	tun := NewTunnel(agentConfig(t, "ws"+strings.TrimPrefix(srv.URL, "http"), spki(t, serverPub), []string{root}), TunnelOptions{Log: func(string) {}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go tun.Run(ctx)
	<-srv.ready
	time.Sleep(50 * time.Millisecond)

	call := func(key ed25519.PrivateKey, id string, ts float64) {
		p := fmt.Sprintf(`{"callId":%q,"stepId":null,"op":"workspace","args":{"projectKey":"p"},"ts":%f}`, id, ts)
		srv.send(t, map[string]string{"type": "tool.call", "payload": p, "sig": b64(ed25519.Sign(key, []byte(p)))})
	}
	call(serverPriv, "ok-1", nowMs())
	call(serverPriv, "ok-1", nowMs()) // replay
	call(forger, "forged", nowMs())
	call(serverPriv, "stale", nowMs()-3600_000)
	time.Sleep(300 * time.Millisecond)

	srv.mu.Lock()
	defer srv.mu.Unlock()
	var ok, denied int
	for _, r := range srv.results {
		if r["ok"] == true {
			ok++
			if r["callId"] != "ok-1" || r["result"].(map[string]any)["path"] != filepath.Join(root, "p") {
				t.Fatalf("result: %v", r)
			}
		} else if r["denied"] == true {
			denied++
		}
	}
	if ok != 1 || denied != 3 {
		t.Fatalf("ok=%d denied=%d: %v", ok, denied, srv.results)
	}
}

func TestRefusesChangedServerKey(t *testing.T) {
	pinned, _, _ := ed25519.GenerateKey(rand.Reader)
	other, _, _ := ed25519.GenerateKey(rand.Reader)
	srv := newFakeServer(t, spki(t, other))
	defer srv.Close()
	tun := NewTunnel(agentConfig(t, "ws"+strings.TrimPrefix(srv.URL, "http"), spki(t, pinned), nil), TunnelOptions{Log: func(string) {}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := tun.Run(ctx); err != ErrKeyChanged {
		t.Fatalf("want ErrKeyChanged, got %v", err)
	}
	if tun.Connected() {
		t.Fatal("must not stay connected")
	}
}

// The tunnel compresses, joins live output into few frames and, when the
// server asks, does not send the output a second time in the result.
func TestTrafficOverTunnel(t *testing.T) {
	serverPub, serverPriv, _ := ed25519.GenerateKey(rand.Reader)
	root := tempRoot(t)
	var mu sync.Mutex
	var outputs, results []map[string]any
	var ext string
	ready := make(chan struct{})
	var conn *websocket.Conn
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionContextTakeover})
		if err != nil {
			return
		}
		ext = w.Header().Get("Sec-WebSocket-Extensions")
		conn = c
		ctx := context.Background()
		c.Write(ctx, websocket.MessageText, []byte(`{"type":"challenge","nonce":"`+strings.Repeat("n", 32)+`"}`))
		for {
			_, raw, err := c.Read(ctx)
			if err != nil {
				return
			}
			var m map[string]any
			json.Unmarshal(raw, &m)
			mu.Lock()
			switch m["type"] {
			case "auth":
				w, _ := json.Marshal(map[string]any{"type": "welcome", "agentId": "a", "heartbeatSec": 30, "serverKey": spki(t, serverPub), "serverTime": nowMs()})
				c.Write(ctx, websocket.MessageText, w)
				close(ready)
			case "tool.output":
				outputs = append(outputs, m)
			case "tool.result":
				results = append(results, m)
			}
			mu.Unlock()
		}
	}))
	defer srv.Close()
	tun := NewTunnel(agentConfig(t, "ws"+strings.TrimPrefix(srv.URL, "http"), spki(t, serverPub), []string{root}), TunnelOptions{Log: func(string) {}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go tun.Run(ctx)
	<-ready
	if !strings.Contains(ext, "permessage-deflate") {
		t.Fatalf("compression not negotiated: %q", ext)
	}
	call := func(id string, args map[string]any) {
		a, _ := json.Marshal(args)
		p := fmt.Sprintf(`{"callId":%q,"stepId":null,"op":"exec","args":%s,"ts":%f}`, id, a, nowMs())
		b, _ := json.Marshal(map[string]string{"type": "tool.call", "payload": p, "sig": b64(ed25519.Sign(serverPriv, []byte(p)))})
		conn.Write(context.Background(), websocket.MessageText, b)
	}
	// 2000 lines printed one by one.
	cmd := `for i in $(seq 1 2000); do echo "linha $i"; done`
	call("omit", map[string]any{"command": cmd, "cwd": root, "omitStreamed": true})
	call("full", map[string]any{"command": cmd, "cwd": root})
	deadline := time.Now().Add(10 * time.Second)
	for {
		mu.Lock()
		n := len(results)
		mu.Unlock()
		if n == 2 || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	streamed := map[string]string{}
	frames := map[string]int{}
	for _, o := range outputs {
		id := o["callId"].(string)
		streamed[id] += o["chunk"].(string)
		frames[id]++
	}
	for _, r := range results {
		res := r["result"].(map[string]any)
		id := r["callId"].(string)
		if !strings.HasSuffix(streamed[id], "linha 2000\n") {
			t.Fatalf("%s: live output incomplete", id)
		}
		if frames[id] > 50 {
			t.Fatalf("%s: %d output frames for 2000 lines", id, frames[id])
		}
		if id == "omit" && (res["streamed"] != true || res["stdout"] != "") {
			t.Fatalf("omit: %v", res)
		}
		if id == "full" && (res["streamed"] == true || !strings.HasSuffix(res["stdout"].(string), "linha 2000\n")) {
			t.Fatalf("full: %v", res["streamed"])
		}
	}
	if len(results) != 2 {
		t.Fatalf("results: %d", len(results))
	}
}
