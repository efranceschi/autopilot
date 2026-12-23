package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The server's agent_update call: installs the exact hash it names, refuses
// when the machine turned updates off, and stops Run to restart on the new version.
func TestAgentUpdateCall(t *testing.T) {
	serverPub, serverPriv, _ := ed25519.GenerateKey(rand.Reader)
	sum := strings.Repeat("a", 64)
	cases := []struct {
		name, updates, version string
		ok, denied, restart    bool
	}{
		{"installs and restarts", "", "9.9.9", true, false, true},
		{"same version", "", Version, true, false, false},
		{"manual policy", "manual", "9.9.9", false, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := newFakeServer(t, spki(t, serverPub))
			defer srv.Close()
			cfg := agentConfig(t, "ws"+strings.TrimPrefix(srv.URL, "http"), spki(t, serverPub), []string{tempRoot(t)})
			cfg.Updates = c.updates
			var got atomic.Value
			tun := NewTunnel(cfg, TunnelOptions{Log: func(string) {}, Update: func(_ context.Context, s string) error {
				got.Store(s)
				return nil
			}})
			done := make(chan error, 1)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() { done <- tun.Run(ctx) }()
			<-srv.ready
			time.Sleep(50 * time.Millisecond)
			p := fmt.Sprintf(`{"callId":"u1","stepId":null,"op":"agent_update","args":{"version":%q,"sha256":%q},"ts":%f}`, c.version, sum, nowMs())
			srv.send(t, map[string]string{"type": "tool.call", "payload": p, "sig": b64(ed25519.Sign(serverPriv, []byte(p)))})

			select {
			case <-done:
				if !c.restart {
					t.Fatal("Run returned without an update")
				}
			case <-time.After(1500 * time.Millisecond):
				if c.restart {
					t.Fatal("Run did not stop for the restart")
				}
			}
			if tun.Restarting() != c.restart {
				t.Fatalf("Restarting() = %v", tun.Restarting())
			}
			// Run may stop before the server's side has read the answer.
			for end := time.Now().Add(2 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
				srv.mu.Lock()
				n := len(srv.results)
				srv.mu.Unlock()
				if n > 0 {
					break
				}
			}
			srv.mu.Lock()
			defer srv.mu.Unlock()
			if len(srv.results) != 1 {
				t.Fatalf("results: %v", srv.results)
			}
			r := srv.results[0]
			if (r["ok"] == true) != c.ok || (r["denied"] == true) != c.denied {
				t.Fatalf("result: %v", r)
			}
			if c.restart {
				if got.Load() != sum {
					t.Fatalf("installed %v", got.Load())
				}
				if res := r["result"].(map[string]any); res["updated"] != true || res["to"] != "9.9.9" {
					t.Fatalf("result: %v", res)
				}
			} else if got.Load() != nil {
				t.Fatal("installed without need")
			}
		})
	}
}
