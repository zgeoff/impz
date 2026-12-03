package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"

	"golang.org/x/sys/unix"
)

const usage = "usage: ksm-exec [--netns PATH] PROGRAM [ARG...]"

func main() {
	netns, program, err := parseArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}

	err = runMerged(netns, program)
	fmt.Fprintf(os.Stderr, "ksm-exec: %v\n", err)
	os.Exit(1)
}

// parseArgs splits the optional network namespace, a path such as /var/run/netns/NAME, from the
// program that follows it.
func parseArgs(args []string) (netns string, program []string, err error) {
	if len(args) > 0 && args[0] == "--netns" {
		if len(args) < 2 || args[1] == "" {
			return "", nil, errors.New(usage)
		}
		netns, args = args[1], args[2:]
	}
	if len(args) == 0 {
		return "", nil, errors.New(usage)
	}

	return netns, args, nil
}

// Firecracker's seccomp filter traps prctl, so the flag is set here. Linux
// 6.10 or later keeps it across each exec, the jailer's into Firecracker too.
// A network namespace is joined last, so the program starts in it.
func runMerged(netns string, argv []string) error {
	if err := unix.Prctl(unix.PR_SET_MEMORY_MERGE, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("prctl PR_SET_MEMORY_MERGE (needs CONFIG_KSM): %w", err)
	}

	path, err := exec.LookPath(argv[0])
	if err != nil {
		return err
	}

	if netns != "" {
		// setns changes the calling thread alone, and the exec runs on it
		runtime.LockOSThread()

		if err := joinNetns(netns); err != nil {
			return err
		}
	}

	return unix.Exec(path, argv, os.Environ())
}

func joinNetns(path string) error {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open network namespace %s: %w", path, err)
	}
	defer unix.Close(fd)

	if err := unix.Setns(fd, unix.CLONE_NEWNET); err != nil {
		return fmt.Errorf("join network namespace %s: %w", path, err)
	}

	return nil
}
