package agent

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

func b64(b []byte) string               { return base64.StdEncoding.EncodeToString(b) }
func unb64(s string) ([]byte, error)    { return base64.StdEncoding.DecodeString(s) }
func (a *ExecArgs) commandText() string { return a.commandOrArgv() }
func (a *ExecArgs) commandOrArgv() string {
	if a.Command != nil && *a.Command != "" {
		return *a.Command
	}
	return strings.Join(a.Argv, " ")
}

// risk reads a shell command as the shell would. An argv runs without a
// shell, so its words are taken as they are: text inside an argument (a tag
// message with `sudo` in backticks, a PR title) is never read as a command.
func (a *ExecArgs) risk() *CommandRisk {
	if a.Command != nil && *a.Command != "" {
		return RiskOf(*a.Command)
	}
	return RiskOfArgv(a.Argv)
}

// clip keeps the head and the tail of a long text.
func clip(text string, max int) (string, bool) {
	if len(text) <= max {
		return text, false
	}
	half := max / 2
	head := strings.ToValidUTF8(text[:half], "")
	tail := strings.ToValidUTF8(text[len(text)-half:], "")
	return fmt.Sprintf("%s\n\n[... %d caracteres omitidos ...]\n\n%s", head, len(text)-max, tail), true
}

// capture keeps at most keep bytes (head and tail) of a stream and forwards it.
type capture struct {
	mu     sync.Mutex
	buf    []byte
	keep   int
	stream string
	out    OutputFunc
	carry  []byte // an incomplete UTF-8 sequence from the last write
	full   *fullLog
}

// fullLog keeps the whole output of a command in a file on the machine, so
// what the result leaves out can still be read there in parts.
type fullLog struct {
	mu   sync.Mutex
	f    *os.File
	size int64
}

// maxFullLog is the most kept of one command's output in its file.
const maxFullLog = 50 << 20

func (l *fullLog) write(p []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.size >= maxFullLog {
		return
	}
	if n := int64(len(p)); l.size+n > maxFullLog {
		p = p[:maxFullLog-l.size]
	}
	n, _ := l.f.Write(p)
	l.size += int64(n)
}

func (c *capture) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.full != nil {
		c.full.write(p)
	}
	c.buf = append(c.buf, p...)
	if len(c.buf) > c.keep {
		h := c.keep / 2
		c.buf = append(c.buf[:h:h], c.buf[len(c.buf)-h:]...)
	}
	if c.out != nil {
		data := append(c.carry, p...)
		cut := len(data)
		for cut > 0 && cut > len(data)-utf8.UTFMax && !utf8.Valid(data[:cut]) {
			cut--
		}
		if !utf8.Valid(data[:cut]) {
			cut = len(data)
		}
		c.carry = append([]byte(nil), data[cut:]...)
		s := strings.ToValidUTF8(string(data[:cut]), "�")
		for len(s) > 0 {
			n := min(len(s), 60_000)
			for n < len(s) && !utf8.RuneStart(s[n]) {
				n--
			}
			c.out(c.stream, s[:n])
			s = s[n:]
		}
	}
	return len(p), nil
}

func (c *capture) take() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := strings.ToValidUTF8(string(c.buf), "�")
	c.buf = nil
	return s
}

type job struct {
	stepID  *string
	cmd     *exec.Cmd
	stdout  *capture
	stderr  *capture
	done    chan struct{}
	code    *int
	running bool
}

func newID(prefix string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func exitCode(err error, cmd *exec.Cmd) (*int, *string) {
	if cmd.ProcessState == nil {
		c := -1
		return &c, nil
	}
	if sig := signalName(cmd.ProcessState); sig != "" {
		return nil, &sig
	}
	c := cmd.ProcessState.ExitCode()
	return &c, nil
}

func (o *Ops) exec(ctx context.Context, a *ExecArgs, stepID *string, onOutput OutputFunc) (*ExecResult, error) {
	cwd, err := o.checkPath(a.Cwd)
	if err != nil {
		return nil, err
	}
	if err := o.checkRisk(a.risk(), a.Approved); err != nil {
		return nil, err
	}
	if a.Terminal && o.sandboxMode() != "bwrap" {
		return nil, deny("the terminal needs the folder sandbox (bwrap) on this agent")
	}
	command := a.Command != nil && *a.Command != ""
	track := command && a.TrackCwd && o.shell != "cmd"
	argv := a.Argv
	if command {
		script := *a.Command
		if track {
			script += "\n__ap_rc=$?\nprintf '%s' \"$(pwd)\" >&3 2>/dev/null\nexit $__ap_rc"
		}
		argv = o.shellArgv(script)
	}
	if a.Terminal {
		argv = o.terminalSandboxed(argv, cwd)
	} else {
		argv = o.sandboxed(argv, cwd)
	}

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = withCommandDir(commandEnv(a.Env), o.commandDir)
	setProcessGroup(cmd)
	keep := a.MaxOutput * 4
	liveCut := false
	if onOutput != nil {
		var omu sync.Mutex
		inner := onOutput
		sent := 0
		onOutput = func(stream, chunk string) {
			omu.Lock()
			defer omu.Unlock()
			if liveCut {
				return
			}
			if sent+len(chunk) > a.MaxStream {
				// The live view stops here; the result still has the head and the tail.
				n := max(0, a.MaxStream-sent)
				for n > 0 && n < len(chunk) && !utf8.RuneStart(chunk[n]) {
					n--
				}
				liveCut = true
				inner(stream, chunk[:n]+fmt.Sprintf("\n[saída ao vivo cortada: mais de %d KB neste comando; o resultado traz o começo e o fim]\n", a.MaxStream/1024))
				return
			}
			sent += len(chunk)
			inner(stream, chunk)
		}
	}
	stdout := &capture{keep: keep, stream: "stdout", out: onOutput}
	stderr := &capture{keep: keep, stream: "stderr", out: onOutput}
	var full *fullLog
	var fullPath string
	if a.SaveFullTo != "" && !a.Background {
		// Inside the allowed folders, like any file this machine writes.
		if real, err := o.checkPath(a.SaveFullTo); err == nil && os.MkdirAll(filepath.Dir(real), 0o755) == nil {
			pruneOld(filepath.Dir(real), 24*time.Hour)
			if f, err := os.OpenFile(real, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600); err == nil {
				full, fullPath = &fullLog{f: f}, real
				stdout.full, stderr.full = full, full
				defer f.Close()
			}
		}
	}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if a.Stdin != nil {
		cmd.Stdin = strings.NewReader(*a.Stdin)
	}
	var cwdR, cwdW *os.File
	if track {
		if cwdR, cwdW, err = os.Pipe(); err != nil {
			return nil, err
		}
		cmd.ExtraFiles = []*os.File{cwdW}
	}
	started := time.Now()
	if err := cmd.Start(); err != nil {
		if cwdW != nil {
			cwdW.Close()
			cwdR.Close()
		}
		c := -1
		return &ExecResult{Code: &c, Stderr: err.Error(), DurationMs: time.Since(started).Milliseconds()}, nil
	}
	var finalCwd bytes.Buffer
	cwdDone := make(chan struct{})
	if track {
		cwdW.Close()
		go func() {
			_, _ = io.Copy(&finalCwd, io.LimitReader(cwdR, maxPath))
			cwdR.Close()
			close(cwdDone)
		}()
	} else {
		close(cwdDone)
	}

	if a.Background {
		j := &job{stepID: stepID, cmd: cmd, stdout: stdout, stderr: stderr, done: make(chan struct{}), running: true}
		stdout.out, stderr.out = nil, nil
		go func() {
			err := cmd.Wait()
			code, _ := exitCode(err, cmd)
			o.mu.Lock()
			j.running, j.code = false, code
			o.mu.Unlock()
			close(j.done)
		}()
		id := newID("job_")
		o.mu.Lock()
		o.jobs[id] = j
		o.mu.Unlock()
		return &ExecResult{JobID: id}, nil
	}

	waitErr := make(chan error, 1)
	go func() { waitErr <- cmd.Wait() }()
	timedOut := false
	timer := time.NewTimer(time.Duration(a.TimeoutMs) * time.Millisecond)
	defer timer.Stop()
	var werr error
	select {
	case werr = <-waitErr:
	case <-timer.C:
		timedOut = true
		killTree(cmd)
		werr = <-waitErr
	case <-ctx.Done():
		killTree(cmd)
		werr = <-waitErr
	}
	<-cwdDone
	code, signal := exitCode(werr, cmd)
	so, cut1 := clip(stdout.take(), a.MaxOutput)
	se, cut2 := clip(stderr.take(), a.MaxOutput)
	if full != nil {
		full.f.Close()
		if !cut1 && !cut2 {
			os.Remove(fullPath) // nothing was left out: no file to keep
			fullPath = ""
		}
	}
	r := &ExecResult{FullOutput: fullPath, Code: code, Signal: signal, Stdout: so, Stderr: se, Truncated: cut1 || cut2, DurationMs: time.Since(started).Milliseconds(), TimedOut: timedOut, liveCut: liveCut || onOutput == nil}
	if finalCwd.Len() > 0 {
		if real, err := o.checkPath(finalCwd.String()); err == nil {
			r.Cwd = real // outside the allowed folders: the next command starts where it was
		}
	}
	return r, nil
}

func (o *Ops) jobOutput(a *JobArgs) (*JobOutputResult, error) {
	o.mu.Lock()
	j, ok := o.jobs[a.JobID]
	o.mu.Unlock()
	if !ok {
		return nil, errors.New("unknown job")
	}
	o.mu.Lock()
	running, code := j.running, j.code
	o.mu.Unlock()
	if !running {
		<-j.done
	}
	so, _ := clip(j.stdout.take(), 30_000)
	se, _ := clip(j.stderr.take(), 30_000)
	if !running {
		o.mu.Lock()
		delete(o.jobs, a.JobID)
		o.mu.Unlock()
	}
	return &JobOutputResult{Running: running, Code: code, Stdout: so, Stderr: se}, nil
}

func (o *Ops) jobKill(a *JobArgs) map[string]bool {
	o.mu.Lock()
	j, ok := o.jobs[a.JobID]
	delete(o.jobs, a.JobID)
	o.mu.Unlock()
	if !ok {
		return map[string]bool{"killed": false}
	}
	killTree(j.cmd)
	return map[string]bool{"killed": true}
}

// RunningJobs lists the background commands still running, with the step that started each.
func (o *Ops) RunningJobs() []jobInfo {
	o.mu.Lock()
	defer o.mu.Unlock()
	out := []jobInfo{}
	for id, j := range o.jobs {
		if j.running {
			out = append(out, jobInfo{JobID: id, StepID: j.stepID})
		}
	}
	return out
}

// KillJobs stops every background command and app (the agent is stopping).
func (o *Ops) KillJobs() {
	o.killApps()
	o.mu.Lock()
	defer o.mu.Unlock()
	for id, j := range o.jobs {
		killTree(j.cmd)
		delete(o.jobs, id)
	}
}

// shellArgv runs a command line with this machine's shell.
func (o *Ops) shellArgv(script string) []string {
	if o.shell == "cmd" {
		return []string{"cmd", "/d", "/s", "/c", script}
	}
	return []string{o.shell, "-c", script}
}

// sandboxed wraps a command in the sandbox set on this machine, if any.
func (o *Ops) sandboxed(argv []string, cwd string) []string {
	if o.sandboxMode() != "bwrap" {
		return argv
	}
	w := []string{"bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"}
	for _, r := range o.roots() {
		w = append(w, "--bind", r, r)
	}
	// The ssh-agent's socket often lives under /tmp, which the sandbox replaces: bring it back.
	if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" && filepath.IsAbs(sock) {
		if _, err := os.Stat(sock); err == nil {
			w = append(w, "--bind", sock, sock)
		}
	}
	w = append(w, "--die-with-parent", "--chdir", cwd, "--")
	return append(w, argv...)
}

// pruneOld removes the files of a folder of saved outputs older than age.
func pruneOld(dir string, age time.Duration) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if info, err := e.Info(); err == nil && info.Mode().IsRegular() && time.Since(info.ModTime()) > age {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
