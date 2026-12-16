//go:build windows

package main

import (
	"os"
	"os/exec"
)

// restartInto starts path with the same arguments and ends this process.
func restartInto(path string, args []string) error {
	cmd := exec.Command(path, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	os.Exit(0)
	return nil
}
