package agent

import (
	"strings"
	"testing"
)

func TestCommandEnvKeepsSSHAgentSocketOnly(t *testing.T) {
	t.Setenv("SSH_AUTH_SOCK", "/tmp/ssh-x/agent.1")
	t.Setenv("GITHUB_TOKEN", "secret")
	t.Setenv("MY_AUTH_HEADER", "secret")
	env := strings.Join(commandEnv(nil), "\n")
	if !strings.Contains(env, "SSH_AUTH_SOCK=/tmp/ssh-x/agent.1") {
		t.Fatal("SSH_AUTH_SOCK should reach commands")
	}
	if strings.Contains(env, "GITHUB_TOKEN") || strings.Contains(env, "MY_AUTH_HEADER") {
		t.Fatal("credential-looking variables must not reach commands")
	}
	if !strings.Contains(env, "GIT_TERMINAL_PROMPT=0") {
		t.Fatal("git must never prompt")
	}
}
