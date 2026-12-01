package poweroff

import (
	"log"
	"os"
	"runtime"
	"strconv"
	"time"

	"golang.org/x/sys/unix"

	"github.com/zgeoff/impz/agent/internal/feature/inner"
	"github.com/zgeoff/impz/agent/internal/feature/services"
)

const killGrace = 3 * time.Second

func Run(sup *services.Supervisor, mgr *inner.Manager, thaw func() error) {
	// On a frozen disk a service's SIGTERM handler, sync and the read-only
	// remount all block until the freeze's auto-thaw.
	if err := thaw(); err != nil {
		log.Printf("poweroff: thaw: %v", err)
	}
	sup.StopAll()

	// the inner init ignores SIGTERM; the processes under it get it
	_ = unix.Kill(-1, unix.SIGTERM)
	deadline := time.Now().Add(killGrace)
	for userProcesses(mgr.InitPid()) > 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	mgr.Stop()
	_ = unix.Kill(-1, unix.SIGKILL)

	unix.Sync()
	if err := unix.Mount("", inner.UserRoot, "", unix.MS_REMOUNT|unix.MS_RDONLY, ""); err != nil {
		log.Printf("remount %s ro: %v", inner.UserRoot, err)
	}
	log.Printf("powering off")
	Reboot()
}

// rebootCommands holds the reboot call that ends the guest on each GOARCH.
// Neither Firecracker nor QEMU has a power-off device for the guest to use, so
// both read a reboot as the end of the VM: on x86_64, with reboot=k on the
// kernel cmdline, the kernel resets through the i8042 controller; on arm64 it
// calls PSCI SYSTEM_RESET, which Firecracker, vz and QEMU (with -no-reboot)
// turn into a VM exit.
var rebootCommands = map[string]int{
	"amd64": unix.LINUX_REBOOT_CMD_RESTART,
	"arm64": unix.LINUX_REBOOT_CMD_RESTART,
}

func rebootCommand(goarch string) (int, bool) {
	command, ok := rebootCommands[goarch]
	return command, ok
}

// rebootSyscall is the call that Restart makes, which a test replaces.
var rebootSyscall = unix.Reboot

// Restart makes the reboot call that ends the guest, on the architecture the
// agent was built for. Every path that ends the guest makes it, the fatal one
// in main included.
func Restart() error {
	return restart(runtime.GOARCH, rebootSyscall)
}

// Reboot ends the guest, and parks the agent if the call fails.
func Reboot() {
	if err := Restart(); err != nil {
		log.Printf("reboot: %v", err)
	}
	select {}
}

// restart passes the call the reboot command for goarch.
func restart(goarch string, call func(command int) error) error {
	command, ok := rebootCommand(goarch)
	if !ok {
		log.Printf("reboot: no command for %s", goarch)
		command = unix.LINUX_REBOOT_CMD_RESTART
	}
	return call(command)
}

// Kernel threads and zombies have an empty cmdline.
func userProcesses(skip int) int {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == 1 || pid == skip {
			continue
		}
		if b, err := os.ReadFile("/proc/" + e.Name() + "/cmdline"); err == nil && len(b) > 0 {
			n++
		}
	}
	return n
}
