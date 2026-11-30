package poweroff

import (
	"runtime"
	"testing"

	"golang.org/x/sys/unix"
	"gotest.tools/v3/assert"
)

func TestRebootCommandRestartsTheGuestOnEachArchitecture(t *testing.T) {
	for _, goarch := range []string{"amd64", "arm64"} {
		command, ok := rebootCommand(goarch)

		assert.Check(t, ok, goarch)
		assert.Check(t, command == unix.LINUX_REBOOT_CMD_RESTART, "%s: command %#x", goarch, command)
	}
}

func TestRebootCommandKnowsTheArchitectureTheAgentIsBuiltFor(t *testing.T) {
	_, ok := rebootCommand(runtime.GOARCH)

	assert.Check(t, ok, "no reboot command for %s", runtime.GOARCH)
}

func TestRebootCommandRefusesAnArchitectureNoGuestRunsOn(t *testing.T) {
	_, ok := rebootCommand("riscv64")

	assert.Check(t, !ok)
}
