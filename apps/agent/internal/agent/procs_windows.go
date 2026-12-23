//go:build windows

package agent

import "time"

type procInfo struct {
	ppid, pgid  int
	cpu         time.Duration
	start       string
	zombie      bool
	waitingDisk bool
}

func killPid(pid int) {}

// processTable is not read on Windows: a command there is never called idle.
func processTable() (map[int]procInfo, bool) { return nil, false }
