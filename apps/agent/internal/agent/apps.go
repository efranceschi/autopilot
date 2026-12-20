package agent

// The project's own app (a dev server, an API), started and stopped by a person
// from Auto Pilot, like the Run button of an IDE. Unlike a step's background
// commands it does not end with a step: it runs until someone stops it, it
// exits, or the agent stops. The last part of its output stays here, so the
// server can follow it again after a reconnection.

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// appKeep is how much of an app's output stays on the machine (the tail).
const appKeep = 1 << 20

// appStopWait is how long an app has to end after SIGTERM before it is killed.
var appStopWait = 5 * time.Second

type app struct {
	key       string
	command   string
	cmd       *exec.Cmd
	startedAt time.Time

	mu      sync.Mutex
	cond    *sync.Cond
	buf     []byte // the tail of the output
	total   int64  // bytes written since it started
	running bool
	stopped bool // ended by a person, not by itself
	endedAt time.Time
	code    *int
	signal  *string
	done    chan struct{}
}

func (a *app) Write(p []byte) (int, error) {
	a.mu.Lock()
	a.buf = append(a.buf, p...)
	a.total += int64(len(p))
	if len(a.buf) > 2*appKeep {
		a.buf = append([]byte(nil), a.buf[len(a.buf)-appKeep:]...)
	}
	a.mu.Unlock()
	a.cond.Broadcast()
	return len(p), nil
}

// info is how the app is now.
func (a *app) info() AppInfo {
	a.mu.Lock()
	defer a.mu.Unlock()
	i := AppInfo{Key: a.key, Command: a.command, Running: a.running, Stopped: a.stopped, StartedAt: a.startedAt.UnixMilli(), Code: a.code, Signal: a.signal}
	if !a.endedAt.IsZero() {
		e := a.endedAt.UnixMilli()
		i.EndedAt = &e
	}
	return i
}

func (o *Ops) appFor(key string) *app {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.apps[key]
}

func (o *Ops) appStart(a *AppStartArgs) (*AppStartResult, error) {
	cwd, err := o.checkPath(a.Cwd)
	if err != nil {
		return nil, err
	}
	if err := o.checkCommand(a.Command, a.Approved); err != nil {
		return nil, err
	}
	o.mu.Lock()
	if cur := o.apps[a.Key]; cur != nil {
		cur.mu.Lock()
		running := cur.running
		cur.mu.Unlock()
		if running {
			o.mu.Unlock()
			return &AppStartResult{Already: true, App: cur.info()}, nil
		}
	}
	argv := o.sandboxed(o.shellArgv(a.Command), cwd)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = commandEnv(nil)
	setProcessGroup(cmd)
	// A child left holding the output must not keep the app "running" after it exits.
	cmd.WaitDelay = 2 * time.Second
	ap := &app{key: a.Key, command: a.Command, cmd: cmd, startedAt: time.Now(), running: true, done: make(chan struct{})}
	ap.cond = sync.NewCond(&ap.mu)
	cmd.Stdout, cmd.Stderr = ap, ap
	if err := cmd.Start(); err != nil {
		o.mu.Unlock()
		return nil, err
	}
	o.apps[a.Key] = ap
	o.mu.Unlock()
	go func() {
		err := cmd.Wait()
		if runtime.GOOS != "windows" {
			killTree(cmd) // what it left running in its group goes with it
		}
		code, signal := exitCode(err, cmd)
		ap.mu.Lock()
		ap.running, ap.code, ap.signal, ap.endedAt = false, code, signal, time.Now()
		ap.mu.Unlock()
		close(ap.done)
		ap.cond.Broadcast()
	}()
	return &AppStartResult{App: ap.info()}, nil
}

func (o *Ops) appStop(a *AppKeyArgs) *AppStopResult {
	ap := o.appFor(a.Key)
	if ap == nil {
		return &AppStopResult{}
	}
	ap.mu.Lock()
	running := ap.running
	if running {
		ap.stopped = true
	}
	ap.mu.Unlock()
	if !running {
		return &AppStopResult{App: ptr(ap.info())}
	}
	termTree(ap.cmd)
	select {
	case <-ap.done:
	case <-time.After(appStopWait):
		killTree(ap.cmd)
		<-ap.done
	}
	return &AppStopResult{Stopped: true, App: ptr(ap.info())}
}

func ptr[T any](v T) *T { return &v }

func (o *Ops) appStatus() *AppStatusResult {
	o.mu.Lock()
	list := make([]*app, 0, len(o.apps))
	for _, ap := range o.apps {
		list = append(list, ap)
	}
	o.mu.Unlock()
	r := &AppStatusResult{Apps: []AppInfo{}}
	for _, ap := range list {
		r.Apps = append(r.Apps, ap.info())
	}
	return r
}

// appAttach sends the output kept so far and then the output as it comes,
// until the app ends (the result says how) or the call is cancelled.
func (o *Ops) appAttach(ctx context.Context, a *AppKeyArgs, onOutput OutputFunc) (*AppInfo, error) {
	ap := o.appFor(a.Key)
	if ap == nil {
		return nil, errors.New("app not running")
	}
	stop := context.AfterFunc(ctx, func() {
		ap.mu.Lock()
		ap.mu.Unlock()
		ap.cond.Broadcast()
	})
	defer stop()
	send := func(b []byte) {
		if onOutput == nil {
			return
		}
		for len(b) > 0 {
			n := min(len(b), 60_000)
			for n < len(b) && !utf8.RuneStart(b[n]) {
				n--
			}
			onOutput("stdout", strings.ToValidUTF8(string(b[:n]), "\uFFFD"))
			b = b[n:]
		}
	}
	ap.mu.Lock()
	pos := ap.total - int64(len(ap.buf))
	first := pos > 0 // the head was dropped: start at a line
	for {
		for pos == ap.total && ap.running && ctx.Err() == nil {
			ap.cond.Wait()
		}
		if ctx.Err() != nil {
			ap.mu.Unlock()
			return nil, ctx.Err()
		}
		start := ap.total - int64(len(ap.buf))
		if pos < start {
			pos = start
		}
		off := int(pos - start)
		if first {
			first = false
			for i := off; i < len(ap.buf); i++ {
				if ap.buf[i] == '\n' {
					off = i + 1
					break
				}
			}
		}
		chunk := ap.buf[off:]
		// Hold back a character cut in half until the rest of it comes.
		n := len(chunk)
		for n > 0 && n > len(chunk)-utf8.UTFMax && !utf8.Valid(chunk[:n]) {
			n--
		}
		if !utf8.Valid(chunk[:n]) || !ap.running {
			n = len(chunk)
		}
		out := append([]byte(nil), chunk[:n]...)
		pos = start + int64(off+n)
		running := ap.running
		ap.mu.Unlock()
		if len(out) > 0 {
			send(out)
		}
		if !running {
			i := ap.info()
			return &i, nil
		}
		ap.mu.Lock()
	}
}

// killApps ends every app (the agent is stopping).
func (o *Ops) killApps() {
	o.mu.Lock()
	list := make([]*app, 0, len(o.apps))
	for _, ap := range o.apps {
		list = append(list, ap)
	}
	o.mu.Unlock()
	for _, ap := range list {
		ap.mu.Lock()
		running := ap.running
		ap.stopped = ap.stopped || running
		ap.mu.Unlock()
		if running {
			killTree(ap.cmd)
		}
	}
}
