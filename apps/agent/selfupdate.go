package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/efranceschi/autopilot/apps/agent/internal/agent"
)

// The largest agent binary accepted from the server.
const maxBinary = 256 << 20

var httpClient = &http.Client{Timeout: 10 * time.Minute}

// fetchAgent downloads the agent for this platform from the server into dir
// and checks it against the hash the server publishes. Returns its path and hash.
func fetchAgent(server, dir string) (path, sum string, err error) {
	base := fmt.Sprintf("%s/agent/download/%s/%s", strings.TrimRight(server, "/"), runtime.GOOS, runtime.GOARCH)
	want, err := getWaiting(base+".sha256", 4096)
	if err != nil {
		return "", "", err
	}
	if len(want) < 64 {
		return "", "", errors.New("o servidor não informou o hash do agente")
	}
	wantSum := strings.ToLower(string(want[:64]))
	body, err := get(base, maxBinary)
	if err != nil {
		return "", "", err
	}
	got := sha256.Sum256(body)
	if hex.EncodeToString(got[:]) != wantSum {
		return "", "", fmt.Errorf("o arquivo baixado não confere com o hash do servidor (sha256 %s); tente de novo", hex.EncodeToString(got[:]))
	}
	name := "autopilot-agent"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	path = filepath.Join(dir, name)
	if err := os.WriteFile(path, body, 0o755); err != nil {
		return "", "", err
	}
	return path, wantSum, nil
}

// Right after a merge the server may still wait for the new version to be
// published: it answers 503 "sendo publicada" with Retry-After. Wait for it.
var (
	publishTries = 20
	sleep        = time.Sleep
)

type pendingError struct{ wait time.Duration }

func (pendingError) Error() string { return "a versão nova do agente ainda está sendo publicada" }

func getWaiting(url string, limit int64) ([]byte, error) {
	for i := 1; ; i++ {
		body, err := get(url, limit)
		var p pendingError
		if !errors.As(err, &p) || i > publishTries {
			if errors.As(err, &p) {
				return nil, fmt.Errorf("%w há mais de %d tentativas; veja o workflow \"Agent binaries\" do repositório", err, publishTries)
			}
			return body, err
		}
		say("A versão nova do agente ainda está sendo publicada; tentando de novo em %s (%d/%d)", p.wait, i, publishTries)
		sleep(p.wait)
	}
}

func get(url string, limit int64) ([]byte, error) {
	res, err := httpClient.Get(url)
	if err != nil {
		return nil, fmt.Errorf("não foi possível baixar %s: %w", url, err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusServiceUnavailable && strings.Contains(string(body), "sendo publicada") {
		wait := 30 * time.Second
		if n, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && n > 0 && n <= 300 {
			wait = time.Duration(n) * time.Second
		}
		return nil, pendingError{wait}
	}
	if res.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return nil, fmt.Errorf("o servidor respondeu %d para %s: %s", res.StatusCode, url, msg)
	}
	if int64(len(body)) > limit {
		return nil, fmt.Errorf("resposta grande demais de %s", url)
	}
	return body, nil
}

func fileSum(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

// selfUpdate fetches the agent the server offers now and installs it as the
// installer would without a code: it replaces the installed binaries and
// restarts the services. An agent run by hand from elsewhere is replaced in place.
func selfUpdate(args []string) error {
	server := strings.TrimRight(flag(args, "--server"), "/")
	if server == "" {
		cfg, err := mustConfig()
		if err != nil {
			return errors.New("esta máquina não está pareada: informe --server <url>")
		}
		server = strings.TrimRight(cfg.ServerURL, "/")
	}
	me, err := self()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "autopilot-agent-update-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	say("Baixando o agente (%s/%s) de %s", runtime.GOOS, runtime.GOARCH, server)
	fresh, sum, err := fetchAgent(server, dir)
	if err != nil {
		return err
	}
	if sum == fileSum(me) && !hasFlag(args, "--force") {
		say("O agente já está na versão do servidor (%s).", agent.Version)
		return nil
	}
	if hasFlag(args, "--check") {
		say("Há uma versão nova do agente no servidor. Rode 'autopilot-agent update' para instalar.")
		return nil
	}
	if installed() {
		// The new binary installs itself, with its own idea of where things go.
		cmd := exec.Command(fresh, "setup", "--server", server)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		return cmd.Run()
	}
	// Not installed by setup (a binary kept by hand): replace this one.
	if err := replaceFile(fresh, me); err != nil {
		return fmt.Errorf("não foi possível trocar %s: %w", me, err)
	}
	say("Agente em %s atualizado. Reinicie 'autopilot-agent run' para usar a versão nova.", me)
	return nil
}

// installed: setup put the agent in its places (a system service or the user's own copy).
func installed() bool {
	if runtime.GOOS == "linux" && fileExists(systemdUnit) {
		return true
	}
	u, err := currentUser()
	return err == nil && fileExists(userBin(u))
}

// replaceFile puts src in place of dst, even while dst runs.
func replaceFile(src, dst string) error {
	if runtime.GOOS == "windows" {
		// A running .exe cannot be overwritten, but it can be renamed.
		old := dst + ".old"
		_ = os.Remove(old)
		if err := os.Rename(dst, old); err != nil {
			return err
		}
	}
	return copyFile(src, dst, 0o755)
}

// ---- updates asked by the server ----------------------------------------------
//
// The running binary is replaced in place when its folder is writable (the
// user's own copy, or one kept by hand). The system copy of the Linux service
// (/usr/local/bin) belongs to root, so the service user keeps the new version
// in ~/.autopilot-agent/bin instead, and the system copy hands over to it at
// start, for as long as the system copy is the one it replaced: a later
// 'autopilot-agent update' run on the machine wins over it.

// handoffEnv marks a process started by the hand-over, so it does not hand over again.
const handoffEnv = "AUTOPILOT_AGENT_HANDOFF"

func overridePath() string {
	name := "autopilot-agent"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(agent.Home(), "bin", name)
}

// The sha256 of the binary the override replaced.
func overrideMark() string { return filepath.Join(agent.Home(), "bin", "replaces") }

// downloadAgent fetches the agent for this platform and checks it against wantSum (from the signed call).
func downloadAgent(server, wantSum string) ([]byte, error) {
	url := fmt.Sprintf("%s/agent/download/%s/%s", strings.TrimRight(server, "/"), runtime.GOOS, runtime.GOARCH)
	body, err := get(url, maxBinary)
	if err != nil {
		return nil, err
	}
	got := sha256.Sum256(body)
	if hex.EncodeToString(got[:]) != wantSum {
		return nil, fmt.Errorf("o arquivo baixado não confere com o hash pedido pelo servidor (sha256 %s)", hex.EncodeToString(got[:]))
	}
	return body, nil
}

// writable reports whether files can be created in dir.
func writable(dir string) bool {
	f, err := os.CreateTemp(dir, ".autopilot-agent-*")
	if err != nil {
		return false
	}
	f.Close()
	os.Remove(f.Name())
	return true
}

// writeBinary puts body at dst atomically, even while dst runs.
func writeBinary(body []byte, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(dst), ".autopilot-agent-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err := f.Write(body); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		// A running .exe cannot be overwritten, but it can be renamed.
		old := dst + ".old"
		_ = os.Remove(old)
		if fileExists(dst) {
			if err := os.Rename(dst, old); err != nil {
				return err
			}
		}
	}
	return os.Rename(tmp, dst)
}

// installFromServer installs the agent with sha256 wantSum from the paired
// server and returns the path to start it from.
func installFromServer(server, wantSum string) (string, error) {
	body, err := downloadAgent(server, wantSum)
	if err != nil {
		return "", err
	}
	me, err := self()
	if err != nil {
		return "", err
	}
	return place(body, me, writable(filepath.Dir(me)))
}

// place installs body over me when its folder can be written, else as this user's override of me.
func place(body []byte, me string, canWrite bool) (string, error) {
	if canWrite {
		if err := writeBinary(body, me); err != nil {
			return "", fmt.Errorf("não foi possível trocar %s: %w", me, err)
		}
		return me, nil
	}
	// The running copy is not ours to change (the service's, owned by root).
	ov := overridePath()
	if err := writeBinary(body, ov); err != nil {
		return "", err
	}
	if err := os.WriteFile(overrideMark(), []byte(fileSum(me)+"\n"), 0o644); err != nil {
		return "", err
	}
	return ov, nil
}

// handOver starts the version the server installed in ~/.autopilot-agent/bin
// in place of this one, while this binary is still the one it replaced.
// Returns only when there is nothing to hand over to.
func handOver(args []string) error {
	if os.Getenv(handoffEnv) != "" {
		return nil
	}
	me, err := self()
	if err != nil {
		return nil
	}
	ov := handOverTarget(me)
	if ov == "" {
		return nil
	}
	os.Setenv(handoffEnv, "1")
	return restartInto(ov, args)
}

// handOverTarget is the override that me should start instead ("" for none).
// An override whose system copy changed since is stale and removed.
func handOverTarget(me string) string {
	ov := overridePath()
	if me == ov || !fileExists(ov) {
		return ""
	}
	mark, _ := os.ReadFile(overrideMark())
	if strings.TrimSpace(string(mark)) != fileSum(me) {
		// This binary changed since (updated on the machine): it is the newer one.
		_ = os.Remove(ov)
		_ = os.Remove(overrideMark())
		return ""
	}
	return ov
}
