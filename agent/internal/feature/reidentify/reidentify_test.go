package reidentify

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/base/reaper"
	"github.com/zgeoff/impz/agent/internal/feature/exec"
	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/proto"
)

var testReaper *reaper.Reaper

func TestMain(m *testing.M) {
	testReaper = reaper.New()
	os.Exit(m.Run())
}

type recorder struct {
	calls   []string
	failing string
	failed  bool
}

func (r *recorder) step(name string) error {
	r.calls = append(r.calls, name)
	if name == r.failing && !r.failed {
		r.failed = true
		return errors.New(name + " broke")
	}
	return nil
}

type fixture struct {
	handler *Handler
	bootID  *identity.CurrentBootID
	rec     *recorder
}

func setupTest(failing string) *fixture {
	rec := &recorder{failing: failing}
	bootID := identity.NewCurrentBootID("old-boot-id")
	image := imagecfg.NewLive(imagecfg.Config{})
	handler := New(Config{
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return rec.step("sockets") },
			AddEntropy:     func([]byte) error { return rec.step("entropy") },
			SetHostname:    func(string) error { return rec.step("hostname") },
			WriteMachineID: func(string) error { return rec.step("machine id") },
			ResetHostKeys:  func() error { return rec.step("host keys") },
			RestartSSHD:    func() error { return rec.step("sshd") },
			Sync:           func() { _ = rec.step("sync") },
		},
	})
	return &fixture{handler: handler, bootID: bootID, rec: rec}
}

func validRequest(claimID string) *proto.Reidentify {
	return &proto.Reidentify{
		ClaimId:       claimID,
		Hostname:      "web-fork",
		MachineId:     "3f1c2a9e7b4d4e589a102c4b8d7e5f31",
		ResetHostKeys: true,
		Seed:          make([]byte, 32),
	}
}

func TestHandleAnswersANewBootIDAndReportsItFromThen(t *testing.T) {
	f := setupTest("")

	resp, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Assert(t, resp.BootId != "old-boot-id")
	assert.Equal(t, f.bootID.Get(), resp.BootId)
}

func TestHandleRunsTheStepsInTheOrderOfTheDesign(t *testing.T) {
	f := setupTest("")

	_, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sshd", "sync"})
}

func TestHandleLeavesTheHostKeysAloneWhenNotAsked(t *testing.T) {
	f := setupTest("")
	req := validRequest("claim-1")
	req.ResetHostKeys = false

	_, err := f.handler.Handle(req)

	assert.NilError(t, err)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "sync"})
}

func TestHandleAnswersARepeatedClaimIDWithTheFirstAnswerAndRunsNothing(t *testing.T) {
	f := setupTest("")
	first, err := f.handler.Handle(validRequest("claim-1"))
	assert.NilError(t, err)
	ran := len(f.rec.calls)

	second, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Equal(t, second.BootId, first.BootId)
	assert.Equal(t, len(f.rec.calls), ran)
}

func TestHandleRunsEveryStepAgainForAnotherClaimIDAndAnswersAnotherBootID(t *testing.T) {
	f := setupTest("")
	first, err := f.handler.Handle(validRequest("claim-1"))
	assert.NilError(t, err)
	ran := len(f.rec.calls)

	second, err := f.handler.Handle(validRequest("claim-2"))

	assert.NilError(t, err)
	assert.Assert(t, second.BootId != first.BootId)
	assert.Equal(t, len(f.rec.calls), 2*ran)
	assert.Equal(t, f.bootID.Get(), second.BootId)
}

func TestHandleRefusesABadRequestBeforeChangingAnything(t *testing.T) {
	tests := []struct {
		name   string
		change func(*proto.Reidentify)
	}{
		{"an empty claim_id", func(r *proto.Reidentify) { r.ClaimId = "" }},
		{"an empty hostname", func(r *proto.Reidentify) { r.Hostname = "" }},
		{"a hostname with a space", func(r *proto.Reidentify) { r.Hostname = "web fork" }},
		{"a hostname with a newline", func(r *proto.Reidentify) { r.Hostname = "web\n127.0.0.1 evil" }},
		{"a hostname of 65 bytes", func(r *proto.Reidentify) { r.Hostname = strings.Repeat("a", 65) }},
		{"a hostname with a tab", func(r *proto.Reidentify) { r.Hostname = "web\tfork" }},
		{"a hostname with a non-ASCII byte", func(r *proto.Reidentify) { r.Hostname = "web-f\u00f6rk" }},
		{"a machine_id of 31 digits", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("a", 31) }},
		{"a machine_id in upper case", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("A", 32) }},
		{"a machine_id that is not hex", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("g", 32) }},
		{"a seed of 31 bytes", func(r *proto.Reidentify) { r.Seed = make([]byte, 31) }},
		{"no seed", func(r *proto.Reidentify) { r.Seed = nil }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := setupTest("")
			req := validRequest("claim-1")
			tt.change(req)

			resp, err := f.handler.Handle(req)

			var pe *proto.Error
			assert.Assert(t, errors.As(err, &pe), "error %v", err)
			assert.Equal(t, pe.Code, proto.ErrBadRequest)
			assert.Assert(t, resp == nil)
			assert.DeepEqual(t, f.rec.calls, []string(nil))
			assert.Equal(t, f.bootID.Get(), "old-boot-id")
		})
	}
}

func TestHandleAnswersInternalForAStepThatFailsAndRecordsNoClaim(t *testing.T) {
	for _, failing := range []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sshd"} {
		t.Run(failing, func(t *testing.T) {
			f := setupTest(failing)

			resp, err := f.handler.Handle(validRequest("claim-1"))

			var pe *proto.Error
			assert.Assert(t, errors.As(err, &pe), "error %v", err)
			assert.Equal(t, pe.Code, proto.ErrInternal)
			assert.Assert(t, resp == nil)
			assert.Equal(t, f.bootID.Get(), "old-boot-id")

			again, err := f.handler.Handle(validRequest("claim-1"))

			assert.NilError(t, err)
			assert.Assert(t, again.BootId != "old-boot-id")
			assert.Equal(t, f.bootID.Get(), again.BootId)
		})
	}
}

func TestHandleStopsAtTheStepThatFailed(t *testing.T) {
	f := setupTest("entropy")

	_, err := f.handler.Handle(validRequest("claim-1"))

	assert.Assert(t, err != nil)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy"})
}

func TestHandleAcceptsEachHostnameTheBootAccepts(t *testing.T) {
	for _, name := range []string{"node_1", "-web", "web.fork.internal", "A", strings.Repeat("a", 64)} {
		t.Run(name, func(t *testing.T) {
			f := setupTest("")
			req := validRequest("claim-1")
			req.Hostname = name

			_, err := f.handler.Handle(req)

			assert.NilError(t, err)
		})
	}
}

// a handler over the real managers of sessions, commands and listeners, with
// only the steps that change the machine replaced
type managers struct {
	handler  *Handler
	sessions *session.Manager
	execs    *exec.Manager
	listen   *listen.Manager
}

func setupManagers(t *testing.T) *managers {
	t.Helper()
	// a unix socket path has a 108-byte limit, which a t.TempDir under a long
	// TMPDIR can pass
	dir, err := os.MkdirTemp("/tmp", "reidentify")
	assert.NilError(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	image := imagecfg.NewLive(imagecfg.Config{Env: []string{"PATH=/usr/bin:/bin"}})
	launcher := launch.New(&proc.Direct{Reaper: testReaper}, image, nil)
	bootID := identity.NewCurrentBootID("old-boot-id")
	m := &managers{
		sessions: session.NewManager(launcher, bootID),
		execs:    exec.NewManager(launcher, nil),
		listen: listen.NewManager(filepath.Join(dir, "agents"), filepath.Join(dir, "forwards"),
			imagecfg.NewLive(imagecfg.Config{User: fmt.Sprint(os.Getuid())}), nil, fsroot.Host),
	}
	m.handler = New(Config{
		Sessions: m.sessions,
		Execs:    []*exec.Manager{m.execs},
		Listen:   m.listen,
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return nil },
			AddEntropy:     func([]byte) error { return nil },
			SetHostname:    func(string) error { return nil },
			WriteMachineID: func(string) error { return nil },
			Sync:           func() {},
		},
	})
	return m
}

// the host's end of a stream that the guest serves, and the first frame it
// sends
func keepHostKeys(claimID string) *proto.Reidentify {
	req := validRequest(claimID)
	req.ResetHostKeys = false
	return req
}

func hostEnd(t *testing.T, serve func(guest net.Conn)) (net.Conn, proto.Frame) {
	t.Helper()
	guest, host := net.Pipe()
	t.Cleanup(func() { host.Close() })
	go func() {
		serve(guest)
		guest.Close()
	}()
	assert.NilError(t, host.SetReadDeadline(time.Now().Add(5*time.Second)))
	f, err := proto.NewReader(host).Next()
	assert.NilError(t, err)
	return host, f
}

func startedPid(t *testing.T, f proto.Frame) int {
	t.Helper()
	assert.Equal(t, f.Type, proto.TypeStarted, "first frame %q", f.Payload)
	var st proto.Started
	assert.NilError(t, proto.Unmarshal(f.Payload, &st))
	t.Cleanup(func() { syscall.Kill(-int(st.Pid), syscall.SIGKILL) })
	return int(st.Pid)
}

func TestHandleEndsACommandOfTheOldBootBeforeItAnswers(t *testing.T) {
	m := setupManagers(t)
	_, f := hostEnd(t, func(guest net.Conn) {
		_ = m.execs.Serve(&proto.Request{Argv: []string{"sleep", "30"}}, proto.NewReader(guest), proto.NewWriter(guest))
	})
	pid := startedPid(t, f)

	_, err := m.handler.Handle(keepHostKeys("claim-1"))

	assert.NilError(t, err)
	assert.ErrorIs(t, syscall.Kill(pid, 0), syscall.ESRCH)
}

func TestHandleEndsASessionOfTheOldBootBeforeItAnswers(t *testing.T) {
	m := setupManagers(t)
	req := &proto.Request{Op: proto.OpExec, Session: new("main"), Tty: new(true),
		Argv: []string{"sleep", "30"}, Cols: new(uint32(80)), Rows: new(uint32(24))}
	_, f := hostEnd(t, func(guest net.Conn) {
		_ = m.sessions.Serve(req, guest, proto.NewReader(guest), proto.NewWriter(guest))
	})
	pid := startedPid(t, f)

	_, err := m.handler.Handle(keepHostKeys("claim-1"))

	assert.NilError(t, err)
	assert.ErrorIs(t, syscall.Kill(pid, 0), syscall.ESRCH)
}

func TestHandleClosesAReverseForwardOfTheOldBoot(t *testing.T) {
	m := setupManagers(t)
	_, f := hostEnd(t, func(guest net.Conn) {
		_ = m.listen.ServeAgent(proto.NewReader(guest), proto.NewWriter(guest))
	})
	assert.Equal(t, f.Type, proto.TypeResponse, "first frame %q", f.Payload)
	var listening proto.Listening
	assert.NilError(t, proto.Unmarshal(f.Payload, &listening))

	_, err := m.handler.Handle(keepHostKeys("claim-1"))

	assert.NilError(t, err)
	_, err = net.Dial("unix", listening.GetPath())
	assert.Assert(t, err != nil, "the socket still accepts")
}

func TestHandleAnswersInternalAndKeepsTheOldBootIDWhenACommandOutlivesTheKill(t *testing.T) {
	// the failing step is replaced here, since a command that survives a
	// SIGKILL can't be made in a test
	f := setupTest("")
	f.handler.steps.endOldBoot = func() error { return errors.New("pid 7 outlived SIGKILL") }

	resp, err := f.handler.Handle(validRequest("claim-1"))

	var pe *proto.Error
	assert.Assert(t, errors.As(err, &pe), "error %v", err)
	assert.Equal(t, pe.Code, proto.ErrInternal)
	assert.Assert(t, resp == nil)
	assert.Equal(t, f.bootID.Get(), "old-boot-id")
	assert.DeepEqual(t, f.rec.calls, []string(nil))
}

func TestRunningSSHDNamesTheRunningServicesWithSSHDInTheirCommand(t *testing.T) {
	tests := []struct {
		name  string
		state string
		argv  []string
		want  []string
	}{
		{"a running sshd", "running", []string{"/usr/sbin/sshd", "-D"}, []string{"svc"}},
		{"a running shell line that execs sshd", "running", []string{"sh", "-c", "exec /usr/sbin/sshd -D"}, []string{"svc"}},
		{"a running shell line that runs sshd after another command", "running", []string{"sh", "-c", "mkdir -p /run/sshd; sshd -D"}, []string{"svc"}},
		{"an exited sshd", "exited", []string{"sshd", "-D"}, nil},
		{"a stopped shell line that execs sshd", "stopped", []string{"sh", "-c", "exec sshd -D"}, nil},
		{"a running sshd in backoff", "backoff", []string{"sshd", "-D"}, nil},
		{"a running command that is not sshd", "running", []string{"sleep", "30"}, nil},
		{"a running command with sshd only in a longer word", "running", []string{"sh", "-c", "exec sshd-proxy"}, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			all := []*proto.ServiceStatus{{Name: "svc", State: tt.state, Def: &proto.ServiceDef{Argv: tt.argv}}}

			got := runningSSHD(all)

			assert.DeepEqual(t, got, tt.want)
		})
	}
}
