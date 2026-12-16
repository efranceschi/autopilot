//go:build !windows

package main

import (
	"os"
	"syscall"
)

// restartInto replaces this process with path, same arguments: the service
// manager keeps watching the same process.
func restartInto(path string, args []string) error {
	return syscall.Exec(path, append([]string{path}, args...), os.Environ())
}
