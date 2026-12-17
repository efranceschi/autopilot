package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func resetPins() {
	pinsMu.Lock()
	pins = nil
	pinsMu.Unlock()
}

func TestPinnedCertificate(t *testing.T) {
	resetPins()
	t.Cleanup(resetPins)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer srv.Close()
	pin := SPKIPin(srv.Certificate())

	_, err := HTTPClient(5 * time.Second).Get(srv.URL)
	var untrusted *UntrustedCertError
	if !errors.As(err, &untrusted) || untrusted.Pin != pin {
		t.Fatalf("a self-signed certificate must be refused without a pin, got %v", err)
	}
	TrustPins("sha256//" + pin)
	res, err := HTTPClient(5 * time.Second).Get(srv.URL)
	if err != nil {
		t.Fatalf("pinned certificate refused: %v", err)
	}
	res.Body.Close()
}

func TestRefreshTLSTrust(t *testing.T) {
	resetPins()
	t.Cleanup(resetPins)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	spki, _ := x509.MarshalPKIXPublicKey(pub)
	var pin string
	signer := priv
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agents/tls-trust" {
			http.NotFound(w, r)
			return
		}
		st, _ := json.Marshal(trustStatement{Pin: pin, IssuedAt: time.Now().UnixMilli()})
		json.NewEncoder(w).Encode(map[string]string{"statement": string(st), "signature": b64(ed25519.Sign(signer, st))})
	}))
	defer srv.Close()
	cfg := &Config{ServerURL: srv.URL, ServerPublicKey: b64(spki)}

	// A statement about another certificate (what a party in the middle would relay).
	pin = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
	if _, err := RefreshTLSTrust(context.Background(), cfg); err == nil || !strings.Contains(err.Error(), "não é o que o servidor declara") {
		t.Fatalf("statement for another key accepted: %v", err)
	}
	// Signed by a key other than the one pinned at pairing.
	pin = SPKIPin(srv.Certificate())
	_, signer, _ = ed25519.GenerateKey(rand.Reader)
	if _, err := RefreshTLSTrust(context.Background(), cfg); err == nil || !strings.Contains(err.Error(), "assinatura") {
		t.Fatalf("statement with a foreign signature accepted: %v", err)
	}
	if len(cfg.TLSPins) != 0 || len(TrustedPins()) != 0 {
		t.Fatal("a refused statement must not pin anything")
	}
	signer = priv
	got, err := RefreshTLSTrust(context.Background(), cfg)
	if err != nil || got != pin || len(cfg.TLSPins) != 1 || cfg.TLSPins[0] != pin {
		t.Fatalf("refresh = %q, %v, pins %v", got, err, cfg.TLSPins)
	}
	res, err := HTTPClient(5 * time.Second).Get(srv.URL + "/api/agents/tls-trust")
	if err != nil {
		t.Fatalf("learned pin not trusted: %v", err)
	}
	res.Body.Close()
}

func TestAddPinKeepsTheNewest(t *testing.T) {
	resetPins()
	t.Cleanup(resetPins)
	cfg := &Config{}
	for _, p := range []string{"a", "b", "c", "d", "e", "e"} {
		AddPin(cfg, p)
	}
	if strings.Join(cfg.TLSPins, "") != "bcde" {
		t.Fatalf("pins = %v", cfg.TLSPins)
	}
}
