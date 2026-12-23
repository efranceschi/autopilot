//go:build !windows

package agent

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// procInfo is one process of this machine, as much as it takes to follow a command.
type procInfo struct {
	ppid, pgid int
	cpu        time.Duration
	// When it started, as the system writes it: tells a reused pid apart.
	start  string
	zombie bool
	// Stopped in the kernel waiting for a disk: that is work.
	waitingDisk bool
}

func killPid(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) }

// processTable reads the processes of this machine; false when it cannot.
func processTable() (map[int]procInfo, bool) {
	if runtime.GOOS == "linux" {
		return linuxProcesses()
	}
	out, err := exec.Command("ps", "-axo", "pid=,ppid=,pgid=,stat=,time=,lstart=").Output()
	if err != nil {
		return nil, false
	}
	return parsePs(string(out)), true
}

func parsePs(text string) map[int]procInfo {
	t := map[int]procInfo{}
	for _, l := range strings.Split(text, "\n") {
		f := strings.Fields(l)
		if len(f) < 6 {
			continue
		}
		pid, err1 := strconv.Atoi(f[0])
		ppid, err2 := strconv.Atoi(f[1])
		pgid, err3 := strconv.Atoi(f[2])
		if err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		t[pid] = procInfo{ppid: ppid, pgid: pgid, cpu: psTime(f[4]), start: strings.Join(f[5:], " "), zombie: strings.HasPrefix(f[3], "Z"), waitingDisk: strings.HasPrefix(f[3], "U") || strings.HasPrefix(f[3], "D")}
	}
	return t
}

// psTime reads the CPU time of ps: [[dd-]hh:]mm:ss[.cc].
func psTime(s string) time.Duration {
	var days int
	if d, rest, ok := strings.Cut(s, "-"); ok {
		days, _ = strconv.Atoi(d)
		s = rest
	}
	total := 0.0
	for _, part := range strings.Split(s, ":") {
		n, _ := strconv.ParseFloat(strings.ReplaceAll(part, ",", "."), 64)
		total = total*60 + n
	}
	return time.Duration((total + float64(days)*86400) * float64(time.Second))
}

func linuxProcesses() (map[int]procInfo, bool) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, false
	}
	t := map[int]procInfo{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		if p, ok := parseStat(string(b)); ok {
			t[pid] = p
		}
	}
	return t, len(t) > 0
}

// parseStat reads /proc/<pid>/stat; the name in parentheses may hold anything.
func parseStat(s string) (procInfo, bool) {
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return procInfo{}, false
	}
	f := strings.Fields(s[i+1:])
	if len(f) < 20 {
		return procInfo{}, false
	}
	n := func(i int) int { v, _ := strconv.Atoi(f[i]); return v }
	// Clock ticks: 100 a second on every Linux Go runs on.
	return procInfo{ppid: n(1), pgid: n(2), cpu: time.Duration(n(11)+n(12)) * 10 * time.Millisecond, start: f[19], zombie: f[0] == "Z" || f[0] == "X", waitingDisk: f[0] == "D"}, true
}
