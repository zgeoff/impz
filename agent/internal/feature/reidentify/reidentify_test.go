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
		{"a hostname with a control character", func(r *proto.Reidentify) { r.Hostname = "web\x07fork" }},
		{"a hostname with a Unicode space", func(r *proto.Reidentify) { r.Hostname = "web\u00a0fork" }},
		{"a hostname that is not UTF-8", func(r *proto.Reidentify) { r.Hostname = "web-f\xf6rk" }},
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
	for _, name := range []string{"node_1", "-web", "web.fork.internal", "web-förk", "A", strings.Repeat("a", 64)} {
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
	return setupManagersOn(t, &proc.Direct{Reaper: testReaper})
}

// a runner that tells when a start begins and holds it until the test lets it go
type pausedRunner struct {
	proc.Runner
	entered chan struct{}
	release chan struct{}
}

func (p *pausedRunner) Start(s proc.Spec) (*proc.Process, error) {
	p.entered <- struct{}{}
	<-p.release
	return p.Runner.Start(s)
}

func newPausedRunner() *pausedRunner {
	return &pausedRunner{Runner: &proc.Direct{Reaper: testReaper}, entered: make(chan struct{}, 4), release: make(chan struct{})}
}

func setupManagersOn(t *testing.T, runner proc.Runner) *managers {
	t.Helper()
	// a unix socket path has a 108-byte limit, which a t.TempDir under a long
	// TMPDIR can pass
	dir, err := os.MkdirTemp("/tmp", "reidentify")
	assert.NilError(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	image := imagecfg.NewLive(imagecfg.Config{Env: []string{"PATH=/usr/bin:/bin"}})
	launcher := launch.New(runner, image, nil)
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

func sessionRequest() *proto.Request {
	return &proto.Request{Op: proto.OpExec, Session: new("main"), Tty: new(true),
		Argv: []string{"sleep", "30"}, Cols: new(uint32(80)), Rows: new(uint32(24))}
}

func TestHandleEndsASessionThatWasStartingWhenItBegan(t *testing.T) {
	paused := newPausedRunner()
	m := setupManagersOn(t, paused)
	guest, host := net.Pipe()
	t.Cleanup(func() { host.Close() })
	go func() {
		_ = m.sessions.Serve(sessionRequest(), guest, proto.NewReader(guest), proto.NewWriter(guest))
		guest.Close()
	}()
	<-paused.entered
	answered := make(chan error, 1)
	go func() {
		_, err := m.handler.Handle(keepHostKeys("claim-1"))
		answered <- err
	}()

	close(paused.release)
	assert.NilError(t, host.SetReadDeadline(time.Now().Add(5*time.Second)))
	f, err := proto.NewReader(host).Next()
	assert.NilError(t, err)
	pid := startedPid(t, f)

	assert.NilError(t, <-answered)
	assert.ErrorIs(t, syscall.Kill(pid, 0), syscall.ESRCH)
}

func TestHandleEndsACommandThatWasStartingWhenItBegan(t *testing.T) {
	paused := newPausedRunner()
	m := setupManagersOn(t, paused)
	guest, host := net.Pipe()
	t.Cleanup(func() { host.Close() })
	go func() {
		_ = m.execs.Serve(&proto.Request{Argv: []string{"sleep", "30"}}, proto.NewReader(guest), proto.NewWriter(guest))
		guest.Close()
	}()
	<-paused.entered
	answered := make(chan error, 1)
	go func() {
		_, err := m.handler.Handle(keepHostKeys("claim-1"))
		answered <- err
	}()

	close(paused.release)
	assert.NilError(t, host.SetReadDeadline(time.Now().Add(5*time.Second)))
	f, err := proto.NewReader(host).Next()
	assert.NilError(t, err)
	pid := startedPid(t, f)

	assert.NilError(t, <-answered)
	assert.ErrorIs(t, syscall.Kill(pid, 0), syscall.ESRCH)
}

func TestHandleHoldsAStartThatComesAfterTheSweepUntilItAnswersWithTheNewBootID(t *testing.T) {
	paused := newPausedRunner()
	close(paused.release)
	m := setupManagersOn(t, paused)
	inStep := make(chan struct{})
	proceed := make(chan struct{})
	// a step after the sweep, so the sessions are already ended when it holds
	m.handler.steps.destroySockets = func() error {
		close(inStep)
		<-proceed
		return nil
	}
	type result struct {
		resp *proto.Reidentified
		err  error
	}
	answered := make(chan result, 1)
	go func() {
		resp, err := m.handler.Handle(keepHostKeys("claim-1"))
		answered <- result{resp, err}
	}()
	<-inStep
	guest, host := net.Pipe()
	t.Cleanup(func() { host.Close() })
	go func() {
		_ = m.sessions.Serve(sessionRequest(), guest, proto.NewReader(guest), proto.NewWriter(guest))
		guest.Close()
	}()

	// the start has no other way to reach the runner than to wait for the
	// hold, so a start that comes through shows within this wait
	select {
	case <-paused.entered:
		t.Fatal("a session started while the old boot was ending")
	case <-time.After(200 * time.Millisecond):
	}
	close(proceed)
	got := <-answered
	assert.NilError(t, got.err)
	assert.NilError(t, host.SetReadDeadline(time.Now().Add(5*time.Second)))
	f, err := proto.NewReader(host).Next()
	assert.NilError(t, err)
	startedPid(t, f)

	infos := m.sessions.List()
	assert.Equal(t, len(infos), 1)
	assert.Equal(t, infos[0].BootId, got.resp.BootId)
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

func TestRunsSSHD(t *testing.T) {
	tests := []struct {
		name string
		argv []string
		want bool
	}{
		{"sshd as the program", []string{"/usr/sbin/sshd", "-D"}, true},
		{"a shell line that execs sshd", []string{"sh", "-c", "exec /usr/sbin/sshd -D"}, true},
		{"a shell line that runs sshd after another command", []string{"sh", "-c", "mkdir -p /run/sshd; sshd -D"}, true},
		{"a shell line that sets a variable for sshd", []string{"bash", "-c", "LOG=1 sshd -D"}, true},
		{"sshd run through env", []string{"env", "A=1", "sshd", "-D"}, true},
		{"a quoted path to sshd in a shell line", []string{"sh", "-c", "exec '/usr/sbin/sshd' -D"}, true},
		{"a program that only mentions sshd in an argument", []string{"tail", "-f", "/var/log/sshd"}, false},
		{"a shell line that only mentions sshd in an argument", []string{"sh", "-c", "tail -f /var/log/sshd"}, false},
		{"a shell line that echoes sshd", []string{"sh", "-c", "echo sshd"}, false},
		{"sshd only in a longer word", []string{"sh", "-c", "exec sshd-proxy"}, false},
		{"a command that is not sshd", []string{"sleep", "30"}, false},
		{"an empty command", nil, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, runsSSHD(tt.argv), tt.want)
		})
	}
}
