//go:build root

package sockdiag

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"gotest.tools/v3/assert"
)

// A network namespace that only this test's sockets live in, held by a thread
// that stays until the test ends. DestroyEstablished is never called here: it
// would destroy the sockets of the host that runs the test.
type namespace struct {
	path string
	run  func(func())
}

func newNamespace(t *testing.T) *namespace {
	t.Helper()
	jobs := make(chan func())
	ready := make(chan error, 1)
	paths := make(chan string, 1)
	go func() {
		// the thread ends with this goroutine, still locked, so it never
		// goes back to the pool in another namespace
		runtime.LockOSThread()
		if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
			ready <- err
			return
		}
		if err := bringUpLoopback(); err != nil {
			ready <- err
			return
		}
		paths <- fmt.Sprintf("/proc/self/task/%d/ns/net", unix.Gettid())
		ready <- nil
		for job := range jobs {
			job()
		}
	}()
	assert.NilError(t, <-ready)
	t.Cleanup(func() { close(jobs) })

	return &namespace{path: <-paths, run: func(f func()) {
		done := make(chan struct{})
		jobs <- func() { f(); close(done) }
		<-done
	}}
}

func bringUpLoopback() error {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	ifr, err := unix.NewIfreq("lo")
	if err != nil {
		return err
	}
	ifr.SetUint16(unix.IFF_UP)
	return unix.IoctlIfreq(fd, unix.SIOCSIFFLAGS, ifr)
}

type connection struct {
	listener net.Listener
	client   net.Conn
	server   net.Conn
}

func (n *namespace) connect(t *testing.T) *connection {
	t.Helper()
	var c connection
	var err error
	n.run(func() {
		c.listener, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return
		}
		if c.client, err = net.Dial("tcp", c.listener.Addr().String()); err != nil {
			return
		}
		c.server, err = c.listener.Accept()
	})
	assert.NilError(t, err)
	t.Cleanup(func() {
		c.listener.Close()
		c.client.Close()
		c.server.Close()
	})
	return &c
}

func readFails(t *testing.T, c net.Conn) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, err := c.Read(make([]byte, 1))
	var ne net.Error
	assert.Assert(t, err != nil)
	assert.Assert(t, !(errors.As(err, &ne) && ne.Timeout()), "the read timed out: %v", err)
}

func TestDestroyInEndsAnEstablishedConnectionAtOnceOnBothEnds(t *testing.T) {
	ns := newNamespace(t)
	c := ns.connect(t)

	n, err := destroyIn(ns.path)

	assert.NilError(t, err)
	assert.Assert(t, n >= 1, "destroyed %d sockets", n)
	readFails(t, c.client)
	readFails(t, c.server)
}

func TestDestroyInLeavesAListenerAccepting(t *testing.T) {
	ns := newNamespace(t)
	c := ns.connect(t)
	_, err := destroyIn(ns.path)
	assert.NilError(t, err)

	var accepted net.Conn
	ns.run(func() {
		var client net.Conn
		client, err = net.Dial("tcp", c.listener.Addr().String())
		if err != nil {
			return
		}
		t.Cleanup(func() { client.Close() })
		accepted, err = c.listener.Accept()
	})

	assert.NilError(t, err)
	t.Cleanup(func() { accepted.Close() })
}

func TestDestroyInEndsAConnectionOfAnotherNamespaceFoundThroughProc(t *testing.T) {
	ns := newNamespace(t)
	c := ns.connect(t)
	procRoot := t.TempDir()
	assert.NilError(t, os.MkdirAll(filepath.Join(procRoot, "self", "ns"), 0o755))
	assert.NilError(t, os.Symlink("/proc/self/ns/net", filepath.Join(procRoot, "self", "ns", "net")))
	assert.NilError(t, os.MkdirAll(filepath.Join(procRoot, "4242", "ns"), 0o755))
	assert.NilError(t, os.Symlink(ns.path, filepath.Join(procRoot, "4242", "ns", "net")))
	found := findNamespaces(procRoot)
	assert.Equal(t, len(found), 1)

	_, err := destroyIn(found[0])

	assert.NilError(t, err)
	readFails(t, c.client)
	readFails(t, c.server)
}

func TestDestroyInSkipsANamespaceItCannotEnter(t *testing.T) {
	_, err := destroyIn(filepath.Join(t.TempDir(), "gone"))

	var enter *enterError
	assert.Assert(t, errors.As(err, &enter), "error %v", err)
}
