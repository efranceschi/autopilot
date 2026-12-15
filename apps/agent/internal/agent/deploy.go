package agent

// Deploys an approved release with the command the owner of this machine set
// for the project (autopilot-agent deploy). The server only names the version.
// Runs in a clean checkout of the release tag, checks health, and rolls back to
// the previous tag when the deploy or the health check fails.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const deployTail = 8000

func git(ctx context.Context, cwd string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = cwd
	// The project's folder may belong to another user than this agent's: git
	// trusts it on the command line only (the person's git config stays as is).
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0="+cwd)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", args[0], msg[:min(len(msg), 2000)])
	}
	return strings.TrimSpace(out.String()), nil
}

// One git writer per workspace at a time.
var (
	locksMu sync.Mutex
	locks   = map[string]*sync.Mutex{}
)

func lockFor(ws string) *sync.Mutex {
	locksMu.Lock()
	defer locksMu.Unlock()
	if locks[ws] == nil {
		locks[ws] = &sync.Mutex{}
	}
	return locks[ws]
}

func ensureRepo(ctx context.Context, ws string) error {
	if _, err := os.Stat(filepath.Join(ws, ".git")); err != nil {
		if _, err := git(ctx, ws, "init", "-q", "-b", "main"); err != nil {
			return err
		}
	}
	if v, _ := git(ctx, ws, "config", "user.email"); v == "" {
		_, _ = git(ctx, ws, "config", "user.email", "autopilot@localhost")
		_, _ = git(ctx, ws, "config", "user.name", "Auto Pilot")
	}
	ignore := filepath.Join(ws, ".gitignore")
	if _, err := os.Stat(ignore); err != nil {
		_ = os.WriteFile(ignore, []byte(".autopilot/\nnode_modules/\n"), 0o644)
	}
	if _, err := git(ctx, ws, "rev-parse", "--verify", "-q", "HEAD"); err != nil {
		if _, err := git(ctx, ws, "add", "-A"); err != nil {
			return err
		}
		if _, err := git(ctx, ws, "commit", "-q", "--allow-empty", "-m", "Início do projeto (Auto Pilot)"); err != nil {
			return err
		}
	}
	return nil
}

func removeWorktree(ctx context.Context, ws, dir string) {
	if _, err := os.Stat(dir); err == nil {
		_, _ = git(ctx, ws, "worktree", "remove", "--force", dir)
	}
	_, _ = git(ctx, ws, "worktree", "prune")
}

func addWorktree(ctx context.Context, ws, name, from string) (string, error) {
	dir := filepath.Join(ws, ".autopilot", "worktrees", name)
	removeWorktree(ctx, ws, dir)
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return "", err
	}
	_, err := git(ctx, ws, "worktree", "add", "-q", "--detach", dir, from)
	return dir, err
}

func shellRun(ctx context.Context, command, cwd string, env map[string]string) (int, string) {
	shell, flag := "sh", "-c"
	if Platform() == "win32" {
		shell, flag = "cmd", "/c"
	}
	cmd := exec.CommandContext(ctx, shell, flag, command)
	cmd.Dir = cwd
	cmd.Env = os.Environ()
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	s := out.String()
	if len(s) > deployTail {
		s = s[len(s)-deployTail:]
	}
	if cmd.ProcessState == nil {
		return -1, s + "\n" + err.Error()
	}
	return cmd.ProcessState.ExitCode(), s
}

func healthy(ctx context.Context, url string, tries int, delay time.Duration) bool {
	client := &http.Client{Timeout: 10 * time.Second}
	for i := 0; i < tries; i++ {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if res, err := client.Do(req); err == nil {
			res.Body.Close()
			if res.StatusCode >= 200 && res.StatusCode < 300 {
				return true
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(delay):
		}
	}
	return false
}

// Deploy deploys tag from the workspace ws with the command configured on this machine.
func Deploy(ctx context.Context, ws string, t DeployTarget, version, tag, previousTag string) (*DeployResult, error) {
	env := map[string]string{"AUTOPILOT_VERSION": version, "AUTOPILOT_TAG": tag, "AUTOPILOT_PREVIOUS_TAG": previousTag}
	lock := lockFor(ws)
	lock.Lock()
	err := ensureRepo(ctx, ws)
	var dir string
	if err == nil {
		dir, err = addWorktree(ctx, ws, "deploy-"+tag, tag)
	}
	lock.Unlock()
	if err != nil {
		return nil, err
	}
	defer func() {
		lock.Lock()
		removeWorktree(context.WithoutCancel(ctx), ws, dir)
		lock.Unlock()
	}()

	var log strings.Builder
	code, out := shellRun(ctx, t.Command, dir, env)
	fmt.Fprintf(&log, "$ %s (saída %d)\n%s\n", t.Command, code, out)
	ok := code == 0
	var isHealthy *bool
	if ok && t.HealthURL != "" {
		tries, delay := t.HealthTries, t.HealthDelayMs
		if tries <= 0 {
			tries = 10
		}
		if delay <= 0 {
			delay = 3000
		}
		h := healthy(ctx, t.HealthURL, tries, time.Duration(delay)*time.Millisecond)
		isHealthy = &h
		state := "falhou"
		if h {
			state = "ok"
		}
		fmt.Fprintf(&log, "health %s: %s\n", t.HealthURL, state)
		ok = h
	}
	if ok {
		return &DeployResult{Deployed: true, Healthy: isHealthy, Log: log.String()}, nil
	}

	rolledBack := false
	if t.Rollback != "" && previousTag != "" {
		lock.Lock()
		back, err := addWorktree(ctx, ws, "deploy-"+previousTag, previousTag)
		lock.Unlock()
		if err != nil {
			fmt.Fprintf(&log, "rollback: %v\n", err)
		} else {
			env["AUTOPILOT_TAG"] = previousTag
			code, out := shellRun(ctx, t.Rollback, back, env)
			fmt.Fprintf(&log, "$ %s (saída %d)\n%s\n", t.Rollback, code, out)
			rolledBack = code == 0
			lock.Lock()
			removeWorktree(context.WithoutCancel(ctx), ws, back)
			lock.Unlock()
		}
	}
	if ctx.Err() != nil && !rolledBack {
		return nil, errors.New("deploy cancelled")
	}
	return &DeployResult{Healthy: isHealthy, RolledBack: rolledBack, Log: log.String()}, nil
}
