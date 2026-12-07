// Package sockdiag destroys the established TCP sockets of every network
// namespace in the guest, through NETLINK_SOCK_DIAG.
package sockdiag

import (
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	sockDiagByFamily = 20
	sockDestroy      = 21

	// TCP_ESTABLISHED is state 1; a listener is state 10 and stays.
	establishedStates = 1 << 1

	nlHeaderLen = 16
	// struct inet_diag_sockid, struct inet_diag_req_v2 and struct inet_diag_msg
	sockIDLen    = 48
	diagReqLen   = 8 + sockIDLen
	diagMsgIDOff = 4
	diagMsgLen   = diagMsgIDOff + sockIDLen + 20

	recvTimeoutSec = 5
)

var nativeEndian = binary.NativeEndian

// Destroyed is what DestroyEstablished did.
type Destroyed struct {
	// established sockets destroyed
	Sockets int
	// network namespaces searched, the agent's own included
	Namespaces int
	// namespaces a process holds that the agent could not enter
	Skipped int
}

// DestroyEstablished destroys every established inet TCP socket, IPv4 and
// IPv6, in the agent's network namespace and in every other one that a
// process holds, found through procRoot/<pid>/ns/net. A listener stays. A
// namespace that can't be entered is logged and skipped; any other failure is
// returned after the rest have been tried, so a caller can ask again.
func DestroyEstablished(procRoot string) (Destroyed, error) {
	var result Destroyed
	var errs []error
	count := func(name string, n int, err error) {
		result.Sockets += n
		result.Namespaces++
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", name, err))
		}
	}

	n, err := destroyIn("")
	count("agent network namespace", n, err)
	for _, path := range findNamespaces(procRoot) {
		n, err := destroyIn(path)
		var enter *enterError
		if errors.As(err, &enter) {
			log.Printf("reidentify: network namespace %s skipped: %v", path, err)
			result.Skipped++
			continue
		}
		count(path, n, err)
	}
	return result, errors.Join(errs...)
}

type nsID struct{ dev, ino uint64 }

func idOf(path string) (nsID, bool) {
	fi, err := os.Stat(path)
	if err != nil {
		return nsID{}, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return nsID{}, false
	}
	return nsID{dev: uint64(st.Dev), ino: st.Ino}, true
}

// the network namespace of each process but the agent's own, once each
func findNamespaces(procRoot string) []string {
	seen := map[nsID]bool{}
	if own, ok := idOf(filepath.Join(procRoot, "self", "ns", "net")); ok {
		seen[own] = true
	}
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		log.Printf("reidentify: %s: %v", procRoot, err)
		return nil
	}
	var paths []string
	for _, e := range entries {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		path := filepath.Join(procRoot, e.Name(), "ns", "net")
		id, ok := idOf(path)
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		paths = append(paths, path)
	}
	return paths
}

type enterError struct{ err error }

func (e *enterError) Error() string { return e.err.Error() }
func (e *enterError) Unwrap() error { return e.err }

type result struct {
	n   int
	err error
}

// destroyIn runs on an OS thread of its own. A thread that entered another
// namespace never goes back to the pool: its goroutine ends with the thread
// locked, and the runtime then ends the thread. An empty path stays in the
// agent's namespace.
func destroyIn(path string) (int, error) {
	done := make(chan result, 1)
	go func() {
		runtime.LockOSThread()
		if path == "" {
			defer runtime.UnlockOSThread()
		} else if err := enter(path); err != nil {
			done <- result{err: &enterError{err}}
			return
		}
		n, err := destroyEstablishedHere()
		done <- result{n, err}
	}()
	r := <-done
	return r.n, r.err
}

func enter(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Setns(int(f.Fd()), unix.CLONE_NEWNET)
}

func destroyEstablishedHere() (int, error) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_SOCK_DIAG)
	if err != nil {
		return 0, fmt.Errorf("netlink socket: %w", err)
	}
	defer unix.Close(fd)
	timeout := unix.Timeval{Sec: recvTimeoutSec}
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &timeout); err != nil {
		return 0, fmt.Errorf("netlink receive timeout: %w", err)
	}

	var destroyed int
	var errs []error
	for _, family := range []uint8{unix.AF_INET, unix.AF_INET6} {
		socks, err := dump(fd, family)
		if err != nil {
			errs = append(errs, fmt.Errorf("list family %d: %w", family, err))
			continue
		}
		for _, id := range socks {
			switch err := destroy(fd, family, id); {
			case err == nil:
				destroyed++
			// the peer's reset, or the socket's own close, got there first
			case errors.Is(err, unix.ENOENT):
			default:
				errs = append(errs, fmt.Errorf("destroy: %w", err))
			}
		}
	}
	return destroyed, errors.Join(errs...)
}

type message struct {
	typ     uint16
	payload []byte
}

func nlRequest(typ, flags uint16, seq uint32, body []byte) []byte {
	b := make([]byte, nlHeaderLen+len(body))
	nativeEndian.PutUint32(b[0:], uint32(len(b)))
	nativeEndian.PutUint16(b[4:], typ)
	nativeEndian.PutUint16(b[6:], flags)
	nativeEndian.PutUint32(b[8:], seq)
	copy(b[nlHeaderLen:], body)
	return b
}

// struct inet_diag_req_v2
func diagRequest(family uint8, states uint32, id []byte) []byte {
	b := make([]byte, diagReqLen)
	b[0] = family
	b[1] = unix.IPPROTO_TCP
	nativeEndian.PutUint32(b[4:], states)
	copy(b[8:], id)
	return b
}

func splitMessages(buf []byte) ([]message, error) {
	var msgs []message
	for len(buf) > 0 {
		if len(buf) < nlHeaderLen {
			return nil, fmt.Errorf("a netlink header of %d bytes", len(buf))
		}
		length := int(nativeEndian.Uint32(buf[0:]))
		if length < nlHeaderLen || length > len(buf) {
			return nil, fmt.Errorf("a netlink message of %d bytes in %d", length, len(buf))
		}
		msgs = append(msgs, message{typ: nativeEndian.Uint16(buf[4:]), payload: buf[nlHeaderLen:length]})
		next := (length + 3) &^ 3
		if next >= len(buf) {
			break
		}
		buf = buf[next:]
	}
	return msgs, nil
}

// the errno of an NLMSG_ERROR message; 0 is an acknowledgement
func errnoOf(m message) error {
	if len(m.payload) < 4 {
		return errors.New("a short netlink error")
	}
	if n := int32(nativeEndian.Uint32(m.payload)); n != 0 {
		return unix.Errno(-n)
	}
	return nil
}

// the ids of the sockets in a dump's messages, and whether the dump ended
func collectSockets(msgs []message) (ids [][]byte, done bool, err error) {
	for _, m := range msgs {
		switch m.typ {
		case unix.NLMSG_DONE:
			done = true
		case unix.NLMSG_ERROR:
			if err := errnoOf(m); err != nil {
				return nil, false, err
			}
		case sockDiagByFamily:
			if len(m.payload) < diagMsgLen {
				return nil, false, fmt.Errorf("a socket message of %d bytes", len(m.payload))
			}
			if m.payload[1] != 1 {
				continue
			}
			ids = append(ids, slices.Clone(m.payload[diagMsgIDOff:diagMsgIDOff+sockIDLen]))
		}
	}
	return ids, done, nil
}

func dump(fd int, family uint8) ([][]byte, error) {
	req := nlRequest(sockDiagByFamily, unix.NLM_F_REQUEST|unix.NLM_F_DUMP, 1, diagRequest(family, establishedStates, nil))
	if err := unix.Sendto(fd, req, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return nil, err
	}
	var ids [][]byte
	buf := make([]byte, 1<<16)
	for {
		n, _, err := unix.Recvfrom(fd, buf, 0)
		if err != nil {
			return nil, err
		}
		msgs, err := splitMessages(buf[:n])
		if err != nil {
			return nil, err
		}
		more, done, err := collectSockets(msgs)
		if err != nil {
			return nil, err
		}
		ids = append(ids, more...)
		if done {
			return ids, nil
		}
	}
}

func destroy(fd int, family uint8, id []byte) error {
	req := nlRequest(sockDestroy, unix.NLM_F_REQUEST|unix.NLM_F_ACK, 2, diagRequest(family, 0, id))
	if err := unix.Sendto(fd, req, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 1<<12)
	n, _, err := unix.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	msgs, err := splitMessages(buf[:n])
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.typ == unix.NLMSG_ERROR {
			return errnoOf(m)
		}
	}
	return errors.New("no acknowledgement")
}
