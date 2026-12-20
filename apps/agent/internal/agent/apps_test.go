package agent

import (
	"context"
	"encoding/json"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAppStartAttachStop(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell commands")
	}
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	key := "0b6b9c3e-8f7a-4c47-9d0e-111111111111"

	if _, err := run(t, o, "app_start", map[string]any{"key": key, "cwd": "/etc", "command": "true"}); !IsDenied(err) {
		t.Fatalf("outside root: %v", err)
	}
	if _, err := run(t, o, "app_start", map[string]any{"key": key, "cwd": root, "command": "sudo true"}); !IsDenied(err) {
		t.Fatalf("risky: %v", err)
	}

	r, err := run(t, o, "app_start", map[string]any{"key": key, "cwd": root, "command": "echo pronto; pwd; trap 'echo saindo; exit 0' TERM; while true; do sleep 0.1; done"})
	if err != nil || !r.(*AppStartResult).App.Running {
		t.Fatalf("start: %v %+v", err, r)
	}
	again, _ := run(t, o, "app_start", map[string]any{"key": key, "cwd": root, "command": "true"})
	if !again.(*AppStartResult).Already {
		t.Fatal("a second start must say it already runs")
	}

	// Follow the output: what was printed before attaching comes first.
	var mu sync.Mutex
	var got strings.Builder
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	attached := make(chan *AppInfo, 1)
	go func() {
		b, _ := json.Marshal(map[string]any{"key": key})
		res, _ := o.Run(ctx, "app_attach", b, nil, func(_, c string) { mu.Lock(); got.WriteString(c); mu.Unlock() })
		info, _ := res.(*AppInfo)
		attached <- info
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		s := got.String()
		mu.Unlock()
		if strings.Contains(s, "pronto") && strings.Contains(s, root) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no output: %q", s)
		}
		time.Sleep(20 * time.Millisecond)
	}

	st, _ := run(t, o, "app_status", map[string]any{})
	if apps := st.(*AppStatusResult).Apps; len(apps) != 1 || !apps[0].Running {
		t.Fatalf("status: %+v", apps)
	}

	stop, _ := run(t, o, "app_stop", map[string]any{"key": key})
	if s := stop.(*AppStopResult); !s.Stopped || s.App.Running || !s.App.Stopped {
		t.Fatalf("stop: %+v", s.App)
	}
	select {
	case info := <-attached:
		if info == nil || info.Running {
			t.Fatalf("attach must end with the app: %+v", info)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("attach did not end")
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(got.String(), "saindo") {
		t.Fatalf("SIGTERM first: %q", got.String())
	}
}

func TestAppExitsByItself(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell commands")
	}
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	key := "app1"
	if _, err := run(t, o, "app_start", map[string]any{"key": key, "cwd": root, "command": "echo falhou; exit 3"}); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	b, _ := json.Marshal(map[string]any{"key": key})
	res, err := o.Run(context.Background(), "app_attach", b, nil, func(_, c string) { out.WriteString(c) })
	if err != nil {
		t.Fatal(err)
	}
	info := res.(*AppInfo)
	if info.Running || info.Stopped || info.Code == nil || *info.Code != 3 || !strings.Contains(out.String(), "falhou") {
		t.Fatalf("exit: %+v %q", info, out.String())
	}
	// Attaching again replays the kept output and returns at once.
	out.Reset()
	if _, err := o.Run(context.Background(), "app_attach", b, nil, func(_, c string) { out.WriteString(c) }); err != nil || !strings.Contains(out.String(), "falhou") {
		t.Fatalf("replay: %v %q", err, out.String())
	}
}

func TestAppStopTimesOut(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell commands")
	}
	old := appStopWait
	appStopWait = 200 * time.Millisecond
	defer func() { appStopWait = old }()
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	if _, err := run(t, o, "app_start", map[string]any{"key": "k", "cwd": root, "command": "trap '' TERM; while true; do sleep 0.05; done"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	r, _ := run(t, o, "app_stop", map[string]any{"key": "k"})
	if s := r.(*AppStopResult); !s.Stopped || s.App.Running {
		t.Fatalf("kill after the wait: %+v", s.App)
	}
}
