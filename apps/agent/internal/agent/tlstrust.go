package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
)

// The server's TLS certificate is accepted when the machine trusts it (system
// store, SSL_CERT_FILE) or when its public key is one pinned for this server:
// at pairing, from the install command, or later from a statement signed by
// the server key pinned at pairing. Verification is never turned off.

// MaxTLSPins is how many server keys an agent remembers (the current one and a few before it).
const MaxTLSPins = 4

var (
	pinsMu sync.RWMutex
	pins   []string
)

// TrustPins adds TLS pins (base64 SHA-256 of the certificate's public key,
// the format of curl's --pinnedpubkey without "sha256//") for this process.
func TrustPins(p ...string) {
	pinsMu.Lock()
	defer pinsMu.Unlock()
	for _, v := range p {
		v = strings.TrimPrefix(strings.TrimSpace(v), "sha256//")
		if v != "" && !slices.Contains(pins, v) {
			pins = append(pins, v)
		}
	}
}

// TrustedPins are the pins this process accepts.
func TrustedPins() []string {
	pinsMu.RLock()
	defer pinsMu.RUnlock()
	return slices.Clone(pins)
}

// SPKIPin is the pin of a certificate: base64 SHA-256 of its SubjectPublicKeyInfo.
func SPKIPin(c *x509.Certificate) string {
	sum := sha256.Sum256(c.RawSubjectPublicKeyInfo)
	return base64.StdEncoding.EncodeToString(sum[:])
}

// UntrustedCertError: the server's certificate is neither trusted by the machine nor pinned.
type UntrustedCertError struct {
	Pin string
	Err error
}

func (e *UntrustedCertError) Error() string {
	return fmt.Sprintf("certificado do servidor não confiável (chave %s): %v", e.Pin, e.Err)
}

// verifyPeer accepts what the machine trusts, or a pinned key.
func verifyPeer(cs tls.ConnectionState) error {
	if len(cs.PeerCertificates) == 0 {
		return errors.New("o servidor não apresentou certificado")
	}
	leaf := cs.PeerCertificates[0]
	inter := x509.NewCertPool()
	for _, c := range cs.PeerCertificates[1:] {
		inter.AddCert(c)
	}
	_, err := leaf.Verify(x509.VerifyOptions{DNSName: cs.ServerName, Intermediates: inter})
	if err == nil {
		return nil
	}
	pin := SPKIPin(leaf)
	if slices.Contains(TrustedPins(), pin) {
		return nil
	}
	return &UntrustedCertError{Pin: pin, Err: err}
}

// TLSConfig is the client configuration for every connection to the server.
func TLSConfig() *tls.Config {
	// Verification happens in VerifyConnection, with the same system checks plus the pins.
	return &tls.Config{InsecureSkipVerify: true, VerifyConnection: verifyPeer, MinVersion: tls.VersionTLS12}
}

// Transport is http.DefaultTransport (proxy from the environment) with TLSConfig.
func Transport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = TLSConfig()
	return t
}

// HTTPClient talks to the server with TLSConfig.
func HTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, Transport: Transport()}
}

// trustStatement is what the server signs about the certificate it serves.
type trustStatement struct {
	Pin      string `json:"pin"`
	IssuedAt int64  `json:"issuedAt"`
}

// RefreshTLSTrust learns the key of a certificate the server changed to. The
// server answers with a statement signed by the key pinned at pairing; it is
// taken only if it names the key of this very connection, so a party in the
// middle cannot get its own certificate accepted. Returns the new pin.
func RefreshTLSTrust(ctx context.Context, cfg *Config) (string, error) {
	if cfg.ServerPublicKey == "" {
		return "", errors.New("sem chave do servidor fixada no pareamento")
	}
	serverKey, err := parseServerKey(cfg.ServerPublicKey)
	if err != nil {
		return "", err
	}
	u, err := url.JoinPath(strings.TrimRight(cfg.ServerURL, "/"), "/api/agents/tls-trust")
	if err != nil {
		return "", err
	}
	var seen string
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12, VerifyConnection: func(cs tls.ConnectionState) error {
		if len(cs.PeerCertificates) == 0 {
			return errors.New("o servidor não apresentou certificado")
		}
		seen = SPKIPin(cs.PeerCertificates[0])
		return nil
	}}
	t.DisableKeepAlives = true
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	res, err := (&http.Client{Timeout: 30 * time.Second, Transport: t}).Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("o servidor respondeu %d", res.StatusCode)
	}
	var body struct {
		Statement string `json:"statement"`
		Signature string `json:"signature"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return "", errors.New("resposta inesperada do servidor")
	}
	sig, err := unb64(body.Signature)
	if err != nil || !ed25519.Verify(serverKey, []byte(body.Statement), sig) {
		return "", errors.New("a declaração do certificado não tem a assinatura do servidor pareado")
	}
	var st trustStatement
	if json.Unmarshal([]byte(body.Statement), &st) != nil || st.Pin == "" {
		return "", errors.New("declaração do certificado inválida")
	}
	if st.Pin != seen {
		return "", errors.New("o certificado desta conexão não é o que o servidor declara")
	}
	AddPin(cfg, st.Pin)
	return st.Pin, nil
}

// AddPin keeps pin in the configuration (newest last, at most MaxTLSPins) and trusts it now.
func AddPin(cfg *Config, pin string) {
	TrustPins(pin)
	if slices.Contains(cfg.TLSPins, pin) {
		return
	}
	cfg.TLSPins = append(cfg.TLSPins, pin)
	if n := len(cfg.TLSPins); n > MaxTLSPins {
		cfg.TLSPins = cfg.TLSPins[n-MaxTLSPins:]
	}
}
