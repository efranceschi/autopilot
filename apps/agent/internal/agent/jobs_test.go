//go:build !windows

package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func execOf(t *testing.T, o *Ops, args map[string]any) *ExecResult {
	t.Helper()
	r, err := run(t, o, "exec", args)
	if err != nil {
		t.Fatal(err)
	}
	return r.(*ExecResult)
}

func waitOf(t *testing.T, o *Ops, id string, idleMs, remindMs int) *JobOutputResult {
	t.Helper()
	r, err := run(t, o, "job_wait", map[string]any{"jobId": id, "idleMs": idleMs, "remindMs": remindMs})
	if err != nil {
		t.Fatal(err)
	}
	return r.(*JobOutputResult)
}

func newTestOps(t *testing.T) (*Ops, string) {
	root := tempRoot(t)
	o := NewOps(&Config{AllowedRoots: []string{root}}, "")
	t.Cleanup(o.KillJobs)
	return o, root
}

// A child that keeps the shell's descriptors open used to hold the answer until it ended.
func TestCommandEndsWithItsProcess(t *testing.T) {
	o, root := newTestOps(t)
	for name, cmd := range map[string]string{
		"holds the output":      "echo ok; sleep 20 &",
		"holds only the folder": "sleep 20 >/dev/null 2>&1 </dev/null & echo ok",
		"in its own session":    "setsid sleep 20 & echo ok",
	} {
		if strings.Contains(cmd, "setsid") && !has("setsid") {
			continue
		}
		at := time.Now()
		r := execOf(t, o, map[string]any{"command": cmd, "cwd": root, "trackCwd": true, "timeoutMs": 15000})
		if took := time.Since(at); took > 6*time.Second {
			t.Errorf("%s: took %v", name, took)
		}
		if r.Code == nil || *r.Code != 0 || !strings.Contains(r.Stdout, "ok") || r.TimedOut || r.Cwd != root {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

func TestTimeoutDoesNotWaitForChildren(t *testing.T) {
	o, root := newTestOps(t)
	at := time.Now()
	r := execOf(t, o, map[string]any{"command": "(setsid sleep 20 || sleep 20) & sleep 20", "cwd": root, "timeoutMs": 500})
	if !r.TimedOut || time.Since(at) > 6*time.Second {
		t.Fatalf("%v %+v", time.Since(at), r)
	}
}

func TestLeftoverIsFollowedAndStopped(t *testing.T) {
	o, root := newTestOps(t)
	r := execOf(t, o, map[string]any{"command": "(sleep 30; touch late) >/dev/null 2>&1 & echo started", "cwd": root, "follow": true, "trackLeft": true})
	if !r.Left || r.JobID == "" || r.Code == nil {
		t.Fatalf("%+v", r)
	}
	if jobs := o.RunningJobs(); len(jobs) != 1 {
		t.Fatalf("running: %v", jobs)
	}
	o.jobKill(&JobArgs{JobID: r.JobID})
	if jobs := o.RunningJobs(); len(jobs) != 0 {
		t.Fatalf("after the kill: %v", jobs)
	}
	// Nothing left behind: no job.
	if r := execOf(t, o, map[string]any{"command": "echo a | cat", "cwd": root, "follow": true, "trackLeft": true}); r.Left || r.JobID != "" {
		t.Fatalf("%+v", r)
	}
}

func TestFollowIdleThenEnds(t *testing.T) {
	o, root := newTestOps(t)
	r := execOf(t, o, map[string]any{"command": "echo before; while [ ! -e go ]; do sleep 1; done; echo after", "cwd": root, "follow": true, "idleMs": 100, "remindMs": 1500})
	if r.State == StateDone || r.JobID == "" || r.Code != nil || !strings.Contains(r.Stdout, "before") {
		t.Fatalf("%+v", r)
	}
	os.WriteFile(filepath.Join(root, "go"), nil, 0o644)
	var out string
	for range 20 {
		w := waitOf(t, o, r.JobID, 5000, 5000)
		out += w.Stdout
		if w.State == StateDone {
			if w.Code == nil || *w.Code != 0 || strings.Contains(out, "before") || !strings.Contains(out, "after") {
				t.Fatalf("%+v %q", w, out)
			}
			return
		}
	}
	t.Fatal("never ended")
}

func TestIdleAndWorkingAreToldApart(t *testing.T) {
	o, root := newTestOps(t)
	idle := execOf(t, o, map[string]any{"command": "sleep 30", "cwd": root, "follow": true, "idleMs": 1500, "remindMs": 20000})
	if idle.State != StateIdle {
		t.Fatalf("sleep: %+v", idle)
	}
	busy := execOf(t, o, map[string]any{"command": "while :; do :; done", "cwd": root, "follow": true, "idleMs": 1500, "remindMs": 4000})
	if busy.State != StateWorking {
		t.Fatalf("a loop that uses the processor: %+v", busy)
	}
	l, err := run(t, o, "job_list", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if jobs := l.(*JobListResult).Jobs; len(jobs) != 2 || jobs[0].Command != "sleep 30" || jobs[1].State != StateWorking {
		t.Fatalf("%+v", jobs)
	}
}

func TestUnknownJobNamesTheOthers(t *testing.T) {
	o, root := newTestOps(t)
	if _, err := run(t, o, "job_wait", map[string]any{"jobId": "job_x"}); err == nil || !strings.Contains(err.Error(), "nothing runs") {
		t.Fatal(err)
	}
	b := execOf(t, o, map[string]any{"command": "sleep 30", "cwd": root, "background": true})
	if _, err := run(t, o, "job_output", map[string]any{"jobId": "job_x"}); err == nil || !strings.Contains(err.Error(), b.JobID) || !strings.Contains(err.Error(), "sleep 30") {
		t.Fatal(err)
	}
}

func TestProcessTables(t *testing.T) {
	ps := parsePs("  501     1   501 Ss     0:12.34 Tue Dec 23 09:00:00 2026\n  777   501   501 Z      1-02:03:04 Tue Dec 23 09:00:01 2026\nbad line\n")
	if len(ps) != 2 || ps[501].cpu != 12340*time.Millisecond || ps[501].zombie || !ps[777].zombie || ps[777].cpu != 26*time.Hour+3*time.Minute+4*time.Second || ps[777].ppid != 501 {
		t.Fatalf("%+v", ps)
	}
	p, ok := parseStat("42 (a ) b) S 7 42 42 0 -1 4194560 1 2 3 4 150 50 0 0 20 0 1 0 98765 1 1")
	if !ok || p.ppid != 7 || p.pgid != 42 || p.cpu != 2*time.Second || p.start != "98765" || p.zombie {
		t.Fatalf("%+v %v", p, ok)
	}
}
