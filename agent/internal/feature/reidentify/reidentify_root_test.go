//go:build root

package reidentify

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
)

// The hostname goes to a UTS namespace of the test's own, and the files to a
// temp root, so the machine that runs the test keeps its name and its
// machine ID. The sockets and the entropy pool are the machine's, so their
// steps are stand-ins here.
func TestHandleSetsTheKernelHostnameAndWritesTheHostnameHostsAndMachineIDFiles(t *testing.T) {
	dir := t.TempDir()
	assert.NilError(t, os.MkdirAll(filepath.Join(dir, "etc"), 0o755))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/hostname"), []byte("web\n"), 0o644))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/hosts"), []byte("127.0.0.1\tlocalhost\n127.0.1.1\tweb\n"), 0o644))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/machine-id"), []byte("0123456789abcdef0123456789abcdef\n"), 0o644))
	root, err := fsroot.Open(dir)
	assert.NilError(t, err)
	t.Cleanup(func() { root.Close() })
	image := imagecfg.NewLive(imagecfg.Config{})
	bootID := identity.NewCurrentBootID("old-boot-id")
	handler := New(Config{
		Root:     root,
		Image:    image,
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return nil },
			AddEntropy:     func([]byte) error { return nil },
		},
	})
	req := validRequest("claim-1")
	req.ResetHostKeys = false

	type result struct {
		kernelName string
		err        error
	}
	done := make(chan result, 1)
	go func() {
		// the thread ends with this goroutine, still locked, in its own UTS
		// namespace
		runtime.LockOSThread()
		if err := unix.Unshare(unix.CLONE_NEWUTS); err != nil {
			done <- result{err: err}
			return
		}
		_, err := handler.Handle(req)
		var uts unix.Utsname
		if uerr := unix.Uname(&uts); err == nil {
			err = uerr
		}
		done <- result{kernelName: unix.ByteSliceToString(uts.Nodename[:]), err: err}
	}()
	got := <-done

	assert.NilError(t, got.err)
	assert.Equal(t, got.kernelName, "web-fork")
	hostname, err := os.ReadFile(filepath.Join(dir, "etc/hostname"))
	assert.NilError(t, err)
	assert.Equal(t, string(hostname), "web-fork\n")
	hosts, err := os.ReadFile(filepath.Join(dir, "etc/hosts"))
	assert.NilError(t, err)
	assert.Equal(t, string(hosts), "127.0.0.1\tlocalhost\n127.0.1.1\tweb-fork\n")
	machineID, err := os.ReadFile(filepath.Join(dir, "etc/machine-id"))
	assert.NilError(t, err)
	assert.Equal(t, string(machineID), "3f1c2a9e7b4d4e589a102c4b8d7e5f31\n")
}

// The sweep runs for real, but in a network namespace of the test's own that
// the test's procRoot names as the agent's: the sockets of the machine that
// runs the test stay.
func TestHandleDestroysTheEstablishedConnectionsOfTheGuestsNetworkNamespaces(t *testing.T) {
	procRoot := t.TempDir()
	type pair struct{ client, server net.Conn }
	ready := make(chan pair, 1)
	failed := make(chan error, 1)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	go func() {
		// the thread ends with this goroutine, still locked, in its own
		// network namespace
		runtime.LockOSThread()
		if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
			failed <- err
			return
		}
		fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
		if err != nil {
			failed <- err
			return
		}
		ifr, err := unix.NewIfreq("lo")
		if err == nil {
			ifr.SetUint16(unix.IFF_UP)
			err = unix.IoctlIfreq(fd, unix.SIOCSIFFLAGS, ifr)
		}
		unix.Close(fd)
		if err != nil {
			failed <- err
			return
		}
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			failed <- err
			return
		}
		defer l.Close()
		client, err := net.Dial("tcp4", l.Addr().String())
		if err != nil {
			failed <- err
			return
		}
		defer client.Close()
		server, err := l.Accept()
		if err != nil {
			failed <- err
			return
		}
		defer server.Close()
		ns := fmt.Sprintf("/proc/self/task/%d/ns/net", unix.Gettid())
		if err := os.MkdirAll(filepath.Join(procRoot, "self", "ns"), 0o755); err != nil {
			failed <- err
			return
		}
		if err := os.Symlink(ns, filepath.Join(procRoot, "self", "ns", "net")); err != nil {
			failed <- err
			return
		}
		ready <- pair{client, server}
		<-release
	}()
	var conns pair
	select {
	case conns = <-ready:
	case err := <-failed:
		t.Fatal(err)
	}
	image := imagecfg.NewLive(imagecfg.Config{})
	bootID := identity.NewCurrentBootID("old-boot-id")
	handler := New(Config{
		Image:    image,
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		BootID:   bootID,
		ProcRoot: procRoot,
		System: &System{
			AddEntropy:     func([]byte) error { return nil },
			SetHostname:    func(string) error { return nil },
			WriteMachineID: func(string) error { return nil },
			Sync:           func() {},
		},
	})
	req := validRequest("claim-1")
	req.ResetHostKeys = false

	_, err := handler.Handle(req)

	assert.NilError(t, err)
	_ = conns.client.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, err = conns.client.Read(make([]byte, 1))
	assert.Assert(t, err != nil)
	assert.Assert(t, !os.IsTimeout(err), "the read timed out: %v", err)
}
