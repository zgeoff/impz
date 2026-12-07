package server

import (
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
	"gotest.tools/v3/poll"

	"github.com/zgeoff/impz/agent/internal/feature/exec"
	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/reidentify"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/proto"
)

const oldBootID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

// every step that changes the system of the machine that runs the test is a
// stand-in; the managers are the agent's own
func newReidentifyServer(t *testing.T) *Server {
	t.Helper()
	image := imagecfg.NewLive(imagecfg.Config{Env: []string{"PATH=/usr/bin:/bin"}})
	l := launch.New(&proc.Direct{Reaper: testReaper}, image, nil)
	bootID := identity.NewCurrentBootID(oldBootID)
	sessions := session.NewManager(l, bootID)
	execs := exec.NewManager(l, nil)
	return &Server{
		Exec:     execs,
		Outer:    exec.NewStrictManager(l, nil),
		Sessions: sessions,
		BootID:   bootID,
		Reidentify: reidentify.New(reidentify.Config{
			Sessions: sessions,
			Execs:    []*exec.Manager{execs},
			Listen:   listen.NewManager("", "", image, nil, nil),
			BootID:   bootID,
			System: &reidentify.System{
				DestroySockets: func() error { return nil },
				AddEntropy:     func([]byte) error { return nil },
				SetHostname:    func(string) error { return nil },
				WriteMachineID: func(string) error { return nil },
				ResetHostKeys:  func() error { return nil },
				RestartSSHD:    func() error { return nil },
				Sync:           func() {},
			},
		}),
	}
}

func reidentifyRequest(claimID string) *proto.Request {
	return &proto.Request{Op: proto.OpReidentify, Reidentify: &proto.Reidentify{
		ClaimId:       claimID,
		Hostname:      "web-fork",
		MachineId:     "3f1c2a9e7b4d4e589a102c4b8d7e5f31",
		ResetHostKeys: true,
		Seed:          make([]byte, 32),
	}}
}

func sendReidentify(t *testing.T, s *Server, claimID string) *proto.Reidentified {
	t.Helper()
	f, _ := request(t, s, reidentifyRequest(claimID))
	assert.Assert(t, cmp.Equal(f.Type, proto.TypeResponse), "%q", f.Payload)
	resp := &proto.Reidentified{}
	assert.NilError(t, proto.Unmarshal(f.Payload, resp))
	return resp
}

func TestReidentifyAnswersANewBootIDThatPingSessionInfoAndNoSessionReportAfter(t *testing.T) {
	s := newReidentifyServer(t)

	resp := sendReidentify(t, s, "claim-1")

	assert.Assert(t, resp.BootId != oldBootID)
	ping, err := s.unary(&proto.Request{Op: proto.OpPing})
	assert.NilError(t, err)
	assert.Equal(t, ping.(*proto.Ping).GetBootId(), resp.BootId)
	startSession(t, s, "after")
	act, err := s.activity()
	assert.NilError(t, err)
	assert.Assert(t, cmp.Len(act.Sessions, 1))
	assert.Equal(t, act.Sessions[0].BootId, resp.BootId)
	_, err = s.unary(&proto.Request{Op: proto.OpSessionKill, Session: new("nope")})
	pe, ok := err.(*proto.Error)
	assert.Assert(t, ok, "error %v", err)
	assert.Equal(t, pe.Code, proto.ErrNoSession)
	assert.Equal(t, pe.Data.GetBootId(), resp.BootId)
}

func TestReidentifyAnswersARepeatedClaimIDWithTheFirstBootID(t *testing.T) {
	s := newReidentifyServer(t)
	first := sendReidentify(t, s, "claim-1")

	second := sendReidentify(t, s, "claim-1")

	assert.Equal(t, second.BootId, first.BootId)
}

func TestReidentifyAnswersAnotherBootIDForAnotherClaimID(t *testing.T) {
	s := newReidentifyServer(t)
	first := sendReidentify(t, s, "claim-1")

	second := sendReidentify(t, s, "claim-2")

	assert.Assert(t, second.BootId != first.BootId)
}

func TestReidentifyRefusesABadRequestWithBadRequest(t *testing.T) {
	s := newReidentifyServer(t)
	req := reidentifyRequest("claim-1")
	req.Reidentify.Seed = make([]byte, 8)

	f, _ := request(t, s, req)

	assert.Equal(t, replyCode(t, f), proto.ErrBadRequest)
	assert.Equal(t, s.BootID.Get(), oldBootID)
}

func TestReidentifyIsUnknownToAServerWithNoHandler(t *testing.T) {
	s := newSessionServer(t)

	f, _ := request(t, s, reidentifyRequest("claim-1"))

	assert.Equal(t, replyCode(t, f), proto.ErrUnknownOp)
}

func TestReidentifyEndsANamedSessionAndAnExecOpenBefore(t *testing.T) {
	s := newReidentifyServer(t)
	sess, _ := startSession(t, s, "main")
	f, execConn := request(t, s, &proto.Request{Op: proto.OpExec, Argv: []string{"sleep", "30"}})
	assert.Assert(t, cmp.Equal(f.Type, proto.TypeStarted), "%q", f.Payload)
	started := &proto.Started{}
	assert.NilError(t, proto.Unmarshal(f.Payload, started))
	t.Cleanup(func() { syscall.Kill(-int(started.Pid), syscall.SIGKILL) })

	sendReidentify(t, s, "claim-1")

	exit := waitForExit(t, execConn)
	assert.Equal(t, exit.Signal, int32(syscall.SIGHUP))
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		if err := syscall.Kill(int(sess.Pid), 0); err == nil {
			return poll.Continue("session process %d still runs", sess.Pid)
		}
		return poll.Success()
	}, poll.WithTimeout(10*time.Second), poll.WithDelay(10*time.Millisecond))
	assert.Assert(t, cmp.Len(s.Sessions.List(), 0))
}

func TestReidentifyEndsAnExecThatIgnoredSIGHUPAfterItsHostStreamClosed(t *testing.T) {
	s := newReidentifyServer(t)
	f, execConn := request(t, s, &proto.Request{Op: proto.OpExec, Argv: []string{"sh", "-c", `trap "" HUP; echo ready; sleep 30`}})
	assert.Assert(t, cmp.Equal(f.Type, proto.TypeStarted), "%q", f.Payload)
	started := &proto.Started{}
	assert.NilError(t, proto.Unmarshal(f.Payload, started))
	t.Cleanup(func() { syscall.Kill(-int(started.Pid), syscall.SIGKILL) })
	waitForOutput(t, execConn, "ready")
	execConn.Close()
	// Serve detaches from the command a second after the hangup
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		if s.Exec.Active() > 0 {
			return poll.Continue("Serve has not detached")
		}
		return poll.Success()
	}, poll.WithTimeout(10*time.Second), poll.WithDelay(10*time.Millisecond))

	sendReidentify(t, s, "claim-1")

	assert.ErrorIs(t, syscall.Kill(int(started.Pid), 0), syscall.ESRCH)
}

func waitForOutput(t *testing.T, conn net.Conn, want string) {
	t.Helper()
	assert.NilError(t, conn.SetDeadline(time.Now().Add(10*time.Second)))
	r := proto.NewReader(conn)
	for {
		f, err := r.Next()
		assert.NilError(t, err)
		if f.Type == proto.TypeStdout && strings.Contains(string(f.Payload), want) {
			return
		}
	}
}

func waitForExit(t *testing.T, conn net.Conn) *proto.Exit {
	t.Helper()
	assert.NilError(t, conn.SetDeadline(time.Now().Add(10*time.Second)))
	r := proto.NewReader(conn)
	for {
		f, err := r.Next()
		assert.NilError(t, err)
		if f.Type == proto.TypeExit {
			exit := &proto.Exit{}
			assert.NilError(t, proto.Unmarshal(f.Payload, exit))
			return exit
		}
	}
}
