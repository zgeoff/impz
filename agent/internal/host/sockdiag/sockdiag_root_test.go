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
// that stays until the test ends. DestroyEstablished is called only on a
// procRoot whose self is such a namespace, never on /proc: that would destroy
// the sockets of the host that runs the test.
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
	return n.connectOn(t, "tcp4", "127.0.0.1:0")
}

func (n *namespace) connectOn(t *testing.T, network, address string) *connection {
	t.Helper()
	var c connection
	var err error
	n.run(func() {
		c.listener, err = net.Listen(network, address)
		if err != nil {
			return
		}
		if c.client, err = net.Dial(network, c.listener.Addr().String()); err != nil {
			return
		}
		c.server, err = c.listener.Accept()
	})
	if network == "tcp6" && err != nil {
		t.Skipf("no IPv6 loopback here: %v", err)
	}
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

	n, err := destroyIn(ns.path, idOfPath(t, ns.path))

	assert.NilError(t, err)
	assert.Assert(t, n >= 1, "destroyed %d sockets", n)
	readFails(t, c.client)
	readFails(t, c.server)
}

func TestDestroyInLeavesAListenerAccepting(t *testing.T) {
	ns := newNamespace(t)
	c := ns.connect(t)
	_, err := destroyIn(ns.path, idOfPath(t, ns.path))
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

// a procRoot with the agent's own namespace as self and one process in each
// of the others
func procRootOf(t *testing.T, own *namespace, others ...*namespace) string {
	t.Helper()
	root := t.TempDir()
	link := func(pid string, ns *namespace) {
		assert.NilError(t, os.MkdirAll(filepath.Join(root, pid, "ns"), 0o755))
		assert.NilError(t, os.Symlink(ns.path, filepath.Join(root, pid, "ns", "net")))
	}
	link("self", own)
	for i, ns := range others {
		link(fmt.Sprint(4242+i), ns)
	}
	return root
}

func TestDestroyEstablishedEndsAConnectionOfTheAgentsNamespaceAndOfAnotherFoundThroughProc(t *testing.T) {
	agents := newNamespace(t)
	other := newNamespace(t)
	inAgents := agents.connect(t)
	inOther := other.connect(t)

	got, err := DestroyEstablished(procRootOf(t, agents, other))

	assert.NilError(t, err)
	assert.Equal(t, got.Namespaces, 2)
	readFails(t, inAgents.client)
	readFails(t, inAgents.server)
	readFails(t, inOther.client)
	readFails(t, inOther.server)
}

func TestDestroyEstablishedEndsAnIPv6Connection(t *testing.T) {
	agents := newNamespace(t)
	c := agents.connectOn(t, "tcp6", "[::1]:0")

	_, err := DestroyEstablished(procRootOf(t, agents))

	assert.NilError(t, err)
	readFails(t, c.client)
	readFails(t, c.server)
}

func TestDestroyInAnyEntersTheNextProcessOfTheNamespaceWhenTheFirstIsGone(t *testing.T) {
	ns := newNamespace(t)
	c := ns.connect(t)

	_, err := destroyInAny(foundNamespace{id: idOfPath(t, ns.path), paths: []string{filepath.Join(t.TempDir(), "gone"), ns.path}})

	assert.NilError(t, err)
	readFails(t, c.client)
	readFails(t, c.server)
}

func TestDestroyInAnyAnswersAnEnterErrorWhenNoProcessOfTheNamespaceCanBeEntered(t *testing.T) {
	_, err := destroyInAny(foundNamespace{paths: []string{filepath.Join(t.TempDir(), "gone")}})

	var enter *enterError
	assert.Assert(t, errors.As(err, &enter), "error %v", err)
}

func idOfPath(t *testing.T, path string) nsID {
	t.Helper()
	id, ok := idOf(path)
	assert.Assert(t, ok, "no namespace at %s", path)
	return id
}

func TestDestroyInAnySkipsAPathThatNowLeadsToAnotherNamespaceAndEntersTheNextOne(t *testing.T) {
	found := newNamespace(t)
	changed := newNamespace(t)
	inFound := found.connect(t)
	inChanged := changed.connect(t)

	// the first process has left the namespace that was found for another
	n, err := destroyInAny(foundNamespace{id: idOfPath(t, found.path), paths: []string{changed.path, found.path}})

	assert.NilError(t, err)
	assert.Assert(t, n >= 1, "destroyed %d sockets", n)
	readFails(t, inFound.client)
	assertCarriesData(t, changed, inChanged)
}

func TestDestroyInAnyAnswersAnEnterErrorAndTouchesNothingWhenEveryPathLeadsToAnotherNamespace(t *testing.T) {
	found := newNamespace(t)
	changed := newNamespace(t)
	inChanged := changed.connect(t)

	_, err := destroyInAny(foundNamespace{id: idOfPath(t, found.path), paths: []string{changed.path}})

	var enter *enterError
	assert.Assert(t, errors.As(err, &enter), "error %v", err)
	assertCarriesData(t, changed, inChanged)
}

// a connection that no one destroyed still carries data
func assertCarriesData(t *testing.T, ns *namespace, c *connection) {
	t.Helper()
	var err error
	ns.run(func() { _, err = c.client.Write([]byte("x")) })
	assert.NilError(t, err)
}
