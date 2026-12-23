package agent

// Commands as processes: a command ends when its process ends. Nothing here
// kills one for taking long. The machine looks at what the command and its
// children do, and tells the caller when they finished, stopped doing anything
// (idle) or are still working after a while.

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	StateDone    = "done"
	StateIdle    = "idle"
	StateWorking = "working"
)

// drainWait is how long an ended command may still hold its output open: a
// child it left behind (a server started with &) keeps it, maybe for hours.
const drainWait = 2 * time.Second

type job struct {
	stepID   *string
	command  string
	cmd      *exec.Cmd
	stdout   *capture
	stderr   *capture
	full     *fullLog
	fullPath string
	started  time.Time
	// Closed when the command itself ended (and its output came, or drainWait passed).
	done   chan struct{}
	code   *int
	signal *string

	mu sync.Mutex
	// The last time the command did something, and what was seen then.
	active  time.Time
	seenOut int64
	seen    map[int]procInfo
	looked  time.Time
	cwd     strings.Builder
}

// start runs the command. With track, its shell writes its last folder on descriptor 3.
func (j *job) start(track bool) error {
	outR, outW, err := os.Pipe()
	if err != nil {
		return err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		outR.Close()
		outW.Close()
		return err
	}
	open := []*os.File{outW, errW}
	reads := []*os.File{outR, errR}
	// The files go to the command as they are: waiting for it does not wait for
	// the children that keep them open.
	j.cmd.Stdout, j.cmd.Stderr = outW, errW
	j.cmd.WaitDelay = drainWait
	var cwdR *os.File
	if track {
		r, w, err := os.Pipe()
		if err != nil {
			for _, f := range append(open, reads...) {
				f.Close()
			}
			return err
		}
		cwdR = r
		j.cmd.ExtraFiles = []*os.File{w}
		open, reads = append(open, w), append(reads, r)
	}
	j.started = time.Now()
	err = j.cmd.Start()
	for _, f := range open {
		f.Close()
	}
	if err != nil {
		for _, f := range reads {
			f.Close()
		}
		return err
	}
	j.active, j.done = j.started, make(chan struct{})

	drained := make(chan struct{})
	var wg sync.WaitGroup
	follow := func(w io.Writer, r *os.File) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(w, r)
			r.Close()
		}()
	}
	follow(j.stdout, outR)
	follow(j.stderr, errR)
	cwdDone := make(chan struct{})
	if track {
		go func() {
			_, _ = io.Copy(cwdWriter{j}, io.LimitReader(cwdR, maxPath))
			cwdR.Close()
			close(cwdDone)
		}()
	} else {
		close(cwdDone)
	}
	go func() {
		wg.Wait()
		if j.full != nil {
			j.full.close()
		}
		close(drained)
	}()
	go func() {
		err := j.cmd.Wait()
		late := time.NewTimer(drainWait)
		defer late.Stop()
		select {
		case <-drained:
		case <-late.C:
		}
		// The folder was written before the shell ended; only a child holding the
		// descriptor keeps it from closing.
		select {
		case <-cwdDone:
		case <-time.After(100 * time.Millisecond):
		}
		j.code, j.signal = exitCode(err, j.cmd)
		close(j.done)
	}()
	return nil
}

type cwdWriter struct{ j *job }

func (w cwdWriter) Write(p []byte) (int, error) {
	w.j.mu.Lock()
	defer w.j.mu.Unlock()
	return w.j.cwd.Write(p)
}

func (j *job) finalCwd() string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.cwd.String()
}

func (j *job) finished() bool {
	select {
	case <-j.done:
		return true
	default:
		return false
	}
}

// look updates what the command and its children did since the last look.
func (j *job) look() {
	table, ok := processTable()
	j.mu.Lock()
	defer j.mu.Unlock()
	now := time.Now()
	out := j.stdout.size() + j.stderr.size()
	if !ok {
		j.active = now // this machine does not tell: never call it idle
		return
	}
	mine := j.membersLocked(table)
	busy := out != j.seenOut || len(mine) != len(j.seen)
	var spent time.Duration
	for pid, p := range mine {
		was, known := j.seen[pid]
		if !known || p.waitingDisk {
			busy = true
		}
		if known && p.cpu > was.cpu {
			spent += p.cpu - was.cpu
		}
	}
	// Timers of an idle server use a little: less than 1% of one core is nothing.
	if spent > max(20*time.Millisecond, now.Sub(j.lastLook())/100) {
		busy = true
	}
	j.seenOut, j.seen = out, mine
	j.looked = now
	if busy {
		j.active = now
	}
}

// membersLocked are the live processes of the command: its group, their
// children, and the ones seen before that moved to a session of their own.
func (j *job) membersLocked(table map[int]procInfo) map[int]procInfo {
	mine := map[int]procInfo{}
	if j.cmd.Process == nil {
		return mine
	}
	root := j.cmd.Process.Pid
	for pid, p := range table {
		if p.zombie || pid == os.Getpid() {
			continue
		}
		was, known := j.seen[pid]
		if p.pgid == root || pid == root || (known && was.start == p.start) {
			mine[pid] = p
		}
	}
	for grew := true; grew; {
		grew = false
		for pid, p := range table {
			if _, in := mine[pid]; in || p.zombie {
				continue
			}
			if _, child := mine[p.ppid]; child {
				mine[pid] = p
				grew = true
			}
		}
	}
	return mine
}

// leftBehind is left, giving what was about to end a moment to do so.
func (j *job) leftBehind() bool {
	for range 5 {
		if !j.left() {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
	return true
}

// left says whether something of the command still runs after it ended.
func (j *job) left() bool {
	table, ok := processTable()
	if !ok {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.membersLocked(table)) > 0
}

// state is done, idle or working; idle after `idle` with nothing done since `from`.
func (j *job) state(idle time.Duration, from time.Time) string {
	if j.finished() {
		return StateDone
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	last := j.active
	if from.After(last) {
		last = from
	}
	if time.Since(last) >= idle {
		return StateIdle
	}
	return StateWorking
}

// wait returns when the command ends (done), did nothing for `idle` (idle) or
// still works after `remind` (working). A cancelled call stops the command.
func (j *job) wait(ctx context.Context, idle, remind time.Duration) string {
	from := time.Now()
	reminder := time.NewTimer(remind)
	defer reminder.Stop()
	every := min(5*time.Second, max(50*time.Millisecond, idle/4))
	tick := time.NewTimer(min(every, 500*time.Millisecond))
	defer tick.Stop()
	for {
		select {
		case <-j.done:
			return StateDone
		case <-ctx.Done():
			j.stop()
			return StateDone
		case <-reminder.C:
			return StateWorking
		case <-tick.C:
			j.look()
			if j.state(idle, from) == StateIdle {
				return StateIdle
			}
			tick.Reset(every)
		}
	}
}

// stop ends the command and everything it started, and waits for it to be over.
func (j *job) stop() {
	table, ok := processTable()
	killTree(j.cmd)
	if ok {
		j.mu.Lock()
		mine := j.membersLocked(table)
		j.mu.Unlock()
		for pid := range mine {
			killPid(pid)
		}
	}
	select {
	case <-j.done:
	case <-time.After(2 * drainWait):
	}
}

// ---- the jobs of a machine ----

func (o *Ops) keepJob(j *job) string {
	id := newID("job_")
	o.mu.Lock()
	o.jobs[id] = j
	o.mu.Unlock()
	return id
}

func sameStep(a, b *string) bool {
	return a == nil || b == nil || *a == *b
}

// job finds a background command; an unknown id names the ones that exist.
func (o *Ops) job(id string, stepID *string) (*job, error) {
	o.mu.Lock()
	j, ok := o.jobs[id]
	o.mu.Unlock()
	if ok {
		return j, nil
	}
	var known []string
	for _, s := range o.jobList(stepID).Jobs {
		known = append(known, fmt.Sprintf("%s (%s, %s)", s.JobID, s.State, firstLine(s.Command, 60)))
	}
	if len(known) == 0 {
		return nil, fmt.Errorf("unknown job %s: nothing runs in the background of this step", id)
	}
	return nil, fmt.Errorf("unknown job %s; the ones of this step: %s", id, strings.Join(known, "; "))
}

func firstLine(s string, n int) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// jobAnswer is what the job printed since the last answer, and its state.
// One that ended and left nothing running is forgotten.
func (o *Ops) jobAnswer(id string, j *job, state string) *JobOutputResult {
	r := &JobOutputResult{Running: state != StateDone, State: state}
	if state == StateDone {
		r.Code = j.code
	}
	var cut1, cut2 bool
	r.Stdout, cut1 = clip(j.stdout.take(), 30_000)
	r.Stderr, cut2 = clip(j.stderr.take(), 30_000)
	if cut1 || cut2 {
		r.FullOutput = j.fullPath
	}
	if state == StateDone && !j.left() {
		o.mu.Lock()
		delete(o.jobs, id)
		o.mu.Unlock()
	}
	return r
}

func (o *Ops) jobOutput(a *JobArgs, stepID *string) (*JobOutputResult, error) {
	j, err := o.job(a.JobID, stepID)
	if err != nil {
		return nil, err
	}
	j.look()
	return o.jobAnswer(a.JobID, j, j.state(DefaultIdleMs*time.Millisecond, j.started)), nil
}

func (o *Ops) jobWait(ctx context.Context, a *JobWaitArgs, stepID *string) (*JobOutputResult, error) {
	j, err := o.job(a.JobID, stepID)
	if err != nil {
		return nil, err
	}
	state := j.wait(ctx, time.Duration(a.IdleMs)*time.Millisecond, time.Duration(a.RemindMs)*time.Millisecond)
	return o.jobAnswer(a.JobID, j, state), nil
}

// jobList is what the step has in the background, oldest first.
func (o *Ops) jobList(stepID *string) *JobListResult {
	o.mu.Lock()
	jobs := map[string]*job{}
	for id, j := range o.jobs {
		if sameStep(j.stepID, stepID) {
			jobs[id] = j
		}
	}
	o.mu.Unlock()
	out := &JobListResult{Jobs: []JobStatus{}}
	for id, j := range jobs {
		j.look()
		s := JobStatus{JobID: id, Command: j.command, State: j.state(DefaultIdleMs*time.Millisecond, j.started), AgeMs: time.Since(j.started).Milliseconds()}
		if s.State == StateDone {
			s.Code = j.code
		}
		j.mu.Lock()
		s.IdleMs = time.Since(j.active).Milliseconds()
		j.mu.Unlock()
		out.Jobs = append(out.Jobs, s)
	}
	sort.Slice(out.Jobs, func(a, b int) bool { return out.Jobs[a].AgeMs > out.Jobs[b].AgeMs })
	return out
}

func (o *Ops) jobKill(a *JobArgs) map[string]bool {
	o.mu.Lock()
	j, ok := o.jobs[a.JobID]
	delete(o.jobs, a.JobID)
	o.mu.Unlock()
	if !ok {
		return map[string]bool{"killed": false}
	}
	j.stop()
	return map[string]bool{"killed": true}
}

// RunningJobs lists the background commands still running, with the step that started each.
func (o *Ops) RunningJobs() []jobInfo {
	o.mu.Lock()
	jobs := make(map[string]*job, len(o.jobs))
	for id, j := range o.jobs {
		jobs[id] = j
	}
	o.mu.Unlock()
	out := []jobInfo{}
	for id, j := range jobs {
		if !j.finished() || j.left() {
			out = append(out, jobInfo{JobID: id, StepID: j.stepID})
		}
	}
	return out
}

// KillJobs stops every background command and app (the agent is stopping).
func (o *Ops) KillJobs() {
	o.killApps()
	o.mu.Lock()
	jobs := o.jobs
	o.jobs = map[string]*job{}
	o.mu.Unlock()
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			j.stop()
		}()
	}
	wg.Wait()
}

func (j *job) lastLook() time.Time {
	if j.looked.IsZero() {
		return j.started
	}
	return j.looked
}
