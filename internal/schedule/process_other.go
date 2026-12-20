//go:build !windows

package schedule

import "syscall"

// ProcessAlive treats inaccessible processes conservatively as running.
func ProcessAlive(pid int) bool {
	return syscall.Kill(pid, 0) != syscall.ESRCH
}
