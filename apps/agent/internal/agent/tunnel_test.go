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
