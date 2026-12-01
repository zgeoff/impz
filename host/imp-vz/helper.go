//go:build darwin

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Code-Hex/vz/v3"
	"golang.org/x/sys/unix"
)

const helperVersion = "0.1.0-spike"

type helper struct {
	dir     string
	console *os.File

	// op serializes every call that changes the VM: start, pause, resume,
	// stop, save, restore and the NIC swap. mu guards the fields below.
	op       sync.Mutex
	mu       sync.Mutex
	spec     *machineSpec
	vm       *vz.VirtualMachine
	phase    string // launched, loaded, running, paused, gone
	gateway  *gatewayStub
	vmPid    int          // the com.apple.Virtualization.VirtualMachine process that runs the guest
	vmBefore map[int]bool // the guest processes that ran before this VM was made
	stopping bool
}

func newHelper(dir string) (*helper, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	console, err := os.OpenFile(filepath.Join(dir, "console.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	return &helper{dir: dir, console: console, phase: "launched"}, nil
}

// newNic makes the socketpair that carries the guest's frames, one datagram
// per frame. The VM gets one end, and the gateway stub, imp-net's stand-in in
// the spike, gets the other.
func newNic() (vmEnd *os.File, peerEnd *os.File, err error) {
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_DGRAM, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("socketpair: %w", err)
	}
	for _, fd := range fds {
		// The sizes vfkit uses: the send buffer holds a frame, the receive
		// buffer a burst.
		_ = unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUF, 1<<20)
		_ = unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 4<<20)
	}
	// The peer end is non-blocking, so Go's poller runs its reads and a Close
	// wakes a read that waits. A blocking socket's read would outlive a Close.
	if err := unix.SetNonblock(fds[1], true); err != nil {
		unix.Close(fds[0])
		unix.Close(fds[1])
		return nil, nil, err
	}
	return os.NewFile(uintptr(fds[0]), "nic-vm"), os.NewFile(uintptr(fds[1]), "nic-peer"), nil
}

func (h *helper) configure(spec *machineSpec) error {
	h.op.Lock()
	defer h.op.Unlock()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.vm != nil {
		// impd replays this call after a restart, so the same machine again
		// succeeds.
		if sameMachine(h.spec, spec) {
			return nil
		}
		return errors.New("the machine is already configured with another spec")
	}
	vmEnd, peerEnd, err := newNic()
	if err != nil {
		return err
	}
	config, err := buildConfig(spec, h.console, vmEnd)
	if err != nil {
		vmEnd.Close()
		peerEnd.Close()
		return err
	}
	before := listVirtualMachinePids()
	vm, err := vz.NewVirtualMachine(config)
	if err != nil {
		vmEnd.Close()
		peerEnd.Close()
		return fmt.Errorf("new VM: %w", err)
	}
	h.spec, h.vm = spec, vm
	h.gateway = startGatewayStub(peerEnd, spec.Mac)
	h.vmBefore = before
	h.vmPid = findNewPid(before)
	go h.watch()
	return nil
}

// watch ends the helper once the VM stops: a VM dies with its process, and the
// process has nothing else to do.
func (h *helper) watch() {
	for s := range h.vm.StateChangedNotify() {
		log.Printf("state: %s", s)
		if s == vz.VirtualMachineStateStopped || s == vz.VirtualMachineStateError {
			h.mu.Lock()
			h.phase = "gone"
			h.mu.Unlock()
			log.Printf("the VM stopped; exiting")
			// a moment for the stop call's answer to go out
			time.AfterFunc(100*time.Millisecond, func() { os.Exit(0) })
			return
		}
	}
}

// sameMachine reports whether a repeated PUT /machine asks for the machine
// the helper already has. An empty machine identifier in the repeat matches
// the one the helper generated.
func sameMachine(have, want *machineSpec) bool {
	w := *want
	if len(w.MachineIdentifier) == 0 {
		w.MachineIdentifier = have.MachineIdentifier
	}
	a, _ := json.Marshal(have)
	b, _ := json.Marshal(&w)
	return bytes.Equal(a, b)
}

func (h *helper) act(action string) error {
	h.op.Lock()
	defer h.op.Unlock()
	h.mu.Lock()
	vm := h.vm
	h.mu.Unlock()
	if vm == nil {
		return errors.New("no machine")
	}
	switch action {
	case "start":
		if err := vm.Start(); err != nil {
			return err
		}
		if err := waitForState(vm, 30*time.Second, vz.VirtualMachineStateRunning); err != nil {
			return err
		}
		h.setPhase("running")
		h.mu.Lock()
		if h.vmPid == 0 {
			h.vmPid = findNewPid(h.vmBefore)
		}
		h.mu.Unlock()
	case "pause":
		if vm.State() == vz.VirtualMachineStatePaused {
			// a restored VM stays loaded until its first resume
			return nil
		}
		if err := vm.Pause(); err != nil {
			return err
		}
		if err := waitForState(vm, 30*time.Second, vz.VirtualMachineStatePaused); err != nil {
			return err
		}
		h.setPhase("paused")
	case "resume":
		if vm.State() == vz.VirtualMachineStateRunning {
			h.setPhase("running")
			return nil
		}
		if err := vm.Resume(); err != nil {
			return err
		}
		if err := waitForState(vm, 30*time.Second, vz.VirtualMachineStateRunning); err != nil {
			return err
		}
		h.setPhase("running")
	case "stop":
		// The VM stops before the call answers. A VM that never started, or
		// already stopped, needs no Stop, and the helper still exits.
		if vm.CanStop() {
			if err := vm.Stop(); err != nil {
				return fmt.Errorf("stop: %w", err)
			}
		}
		if err := waitForState(vm, 30*time.Second, vz.VirtualMachineStateStopped); err != nil {
			return err
		}
		// waitForState took the stopped notification from watch, so the
		// process ends here, after the answer goes out.
		h.setPhase("gone")
		time.AfterFunc(100*time.Millisecond, func() { os.Exit(0) })
	default:
		return fmt.Errorf("unknown action %q", action)
	}
	return nil
}

func (h *helper) setPhase(p string) {
	h.mu.Lock()
	h.phase = p
	h.mu.Unlock()
}

// save writes the save file and, beside it, the config part: the spec with
// the machine identifier that a restore must reuse.
func (h *helper) save(path string) error {
	h.op.Lock()
	defer h.op.Unlock()
	h.mu.Lock()
	vm, spec := h.vm, h.spec
	h.mu.Unlock()
	if vm == nil {
		return errors.New("no machine")
	}
	if vm.State() != vz.VirtualMachineStatePaused {
		return errors.New("a save needs a paused VM")
	}
	if err := vm.SaveMachineStateToPath(path); err != nil {
		return fmt.Errorf("save: %w", err)
	}
	b, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(filepath.Dir(path), "config"), b, 0o600)
}

func (h *helper) restore(path string) error {
	h.op.Lock()
	defer h.op.Unlock()
	h.mu.Lock()
	vm := h.vm
	h.mu.Unlock()
	if vm == nil {
		return errors.New("no machine: PUT /machine with the config part first")
	}
	if err := vm.RestoreMachineStateFromURL(path); err != nil {
		return fmt.Errorf("restore: %w", err)
	}
	if err := waitForState(vm, 30*time.Second, vz.VirtualMachineStatePaused); err != nil {
		return err
	}
	h.setPhase("loaded")
	return nil
}

// swapNic gives the running VM's NIC a new socketpair, as an imp-net restart
// needs.
func (h *helper) swapNic() error {
	h.op.Lock()
	defer h.op.Unlock()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.vm == nil {
		return errors.New("no machine")
	}
	vmEnd, peerEnd, err := newNic()
	if err != nil {
		return err
	}
	if err := replaceNetworkAttachment(h.vm, vmEnd); err != nil {
		peerEnd.Close()
		return err
	}
	h.gateway.stop()
	h.gateway = startGatewayStub(peerEnd, h.spec.Mac)
	return nil
}

func (h *helper) setBalloon(targetMib uint64) error {
	h.mu.Lock()
	vm := h.vm
	h.mu.Unlock()
	if vm == nil {
		return errors.New("no machine")
	}
	devs := vm.MemoryBalloonDevices()
	if len(devs) == 0 {
		return errors.New("no balloon")
	}
	b := vz.AsVirtioTraditionalMemoryBalloonDevice(devs[0])
	b.SetTargetVirtualMachineMemorySize(targetMib << 20)
	return nil
}

func (h *helper) serveControl(path string) error {
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /machine", func(w http.ResponseWriter, r *http.Request) {
		var spec machineSpec
		if !decode(w, r, &spec) {
			return
		}
		reply(w, h.configure(&spec))
	})
	mux.HandleFunc("PUT /actions", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Action string }
		if !decode(w, r, &body) {
			return
		}
		reply(w, h.act(body.Action))
	})
	mux.HandleFunc("PUT /save", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Path string }
		if !decode(w, r, &body) {
			return
		}
		reply(w, h.save(body.Path))
	})
	mux.HandleFunc("PUT /restore", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Path string }
		if !decode(w, r, &body) {
			return
		}
		reply(w, h.restore(body.Path))
	})
	mux.HandleFunc("PUT /network", func(w http.ResponseWriter, r *http.Request) {
		reply(w, h.swapNic())
	})
	mux.HandleFunc("PUT /balloon", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ TargetMib uint64 }
		if !decode(w, r, &body) {
			return
		}
		reply(w, h.setBalloon(body.TargetMib))
	})
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		phase := h.phase
		h.mu.Unlock()
		writeJSON(w, map[string]string{"phase": phase})
	})
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		// The guest process can appear after configure and before start, so
		// a restore that never calls start finds it here.
		if h.vmPid == 0 && h.vm != nil {
			h.vmPid = findNewPid(h.vmBefore)
		}
		vmPid := h.vmPid
		var frames gatewayCounts
		if h.gateway != nil {
			frames = h.gateway.counts()
		}
		h.mu.Unlock()
		// The contract's fields are the guest process's figures; helper and
		// gateway are the spike's extras.
		body := map[string]any{
			"guestPid": vmPid,
			"helper":   readProcessStats(os.Getpid()),
			"gateway":  frames,
		}
		if g := readProcessStats(vmPid); g != nil {
			body["footprintMib"] = g.FootprintMib
			body["residentMib"] = g.ResidentMib
			body["cpuTicks"] = g.CpuTicks
		}
		writeJSON(w, body)
	})
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]string{
			"helper": helperVersion,
			"macos":  fmt.Sprintf("%s (%s)", sysctlString("kern.osproductversion"), sysctlString("kern.osversion")),
		})
	})
	log.Printf("control on %s", path)
	return http.Serve(l, mux)
}

// serveVsock takes Firecracker's handshake on a unix socket: the client
// writes "CONNECT <port>\n", and the helper answers "OK <port>\n" and joins
// the connection to the guest's vsock port.
func (h *helper) serveVsock(path string) error {
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				log.Printf("vsock accept: %v", err)
				return
			}
			go h.joinVsock(c)
		}
	}()
	return nil
}

func (h *helper) joinVsock(c net.Conn) {
	defer c.Close()
	// The handshake is one short line, so a client that sends more, or
	// nothing, loses its connection after a few seconds.
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	br := bufio.NewReaderSize(c, 64)
	line, err := br.ReadSlice('\n')
	if err != nil {
		return
	}
	req, ok := strings.CutPrefix(strings.TrimSpace(string(line)), "CONNECT ")
	if !ok {
		fmt.Fprintf(c, "ERR bad request\n")
		return
	}
	port, err := strconv.ParseUint(req, 10, 32)
	if err != nil {
		fmt.Fprintf(c, "ERR bad request\n")
		return
	}
	_ = c.SetDeadline(time.Time{})
	h.mu.Lock()
	vm := h.vm
	h.mu.Unlock()
	if vm == nil || len(vm.SocketDevices()) == 0 {
		fmt.Fprintf(c, "ERR no machine\n")
		return
	}
	g, err := vm.SocketDevices()[0].Connect(uint32(port))
	if err != nil {
		fmt.Fprintf(c, "ERR %v\n", err)
		return
	}
	defer g.Close()
	fmt.Fprintf(c, "OK %d\n", g.SourcePort())
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(g, br); done <- struct{}{} }()
	go func() { _, _ = io.Copy(c, g); done <- struct{}{} }()
	<-done
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusBadRequest)
		return false
	}
	return true
}

func reply(w http.ResponseWriter, err error) {
	if err != nil {
		log.Printf("error: %v", err)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
