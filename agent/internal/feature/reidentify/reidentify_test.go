package reidentify

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
	"gotest.tools/v3/poll"

	"github.com/zgeoff/impz/agent/internal/base/reaper"
	"github.com/zgeoff/impz/agent/internal/feature/exec"
	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/services"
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
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sync", "sshd"})
}

func TestHandleAnswersTheNewBootIDWhenTheSSHDRestartFails(t *testing.T) {
	f := setupTest("sshd")

	resp, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Equal(t, f.bootID.Get(), resp.BootId)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sync", "sshd"})
}

// logged captures what the package logs for the rest of the test.
func logged(t *testing.T) *bytes.Buffer {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &buf
}

// The supervisor reads the definition again when it restarts a service, so a
// definition that no longer parses fails the restart.
func TestHandleLogsAndGoesOnWhenTheSSHDServicesDefinitionNoLongerParses(t *testing.T) {
	root := t.TempDir()
	fsys, err := fsroot.Open(root)
	assert.NilError(t, err)
	t.Cleanup(func() { fsys.Close() })
	image := imagecfg.NewLive(imagecfg.Config{Env: []string{"PATH=/usr/bin:/bin"}})
	sup := services.New(&proc.Direct{Reaper: testReaper}, fsys, image)
	t.Cleanup(sup.StopAll)
	assert.NilError(t, sup.Add(&proto.ServiceDef{Name: new("sshd"), Argv: []string{"sleep", "30"}}, false))
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		for _, st := range sup.List() {
			if st.Name == "sshd" && st.State == "running" {
				return poll.Success()
			}
		}
		return poll.Continue("sshd is not running")
	}, poll.WithTimeout(5*time.Second), poll.WithDelay(10*time.Millisecond))
	assert.NilError(t, os.WriteFile(filepath.Join(root, services.Dir, "sshd.json"), []byte(`{`), 0o644))
	bootID := identity.NewCurrentBootID("old-boot-id")
	handler := New(Config{
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		Services: sup,
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return nil },
			AddEntropy:     func([]byte) error { return nil },
			SetHostname:    func(string) error { return nil },
			WriteMachineID: func(string) error { return nil },
			ResetHostKeys:  func() error { return nil },
			Sync:           func() {},
		},
	})
	out := logged(t)

	resp, err := handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Assert(t, resp.BootId != "old-boot-id")
	assert.Equal(t, bootID.Get(), resp.BootId)
	assert.Assert(t, cmp.Regexp(`sshd restart: sshd: .*sshd\.json`, out.String()))
}

func TestHandleLogsEachFailedSSHDRestartOnALineWithTheClaimPrefix(t *testing.T) {
	f := setupTest("")
	f.handler.steps.restartSSHD = func() error {
		return errors.Join(errors.New("ssh: no restart"), errors.New("sshd: no restart"))
	}
	out := logged(t)

	_, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	var failures []string
	for _, line := range strings.Split(out.String(), "\n") {
		if strings.Contains(line, "sshd restart") {
			failures = append(failures, line[strings.Index(line, "reidentify:"):])
		}
	}
	assert.DeepEqual(t, failures, []string{
		"reidentify: claim claim-1: sshd restart: ssh: no restart",
		"reidentify: claim claim-1: sshd restart: sshd: no restart",
	})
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

// The caller sends a claim again after a timeout or a restart, so the repeat
// can come while the first is still running.
func TestHandleAnswersAClaimIDThatComesDuringItsFirstRunWithTheFirstAnswer(t *testing.T) {
	f := setupTest("")
	inHook := make(chan struct{})
	release := make(chan struct{})
	// a second run, which this test must not see, comes here too
	var entered sync.Once
	f.handler.whileHeld = func() {
		entered.Do(func() { close(inHook) })
		<-release
	}
	type result struct {
		resp *proto.Reidentified
		err  error
	}
	first := make(chan result, 1)
	go func() {
		resp, err := f.handler.Handle(validRequest("claim-1"))
		first <- result{resp, err}
	}()
	<-inHook
	secondDone := make(chan struct{})
	var second result
	go func() {
		second.resp, second.err = f.handler.Handle(validRequest("claim-1"))
		close(secondDone)
	}()

	seen := waitBlocked("(*Handler).Handle(", secondDone)
	close(release)
	got := <-first
	<-secondDone

	assert.Equal(t, seen, blocked)
	assert.NilError(t, got.err)
	assert.NilError(t, second.err)
	assert.Equal(t, second.resp.GetBootId(), got.resp.GetBootId())
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sync", "sshd"})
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
	for _, failing := range []string{"sockets", "entropy", "hostname", "machine id", "host keys"} {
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

func sessionRequest(name string) *proto.Request {
	return &proto.Request{Op: proto.OpExec, Session: new(name), Tty: new(true),
		Argv: []string{"sleep", "30"}, Cols: new(uint32(80)), Rows: new(uint32(24))}
}

// firstFrame serves one stream on its own goroutine and reads the first frame
// the guest sends; got closes once frame or err is set.
type firstFrame struct {
	got   chan struct{}
	frame proto.Frame
	err   error
}

func serveOnHost(t *testing.T, serve func(guest net.Conn)) *firstFrame {
	t.Helper()
	ff := newFirstFrame()
	ff.serve(t, serve)
	return ff
}

func newFirstFrame() *firstFrame {
	return &firstFrame{got: make(chan struct{})}
}

func (ff *firstFrame) serve(t *testing.T, serve func(guest net.Conn)) {
	t.Helper()
	guest, host := net.Pipe()
	t.Cleanup(func() { host.Close() })
	go func() {
		serve(guest)
		guest.Close()
	}()
	assert.NilError(t, host.SetReadDeadline(time.Now().Add(10*time.Second)))
	go func() {
		ff.frame, ff.err = proto.NewReader(host).Next()
		close(ff.got)
	}()
}

func (ff *firstFrame) wait(t *testing.T) proto.Frame {
	t.Helper()
	<-ff.got
	assert.NilError(t, ff.err)
	return ff.frame
}

// What waitBlocked saw first.
const (
	blocked  = "blocked on a lock"
	passed   = "passed every lock"
	timedOut = "neither within 10s"
)

// waitBlocked waits until a goroutine whose stack holds fn waits on a
// sync.Mutex or sync.RWMutex, or until done closes. Either one shows at once
// in the goroutines' states, so the answer depends on no timing.
func waitBlocked(fn string, done <-chan struct{}) string {
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			return passed
		default:
		}
		if blockedOnLock(fn) {
			return blocked
		}
		runtime.Gosched()
	}
	return timedOut
}

func blockedOnLock(fn string) bool {
	buf := make([]byte, 1<<16)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) {
			buf = buf[:n]
			break
		}
		buf = make([]byte, 2*len(buf))
	}
	for g := range strings.SplitSeq(string(buf), "\n\n") {
		header, _, _ := strings.Cut(g, "\n")
		if strings.Contains(header, "[sync.") && strings.Contains(g, fn) {
			return true
		}
	}
	return false
}

// a kind of start that the handler holds: how to serve one, the function a
// start of it waits on the hold in, and what each start's first frame shows
type startKind struct {
	name    string
	waitsIn string
	serve   func(m *managers, label string, guest net.Conn)
	// whether what the first frame names still runs or listens
	alive func(t *testing.T, f proto.Frame) bool
}

func pidAlive(t *testing.T, f proto.Frame) bool {
	return syscall.Kill(startedPid(t, f), 0) == nil
}

var startKinds = []startKind{
	{
		name:    "a session",
		waitsIn: "session.(*Manager).find(",
		serve: func(m *managers, label string, guest net.Conn) {
			_ = m.sessions.Serve(sessionRequest(label), guest, proto.NewReader(guest), proto.NewWriter(guest))
		},
		alive: pidAlive,
	},
	{
		name:    "a command",
		waitsIn: "exec.(*Manager).startTracked(",
		serve: func(m *managers, _ string, guest net.Conn) {
			_ = m.execs.Serve(&proto.Request{Argv: []string{"sleep", "30"}}, proto.NewReader(guest), proto.NewWriter(guest))
		},
		alive: pidAlive,
	},
	{
		name:    "a reverse forward",
		waitsIn: "listen.(*Manager).serve(",
		serve: func(m *managers, _ string, guest net.Conn) {
			_ = m.listen.ServeAgent(proto.NewReader(guest), proto.NewWriter(guest))
		},
		alive: func(t *testing.T, f proto.Frame) bool {
			assert.Equal(t, f.Type, proto.TypeResponse, "first frame %q", f.Payload)
			var listening proto.Listening
			assert.NilError(t, proto.Unmarshal(f.Payload, &listening))
			c, err := net.Dial("unix", listening.GetPath())
			if err != nil {
				return false
			}
			c.Close()
			return true
		},
	},
}

// The hook runs with every start held, after the sweep and before the new
// boot ID is out. A start that came through then would outlive the sweep with
// the old boot ID.
func TestHandleLetsNoStartThroughUntilItHasTheNewBootID(t *testing.T) {
	for _, kind := range startKinds {
		t.Run(kind.name, func(t *testing.T) {
			m := setupManagers(t)
			old := serveOnHost(t, func(guest net.Conn) { kind.serve(m, "old", guest) }).wait(t)
			inHook := make(chan struct{})
			entered := make(chan struct{})
			later := newFirstFrame()
			var seen string
			m.handler.whileHeld = func() {
				close(inHook)
				// the start's goroutine runs before the hook lets go
				<-entered
				seen = waitBlocked(kind.waitsIn, later.got)
			}
			answered := make(chan *proto.Reidentified, 1)
			go func() {
				resp, err := m.handler.Handle(keepHostKeys("claim-1"))
				assert.Check(t, err)
				answered <- resp
			}()
			<-inHook
			later.serve(t, func(guest net.Conn) {
				close(entered)
				kind.serve(m, "new", guest)
			})

			resp := <-answered

			assert.Equal(t, seen, blocked)
			assert.Assert(t, !kind.alive(t, old), "the start before the sweep outlived it")
			assert.Assert(t, kind.alive(t, later.wait(t)), "the start held through the sweep did not come through")
			for _, info := range m.sessions.List() {
				assert.Equal(t, info.Name, "new")
				assert.Equal(t, info.BootId, resp.GetBootId())
			}
		})
	}
}

func TestHandleWaitsForAStartInFlightAndEndsIt(t *testing.T) {
	for _, kind := range startKinds[:2] {
		t.Run(kind.name, func(t *testing.T) {
			paused := newPausedRunner()
			m := setupManagersOn(t, paused)
			started := serveOnHost(t, func(guest net.Conn) { kind.serve(m, "old", guest) })
			<-paused.entered
			handled := make(chan struct{})
			go func() {
				_, err := m.handler.Handle(keepHostKeys("claim-1"))
				assert.Check(t, err)
				close(handled)
			}()

			seen := waitBlocked("(*Handler).Handle(", handled)
			close(paused.release)
			<-handled

			assert.Equal(t, seen, blocked)
			assert.Assert(t, !kind.alive(t, started.wait(t)), "the start in flight outlived the sweep")
			assert.Equal(t, len(m.sessions.List()), 0)
		})
	}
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
