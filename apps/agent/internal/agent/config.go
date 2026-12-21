// Package agent is the Auto Pilot agent: a thin executor that keeps an
// outbound WebSocket to the server and runs the operations the server signs,
// each one checked against the policy set on this machine.
package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Version is set at build time (-ldflags "-X .../agent.Version=...").
var Version = "0.3.0"

// Config is ~/.autopilot-agent/config.json. Only this machine changes it.
type Config struct {
	ServerURL string `json:"serverUrl"`
	WsURL     string `json:"wsUrl"`
	AgentID   string `json:"agentId"`
	// PKCS#8 PEM of the Ed25519 private key. Never leaves this machine.
	PrivateKeyPem string `json:"privateKeyPem"`
	// Folders the owner of this machine allowed workspaces in. The server cannot change this list.
	AllowedRoots     []string `json:"allowedRoots"`
	MaxParallelSteps int      `json:"maxParallelSteps"`
	// base64 SPKI of the server's signing key, pinned at pairing.
	ServerPublicKey string `json:"serverPublicKey,omitempty"`
	// Keys of the server's TLS certificate accepted when the machine does not
	// trust it (self-signed, internal CA): base64 SHA-256 of the SPKI.
	TLSPins []string `json:"tlsPins,omitempty"`
	// File name patterns that are never read or searched. Default: DefaultDenyRead.
	DenyRead []string `json:"denyRead,omitempty"`
	// "ask": risky commands run only when a person approved them; "deny": never.
	RiskyCommands string `json:"riskyCommands,omitempty"`
	// "bwrap": commands run in bubblewrap, writing only inside the allowed folders and /tmp.
	Sandbox string `json:"sandbox,omitempty"`
	// "manual": the server cannot update this agent; "" or "server": it can
	// (the agent downloads the binary from the paired server, checks the hash
	// in the signed call and restarts itself).
	Updates string `json:"updates,omitempty"`
	// The PATH of the person's terminal the last time they ran the agent there.
	// Commands get it, so a service sees the same tools as the terminal.
	TerminalPath string `json:"terminalPath,omitempty"`
	// Deploys per project key, set only on this machine.
	Deploy map[string]DeployTarget `json:"deploy,omitempty"`
}

// DeployTarget is how this machine deploys a project.
type DeployTarget struct {
	// Shell command run in a checkout of the release tag. Gets AUTOPILOT_VERSION, AUTOPILOT_TAG, AUTOPILOT_PREVIOUS_TAG.
	Command string `json:"command"`
	// URL that must answer 2xx after the deploy.
	HealthURL string `json:"healthUrl,omitempty"`
	// Command that puts the previous version back (run in a checkout of the previous tag).
	Rollback      string `json:"rollback,omitempty"`
	HealthTries   int    `json:"healthTries,omitempty"`
	HealthDelayMs int    `json:"healthDelayMs,omitempty"`
}

// DefaultDenyRead are secrets that must not reach the server (and through it, the model).
var DefaultDenyRead = []string{".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*", "id_ecdsa*", ".npmrc", ".pypirc", ".netrc", "credentials.json", "*.keystore"}

// Home is where the agent keeps its configuration and audit log.
func Home() string {
	if h := os.Getenv("AUTOPILOT_AGENT_HOME"); h != "" {
		return h
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".autopilot-agent")
}

func configPath() string { return filepath.Join(Home(), "config.json") }

// LoadConfig returns nil when this machine is not paired.
func LoadConfig() (*Config, error) {
	b, err := os.ReadFile(configPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("%s: %w", configPath(), err)
	}
	if c.MaxParallelSteps < 1 {
		c.MaxParallelSteps = 2
	}
	TrustPins(c.TLSPins...)
	return &c, nil
}

// SaveConfig writes the configuration readable only by its owner.
func SaveConfig(c *Config) error {
	if err := os.MkdirAll(Home(), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	tmp := configPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	return os.Rename(tmp, configPath())
}

// AllowRoot adds a folder to the allowlist. It must exist; it is stored resolved, without symlinks.
func (c *Config) AllowRoot(dir string) error {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return err
	}
	for _, r := range c.AllowedRoots {
		if r == real {
			return nil
		}
	}
	c.AllowedRoots = append(c.AllowedRoots, real)
	return nil
}

// isInside reports whether path is root or inside it. Both must be resolved.
func isInside(root, path string) bool {
	if runtime.GOOS == "windows" {
		root, path = strings.ToLower(root), strings.ToLower(path)
	}
	if path == root {
		return true
	}
	r := root
	if !strings.HasSuffix(r, string(filepath.Separator)) {
		r += string(filepath.Separator)
	}
	return strings.HasPrefix(path, r)
}

// Platform is the name the server knows (Node's names: linux, darwin, win32).
func Platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}
