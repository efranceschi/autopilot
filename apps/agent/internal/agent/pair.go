package agent

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"
)

// Pair registers this machine with a one-time code. Only the public key is sent.
func Pair(serverURL, code string) (*Config, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, err
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, err
	}
	host, _ := os.Hostname()
	body, _ := json.Marshal(map[string]string{"code": strings.ToUpper(strings.TrimSpace(code)), "publicKey": b64(spki), "hostname": host})
	u, err := url.JoinPath(strings.TrimRight(serverURL, "/"), "/api/agents/pair")
	if err != nil {
		return nil, err
	}
	client := HTTPClient(30 * time.Second)
	res, err := client.Post(u, "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("pairing failed: %w", err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode/100 != 2 {
		return nil, fmt.Errorf("pairing failed: %d %s", res.StatusCode, strings.TrimSpace(string(raw)))
	}
	var r struct {
		AgentID   string `json:"agentId"`
		WsURL     string `json:"wsUrl"`
		ServerKey string `json:"serverKey"`
	}
	if err := json.Unmarshal(raw, &r); err != nil || r.AgentID == "" || r.WsURL == "" || len(r.ServerKey) < 40 {
		return nil, errors.New("pairing failed: unexpected answer from the server")
	}
	return &Config{
		ServerURL:        serverURL,
		WsURL:            r.WsURL,
		AgentID:          r.AgentID,
		PrivateKeyPem:    string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})),
		AllowedRoots:     []string{},
		MaxParallelSteps: 2,
		ServerPublicKey:  r.ServerKey,
		TLSPins:          TrustedPins(),
	}, nil
}

func parsePrivateKey(p string) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode([]byte(p))
	if block == nil {
		return nil, errors.New("invalid private key in the configuration")
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	ek, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("the private key is not Ed25519")
	}
	return ek, nil
}

func parseServerKey(spkiB64 string) (ed25519.PublicKey, error) {
	der, err := unb64(spkiB64)
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	ek, ok := k.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("the server key is not Ed25519")
	}
	return ek, nil
}
