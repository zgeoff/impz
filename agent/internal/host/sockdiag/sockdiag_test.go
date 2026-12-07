package sockdiag

import (
	"encoding/binary"
	"net"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
	"gotest.tools/v3/assert"
)

func socketMessage(state byte, idFill byte) message {
	payload := make([]byte, diagMsgLen)
	payload[1] = state
	for i := range sockIDLen {
		payload[diagMsgIDOff+i] = idFill
	}
	return message{typ: sockDiagByFamily, payload: payload}
}

func errorMessage(errno int32) message {
	payload := make([]byte, 4)
	nativeEndian.PutUint32(payload, uint32(errno))
	return message{typ: unix.NLMSG_ERROR, payload: payload}
}

func encode(msgs ...message) []byte {
	var out []byte
	for _, m := range msgs {
		b := nlRequest(m.typ, 0, 0, m.payload)
		for len(b)%4 != 0 {
			b = append(b, 0)
		}
		out = append(out, b...)
	}
	return out
}

func TestSplitMessagesReadsEveryAlignedMessage(t *testing.T) {
	in := []message{socketMessage(1, 7), {typ: unix.NLMSG_DONE, payload: []byte{0, 0, 0}}}

	got, err := splitMessages(encode(in...))

	assert.NilError(t, err)
	assert.Equal(t, len(got), 2)
	assert.Equal(t, got[0].typ, uint16(sockDiagByFamily))
	assert.DeepEqual(t, got[0].payload, in[0].payload)
	assert.Equal(t, got[1].typ, uint16(unix.NLMSG_DONE))
}

func TestSplitMessagesRefusesATruncatedMessage(t *testing.T) {
	b := encode(socketMessage(1, 7))

	_, err := splitMessages(b[:len(b)-1])

	assert.ErrorContains(t, err, "netlink message")
}

func TestCollectSocketsKeepsTheIDOfEachEstablishedSocketAndSeesTheEnd(t *testing.T) {
	msgs := []message{socketMessage(1, 7), socketMessage(10, 8), socketMessage(1, 9), {typ: unix.NLMSG_DONE}}

	ids, done, err := collectSockets(msgs)

	assert.NilError(t, err)
	assert.Equal(t, done, true)
	assert.Equal(t, len(ids), 2)
	assert.Equal(t, ids[0][0], byte(7))
	assert.Equal(t, ids[1][0], byte(9))
}

func TestCollectSocketsFailsOnADoneThatCarriesAnError(t *testing.T) {
	done := message{typ: unix.NLMSG_DONE, payload: errorMessage(-int32(unix.EBUSY)).payload}

	_, ended, err := collectSockets([]message{socketMessage(1, 7), done})

	assert.ErrorIs(t, err, unix.EBUSY)
	assert.Equal(t, ended, false)
}

func TestCollectSocketsReturnsTheKernelsError(t *testing.T) {
	_, _, err := collectSockets([]message{errorMessage(-int32(unix.EPERM))})

	assert.ErrorIs(t, err, unix.EPERM)
}

func TestErrnoOfTakesAnAcknowledgementAsNoError(t *testing.T) {
	assert.NilError(t, errnoOf(errorMessage(0)))
}

func TestDestroyRequestCarriesTheSocketIDAndTheType(t *testing.T) {
	id := make([]byte, sockIDLen)
	id[3] = 0xab

	req := nlRequest(sockDestroy, unix.NLM_F_REQUEST|unix.NLM_F_ACK, 2, diagRequest(unix.AF_INET6, 0, id))

	assert.Equal(t, binary.NativeEndian.Uint32(req), uint32(nlHeaderLen+diagReqLen))
	assert.Equal(t, binary.NativeEndian.Uint16(req[4:]), uint16(21))
	assert.Equal(t, req[nlHeaderLen], byte(unix.AF_INET6))
	assert.Equal(t, req[nlHeaderLen+1], byte(unix.IPPROTO_TCP))
	assert.Equal(t, req[nlHeaderLen+8+3], byte(0xab))
}

func TestDumpListsAnEstablishedConnectionAndNotAListener(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	assert.NilError(t, err)
	t.Cleanup(func() { l.Close() })
	client, err := net.Dial("tcp4", l.Addr().String())
	assert.NilError(t, err)
	t.Cleanup(func() { client.Close() })
	server, err := l.Accept()
	assert.NilError(t, err)
	t.Cleanup(func() { server.Close() })
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_SOCK_DIAG)
	assert.NilError(t, err)
	t.Cleanup(func() { unix.Close(fd) })

	ids, err := dump(fd, unix.AF_INET)

	assert.NilError(t, err)
	var ports []uint16
	for _, id := range ids {
		ports = append(ports, binary.BigEndian.Uint16(id[0:2]))
	}
	clientPort := uint16(client.LocalAddr().(*net.TCPAddr).Port)
	serverPort := uint16(l.Addr().(*net.TCPAddr).Port)
	assert.Assert(t, contains(ports, clientPort), "ports %v lack the client's %d", ports, clientPort)
	assert.Assert(t, contains(ports, serverPort), "ports %v lack the accepted end on %d", ports, serverPort)
	for _, id := range ids {
		assert.Assert(t, binary.BigEndian.Uint16(id[2:4]) != 0, "a listener, which has no peer port, was listed")
	}
}

func contains(ports []uint16, want uint16) bool {
	for _, p := range ports {
		if p == want {
			return true
		}
	}
	return false
}

func TestFindNamespacesListsEachOtherNamespaceOnceWithEveryProcessThatHoldsIt(t *testing.T) {
	root := t.TempDir()
	own := filepath.Join(root, "self", "ns")
	assert.NilError(t, os.MkdirAll(own, 0o755))
	// a regular file has an inode of its own; a link to it shares the inode
	foreign := filepath.Join(root, "foreign-ns")
	assert.NilError(t, os.WriteFile(foreign, nil, 0o644))
	assert.NilError(t, os.WriteFile(filepath.Join(own, "net"), nil, 0o644))
	for _, pid := range []string{"10", "11"} {
		assert.NilError(t, os.MkdirAll(filepath.Join(root, pid, "ns"), 0o755))
		assert.NilError(t, os.Link(foreign, filepath.Join(root, pid, "ns", "net")))
	}
	assert.NilError(t, os.MkdirAll(filepath.Join(root, "12", "ns"), 0o755))
	assert.NilError(t, os.Link(filepath.Join(own, "net"), filepath.Join(root, "12", "ns", "net")))
	assert.NilError(t, os.MkdirAll(filepath.Join(root, "sys"), 0o755))

	got, err := findNamespaces(root)

	assert.NilError(t, err)
	want, ok := idOf(foreign)
	assert.Assert(t, ok)
	assert.Equal(t, len(got), 1)
	assert.Equal(t, got[0].id, want)
	assert.DeepEqual(t, got[0].paths, []string{filepath.Join(root, "10", "ns", "net"), filepath.Join(root, "11", "ns", "net")})
}

func TestFindNamespacesFailsWhenItCannotReadTheProcFolder(t *testing.T) {
	_, err := findNamespaces(filepath.Join(t.TempDir(), "gone"))

	assert.ErrorContains(t, err, "scan")
}

func TestDestroyEstablishedFailsWhenItCannotScanTheProcFolder(t *testing.T) {
	_, err := DestroyEstablished(filepath.Join(t.TempDir(), "gone"))

	assert.Assert(t, err != nil)
}
