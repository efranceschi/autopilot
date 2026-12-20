//go:build windows

package agent

import (
	"os"
	"os/exec"
	"strconv"
)

func setProcessGroup(cmd *exec.Cmd) {}

// killTree ends the command and its children (taskkill /T).
func killTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	if err := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid)).Run(); err != nil {
		_ = cmd.Process.Kill()
	}
}

// termTree has no gentle form on Windows: it ends the tree.
func termTree(cmd *exec.Cmd) { killTree(cmd) }

func signalName(ps *os.ProcessState) string { return "" }
