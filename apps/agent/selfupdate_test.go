package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestFetchAgentChecksTheHash(t *testing.T) {
	bin := []byte("binário novo")
	sum := sha256.Sum256(bin)
	good := hex.EncodeToString(sum[:])
	hash := good
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := fmt.Sprintf("/agent/download/%s/%s", runtime.GOOS, runtime.GOARCH)
		switch r.URL.Path {
		case want + ".sha256":
			fmt.Fprintf(w, "%s  autopilot-agent\n", hash)
		case want:
			w.Write(bin)
		default:
			http.Error(w, "não há binário", http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	path, got, err := fetchAgent(srv.URL+"/", dir)
	if err != nil {
		t.Fatal(err)
	}
	if got != good {
		t.Fatalf("hash %s, quero %s", got, good)
	}
	if b, _ := os.ReadFile(path); string(b) != string(bin) || fileSum(path) != good {
		t.Fatal("arquivo baixado diferente")
	}

	hash = strings.Repeat("0", 64)
	if _, _, err := fetchAgent(srv.URL, t.TempDir()); err == nil || !strings.Contains(err.Error(), "não confere") {
		t.Fatalf("esperava erro de hash, veio %v", err)
	}
	if _, _, err := fetchAgent(srv.URL+"/outro", t.TempDir()); err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("esperava o erro do servidor, veio %v", err)
	}
}

func TestFetchAgentWaitsForPublication(t *testing.T) {
	bin := []byte("v2")
	sum := sha256.Sum256(bin)
	pending := 2
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if pending > 0 {
			pending--
			w.Header().Set("Retry-After", "7")
			http.Error(w, "a versão 0.3.0+abc do agente ainda está sendo publicada", http.StatusServiceUnavailable)
			return
		}
		if strings.HasSuffix(r.URL.Path, ".sha256") {
			fmt.Fprint(w, hex.EncodeToString(sum[:]))
			return
		}
		w.Write(bin)
	}))
	defer srv.Close()
	var waits []time.Duration
	sleep = func(d time.Duration) { waits = append(waits, d) }
	defer func() { sleep = time.Sleep }()
	if _, _, err := fetchAgent(srv.URL, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if len(waits) != 2 || waits[0] != 7*time.Second {
		t.Fatalf("esperas %v", waits)
	}

	pending = 100
	publishTries = 3
	defer func() { publishTries = 20 }()
	if _, _, err := fetchAgent(srv.URL, t.TempDir()); err == nil || !strings.Contains(err.Error(), "Agent binaries") {
		t.Fatalf("esperava desistir, veio %v", err)
	}
}

func TestReplaceFile(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "novo"), filepath.Join(dir, "autopilot-agent")
	os.WriteFile(src, []byte("v2"), 0o755)
	os.WriteFile(dst, []byte("v1"), 0o755)
	if err := replaceFile(src, dst); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(dst); string(b) != "v2" {
		t.Fatalf("conteúdo %q", b)
	}
	if fi, _ := os.Stat(dst); runtime.GOOS != "windows" && fi.Mode()&0o111 == 0 {
		t.Fatal("perdeu a permissão de execução")
	}
}

// An update from the server goes over the running binary when its folder is
// writable, else into ~/.autopilot-agent/bin, which the system copy hands over
// to only while it is the copy the update replaced.
func TestUpdateFromServerPlacesTheBinary(t *testing.T) {
	t.Setenv("AUTOPILOT_AGENT_HOME", t.TempDir())
	dir := t.TempDir()
	me := filepath.Join(dir, "autopilot-agent")
	os.WriteFile(me, []byte("versão velha"), 0o755)
	newBin := []byte("versão nova")
	sum := sha256.Sum256(newBin)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(newBin) }))
	defer srv.Close()

	if _, err := downloadAgent(srv.URL, strings.Repeat("0", 64)); err == nil {
		t.Fatal("accepted a binary with another hash")
	}
	body, err := downloadAgent(srv.URL, hex.EncodeToString(sum[:]))
	if err != nil {
		t.Fatal(err)
	}

	// Writable: replaced in place.
	got, err := place(body, me, true)
	if b, _ := os.ReadFile(me); err != nil || got != me || string(b) != "versão nova" {
		t.Fatalf("in place: %v %s %q", err, got, b)
	}

	// Not writable (the service's copy): an override, and the system copy hands over to it.
	os.WriteFile(me, []byte("versão velha"), 0o755)
	got, err = place(body, me, false)
	if err != nil || got != overridePath() {
		t.Fatalf("override: %v %s", err, got)
	}
	if handOverTarget(me) != overridePath() {
		t.Fatal("the system copy did not hand over")
	}
	if handOverTarget(overridePath()) != "" {
		t.Fatal("the override handed over to itself")
	}
	// Updated on the machine afterwards: the system copy wins, the override goes.
	os.WriteFile(me, []byte("versão ainda mais nova"), 0o755)
	if handOverTarget(me) != "" || fileExists(overridePath()) {
		t.Fatal("a stale override took over")
	}
}
