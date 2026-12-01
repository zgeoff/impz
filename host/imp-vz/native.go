//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework Virtualization
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <stdlib.h>
#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>

// Gives the running VM's first NIC a new file-handle attachment, on the VM's
// own queue. Code-Hex/vz has no binding for it. Returns NULL or an error to
// free.
static char *replaceAttachment(void *vmPtr, void *queuePtr, int fd) {
	__block char *err = NULL;
	VZVirtualMachine *vm = (__bridge VZVirtualMachine *)vmPtr;
	dispatch_queue_t queue = (__bridge dispatch_queue_t)queuePtr;
	dispatch_sync(queue, ^{
		if (vm.networkDevices.count == 0) {
			err = strdup("the VM has no network device");
			return;
		}
		NSFileHandle *handle = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
		VZFileHandleNetworkDeviceAttachment *attachment =
			[[VZFileHandleNetworkDeviceAttachment alloc] initWithFileHandle:handle];
		vm.networkDevices[0].attachment = attachment;
		// The framework clears the attachment when it can't use it.
		if (vm.networkDevices[0].attachment != attachment) {
			err = strdup("the VM refused the new attachment");
		}
	});
	return err;
}

static mach_timebase_info_data_t timebase;

// Called once before any reading, so readUsage never writes timebase.
static void initTimebase(void) { mach_timebase_info(&timebase); }

static uint64_t ticksToNanos(uint64_t t) { return t * timebase.numer / timebase.denom; }

// footprint and CPU time of one process; returns -1 when it can't be read
static int readUsage(int pid, uint64_t *footprint, uint64_t *cpuNanos, uint64_t *resident) {
	struct rusage_info_v4 ri;
	if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&ri) != 0) return -1;
	*footprint = ri.ri_phys_footprint;
	*resident = ri.ri_resident_size;
	*cpuNanos = ticksToNanos(ri.ri_user_time + ri.ri_system_time);
	return 0;
}
*/
import "C"

import (
	"errors"
	"os"
	"reflect"
	"strings"
	"unsafe"

	"github.com/Code-Hex/vz/v3"
	"golang.org/x/sys/unix"
)

// vmPointers reads the VZVirtualMachine and its dispatch queue out of
// Code-Hex/vz's unexported fields. The spike needs them for the one call the
// binding lacks; the helper proper should carry a patch upstream instead.
func vmPointers(vm *vz.VirtualMachine) (obj unsafe.Pointer, queue unsafe.Pointer) {
	v := reflect.ValueOf(vm).Elem()
	p := v.FieldByName("pointer")
	ptr := *(**struct{ p unsafe.Pointer })(unsafe.Pointer(p.UnsafeAddr()))
	q := v.FieldByName("dispatchQueue")
	queue = *(*unsafe.Pointer)(unsafe.Pointer(q.UnsafeAddr()))
	return ptr.p, queue
}

func replaceNetworkAttachment(vm *vz.VirtualMachine, f *os.File) error {
	obj, queue := vmPointers(vm)
	fd, err := unix.Dup(int(f.Fd()))
	if err != nil {
		return err
	}
	f.Close()
	if msg := C.replaceAttachment(obj, queue, C.int(fd)); msg != nil {
		defer C.free(unsafe.Pointer(msg))
		return errors.New(C.GoString(msg))
	}
	return nil
}

func init() { C.initTimebase() }

type processStats struct {
	Pid          int     `json:"pid"`
	FootprintMib float64 `json:"footprintMib"`
	ResidentMib  float64 `json:"residentMib"`
	CpuTicks     uint64  `json:"cpuTicks"` // 100 per second
}

func readProcessStats(pid int) *processStats {
	if pid <= 0 {
		return nil
	}
	var fp, cpu, rss C.uint64_t
	if C.readUsage(C.int(pid), &fp, &cpu, &rss) != 0 {
		return nil
	}
	return &processStats{
		Pid:          pid,
		FootprintMib: float64(fp) / (1 << 20),
		ResidentMib:  float64(rss) / (1 << 20),
		CpuTicks:     uint64(cpu) / 10_000_000,
	}
}

const vmProcessName = "com.apple.Virtualization.VirtualMachine"

// listVirtualMachinePids lists every process that runs a
// Virtualization.framework guest.
func listVirtualMachinePids() map[int]bool {
	n := C.proc_listallpids(nil, 0)
	if n <= 0 {
		return nil
	}
	pids := make([]C.int, n*2)
	n = C.proc_listallpids(unsafe.Pointer(&pids[0]), C.int(len(pids))*C.int(unsafe.Sizeof(pids[0])))
	out := map[int]bool{}
	buf := make([]byte, 4096)
	for _, pid := range pids[:n] {
		if pid <= 0 {
			continue
		}
		l := C.proc_pidpath(pid, unsafe.Pointer(&buf[0]), C.uint32_t(len(buf)))
		if l > 0 && strings.Contains(string(buf[:l]), vmProcessName) {
			out[int(pid)] = true
		}
	}
	return out
}

// findNewPid returns the guest process that appeared since before was read,
// or 0 when there is none or more than one.
func findNewPid(before map[int]bool) int {
	found := 0
	for pid := range listVirtualMachinePids() {
		if !before[pid] {
			if found != 0 {
				return 0
			}
			found = pid
		}
	}
	return found
}

func sysctlString(name string) string {
	s, err := unix.Sysctl(name)
	if err != nil {
		return ""
	}
	return s
}
