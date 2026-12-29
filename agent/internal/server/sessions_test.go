package server

import (
	"net"
	"syscall"
	"testing"
	"time"

	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
	"gotest.tools/v3/poll"

	"github.com/zgeoff/impz/agent/internal/feature/exec"
	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/proto"
)

func request(t *testing.T, s *Server, req *proto.Request) (proto.Frame, net.Conn) {
	t.Helper()
	guest, conn := net.Pipe()
	handled := make(chan struct{})
	go func() {
		defer close(handled)
		s.handle(guest)
	}()
	t.Cleanup(func() {
		conn.Close()
		select {
		case <-handled:
		case <-time.After(5 * time.Second):
			t.Error("handle did not return after the host closed")
		}
	})
	assert.NilError(t, conn.SetDeadline(time.Now().Add(5*time.Second)))
	assert.NilError(t, proto.NewWriter(conn).WriteMessage(proto.TypeRequest, req))
	f, err := proto.NewReader(conn).Next()
	assert.NilError(t, err)
	return f, conn
}

func newSessionServer(t *testing.T) *Server {
	t.Helper()
	l := launch.New(&proc.Direct{Reaper: testReaper}, imagecfg.NewLive(imagecfg.Config{Env: []string{"PATH=/usr/bin:/bin"}}), nil)
	return &Server{Exec: exec.NewManager(l, nil), Outer: exec.NewStrictManager(l, nil), Sessions: session.NewManager(l, identity.NewCurrentBootID(""))}
}

func startSession(t *testing.T, s *Server, name string) (*proto.Started, net.Conn) {
	t.Helper()
	f, conn := request(t, s, &proto.Request{Op: proto.OpExec, Session: new(name), Tty: new(true), Argv: []string{"sleep", "30"}})
	assert.Assert(t, cmp.Equal(f.Type, proto.TypeStarted), "%q", f.Payload)
	st := &proto.Started{}
	assert.NilError(t, proto.Unmarshal(f.Payload, st))
	t.Cleanup(func() { syscall.Kill(-int(st.Pid), syscall.SIGKILL) })
	return st, conn
}

func TestSessionKillOfNoSessionIsNoSession(t *testing.T) {
	s := newSessionServer(t)

	f, _ := request(t, s, &proto.Request{Op: proto.OpSessionKill, Session: new("main")})

	assert.Equal(t, replyCode(t, f), proto.ErrNoSession)
}

func TestExecWithASessionNameStartsThatSession(t *testing.T) {
	s := newSessionServer(t)

	st, _ := startSession(t, s, "main")

	assert.Equal(t, st.GetSession(), "main")
}

func TestCheckedAttachOpensTheExpectedSessionGeneration(t *testing.T) {
	s := newSessionServer(t)
	started, _ := startSession(t, s, "main")
	generation := started.GetOutput().GetExecutionGeneration()

	f, _ := request(t, s, &proto.Request{
		Op:                          proto.OpSessionAttachChecked,
		Session:                     new("main"),
		ExpectedExecutionGeneration: new(generation),
	})

	assert.Equal(t, f.Type, proto.TypeStarted)
	var attached proto.Started
	assert.NilError(t, proto.Unmarshal(f.Payload, &attached))
	assert.Equal(t, attached.GetOutput().GetExecutionGeneration(), generation)
}

func TestActivityCountsAnAttachedSessionAsAnExec(t *testing.T) {
	s := newSessionServer(t)
	startSession(t, s, "main")

	act, err := s.activity()

	assert.NilError(t, err)
	assert.Check(t, cmp.Equal(act.ExecSessions, uint32(1)))
	assert.Assert(t, cmp.Len(act.Sessions, 1))
	assert.Check(t, cmp.Equal(act.Sessions[0].Name, "main"))
	assert.Check(t, act.Sessions[0].Attached)
}

func TestActivityListsADetachedSessionButCountsNoExec(t *testing.T) {
	s := newSessionServer(t)
	_, conn := startSession(t, s, "main")
	conn.Close()
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		if n := s.Sessions.Attached(); n > 0 {
			return poll.Continue("%d attached", n)
		}
		return poll.Success()
	}, poll.WithTimeout(5*time.Second), poll.WithDelay(10*time.Millisecond))

	act, err := s.activity()

	assert.NilError(t, err)
	assert.Check(t, cmp.Equal(act.ExecSessions, uint32(0)))
	assert.Assert(t, cmp.Len(act.Sessions, 1))
	assert.Check(t, !act.Sessions[0].Attached)
}

func TestSessionKillOfARunningSessionRepliesOK(t *testing.T) {
	s := newSessionServer(t)
	startSession(t, s, "main")

	f, _ := request(t, s, &proto.Request{Op: proto.OpSessionKill, Session: new("main")})

	assert.Check(t, cmp.Equal(f.Type, proto.TypeResponse))
	assert.Check(t, cmp.Equal(string(f.Payload), `{"ok":true}`))
}
