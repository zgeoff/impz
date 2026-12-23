package services

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/testing/protocmp"
	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
	"gotest.tools/v3/poll"

	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/proto"
)

func newManagedSupervisor(t *testing.T) *Supervisor {
	t.Helper()
	s := newSupervisor(t)
	s.dir = filepath.Join(t.TempDir(), "services.d")
	return s
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var pe *proto.Error
	assert.Assert(t, errors.As(err, &pe), "err = %v, want %s", err, code)
	assert.Equal(t, pe.Code, code)
}

func waitRunning(t *testing.T, s *Supervisor, name string, not int32) *proto.ServiceStatus {
	t.Helper()
	var got *proto.ServiceStatus
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		list := s.List()
		for _, st := range list {
			if st.Name == name && st.State == "running" && st.GetPid() != not {
				got = st
				return poll.Success()
			}
		}
		return poll.Continue("%s is not running with a pid other than %d: %v", name, not, list)
	}, poll.WithTimeout(5*time.Second), poll.WithDelay(10*time.Millisecond))
	return got
}

func readDefFile(t *testing.T, path string) *Def {
	t.Helper()
	b, err := os.ReadFile(path)
	assert.NilError(t, err)
	d := &Def{}
	assert.NilError(t, proto.Unmarshal(b, d))
	return d
}

func TestAddWritesTheFileAndStartsTheService(t *testing.T) {
	s := newManagedSupervisor(t)

	err := s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}, Env: []string{"A=1"}}, false)

	assert.NilError(t, err)
	st := waitRunning(t, s, "web", 0)
	assert.Check(t, cmp.DeepEqual(st.Def, &Def{Name: new("web"), Argv: []string{"sleep", "30"}, Env: []string{"A=1"}, Restart: new("always"), Source: new("api")}, protocmp.Transform()))
	assert.Check(t, cmp.DeepEqual(readDefFile(t, filepath.Join(s.dir, "web.json")), &Def{Argv: []string{"sleep", "30"}, Env: []string{"A=1"}, Restart: new("always"), Source: new("api")}, protocmp.Transform()))
	_, statErr := os.Stat(filepath.Join(s.dir, "web.json.tmp"))
	assert.Check(t, cmp.ErrorIs(statErr, fs.ErrNotExist), "the temp file is left")
}

func TestAddRefusesAServiceThatRuns(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	waitRunning(t, s, "web", 0)

	err := s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false)

	requireCode(t, err, proto.ErrServiceTaken)
}

func TestAddWithReplaceRestartsTheServiceFromTheNewDefinition(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	first := waitRunning(t, s, "web", 0)

	err := s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "31"}}, true)

	assert.NilError(t, err)
	again := waitRunning(t, s, "web", first.GetPid())
	assert.Check(t, cmp.DeepEqual(again.Def.Argv, []string{"sleep", "31"}))
	assert.Check(t, cmp.DeepEqual(readDefFile(t, filepath.Join(s.dir, "web.json")).Argv, []string{"sleep", "31"}))
}

func TestAddRefusesAFileWrittenByHand(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, writeDef(fsroot.Host, filepath.Join(s.dir, "db.json"), &Def{Argv: []string{"true"}}))

	err := s.Add(&Def{Name: new("db"), Argv: []string{"true"}}, false)

	requireCode(t, err, proto.ErrServiceTaken)
}

func TestAddRefusesABadDefinitionAndWritesNothing(t *testing.T) {
	for _, tc := range []struct {
		name string
		def  *Def
	}{
		{name: "an empty name", def: &Def{Name: new(""), Argv: []string{"x"}}},
		{name: "a path", def: &Def{Name: new("../x"), Argv: []string{"x"}}},
		{name: "an uppercase name", def: &Def{Name: new("Web"), Argv: []string{"x"}}},
		{name: "an underscore", def: &Def{Name: new("a_b"), Argv: []string{"x"}}},
		{name: "a dot", def: &Def{Name: new("a.b"), Argv: []string{"x"}}},
		{name: "no argv", def: &Def{Name: new("web"), Argv: nil}},
		{name: "an unknown restart policy", def: &Def{Name: new("web"), Argv: []string{"x"}, Restart: new("sometimes")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newManagedSupervisor(t)

			err := s.Add(tc.def, false)

			requireCode(t, err, proto.ErrBadRequest)
			_, statErr := os.Stat(s.dir)
			assert.Check(t, cmp.ErrorIs(statErr, fs.ErrNotExist), "a refused add wrote services.d")
		})
	}
}

func setupEscape(t *testing.T, s *Supervisor) (victim string) {
	t.Helper()
	base := t.TempDir()
	s.dir = filepath.Join(base, "a", "b", "services.d")
	victim = filepath.Join(base, "a", "tmp", "x.json")
	assert.NilError(t, os.MkdirAll(filepath.Dir(victim), 0o755))
	assert.NilError(t, os.WriteFile(victim, []byte(`{"argv":["sleep","30"]}`), 0o644))
	return victim
}

func TestRemoveRefusesANameOutsideServicesD(t *testing.T) {
	s := newManagedSupervisor(t)
	victim := setupEscape(t, s)

	err := s.Remove("../../tmp/x")

	requireCode(t, err, proto.ErrBadRequest)
	assert.Check(t, exists(fsroot.Host, victim), "remove deleted a file outside services.d")
}

func TestRestartRefusesANameOutsideServicesD(t *testing.T) {
	s := newManagedSupervisor(t)
	setupEscape(t, s)

	err := s.Restart("../../tmp/x")

	requireCode(t, err, proto.ErrBadRequest)
	assert.Check(t, cmp.Len(s.List(), 0), "restart started a service")
}

func TestRemoveStopsTheServiceAndDeletesItsFile(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	st := waitRunning(t, s, "web", 0)

	err := s.Remove("web")

	assert.NilError(t, err)
	assert.Check(t, cmp.Len(s.List(), 0))
	assert.Check(t, !exists(fsroot.Host, filepath.Join(s.dir, "web.json")), "the file is left")
	assert.Check(t, cmp.ErrorIs(syscall.Kill(int(st.GetPid()), 0), syscall.ESRCH), "pid %d still runs", st.GetPid())
}

func TestRemoveReportsNoServiceForOneAlreadyRemoved(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	waitRunning(t, s, "web", 0)
	assert.NilError(t, s.Remove("web"))

	err := s.Remove("web")

	requireCode(t, err, proto.ErrNoService)
}

func TestRestartRunsTheEditedFile(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	first := waitRunning(t, s, "web", 0)
	assert.NilError(t, writeDef(fsroot.Host, filepath.Join(s.dir, "web.json"), &Def{Name: new("web"), Argv: []string{"sleep", "32"}}))

	err := s.Restart("web")

	assert.NilError(t, err)
	second := waitRunning(t, s, "web", first.GetPid())
	assert.DeepEqual(t, second.Def.Argv, []string{"sleep", "32"})
}

func TestRestartStartsAFileWrittenAfterBoot(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, writeDef(fsroot.Host, filepath.Join(s.dir, "late.json"), &Def{Argv: []string{"sleep", "30"}}))

	err := s.Restart("late")

	assert.NilError(t, err)
	late := waitRunning(t, s, "late", 0)
	assert.DeepEqual(t, late.Def.Argv, []string{"sleep", "30"})
}

func TestRestartReportsNoServiceForAnUnknownName(t *testing.T) {
	s := newManagedSupervisor(t)

	err := s.Restart("nope")

	requireCode(t, err, proto.ErrNoService)
}

func waitState(t *testing.T, s *Supervisor, name, state string) {
	t.Helper()
	poll.WaitOn(t, func(poll.LogT) poll.Result {
		list := s.List()
		for _, st := range list {
			if st.Name == name && st.State == state {
				return poll.Success()
			}
		}
		return poll.Continue("%s is not %s: %v", name, state, list)
	}, poll.WithTimeout(5*time.Second), poll.WithDelay(10*time.Millisecond))
}

func TestRestartIfRunningRestartsTheRunningServiceOnceAndNoOther(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	assert.NilError(t, s.Add(&Def{Name: new("db"), Argv: []string{"sleep", "31"}}, false))
	web := waitRunning(t, s, "web", 0)
	db := waitRunning(t, s, "db", 0)

	restarted, err := s.RestartIfRunning("web")

	assert.NilError(t, err)
	assert.Assert(t, restarted)
	again := waitRunning(t, s, "web", web.GetPid())
	assert.Equal(t, again.GetRestarts(), uint32(0))
	assert.Equal(t, len(s.List()), 2)
	assert.Equal(t, waitRunning(t, s, "db", 0).GetPid(), db.GetPid())
}

func TestRestartIfRunningLeavesAServiceThatExitedAlone(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("once"), Argv: []string{"true"}, Restart: new("never")}, false))
	waitState(t, s, "once", "exited")

	restarted, err := s.RestartIfRunning("once")

	assert.NilError(t, err)
	assert.Assert(t, !restarted)
	list := s.List()
	assert.Equal(t, len(list), 1)
	assert.Equal(t, list[0].State, "exited")
}

// A service between two runs is held but not running.
func TestRestartIfRunningLeavesAServiceInItsBackoffAlone(t *testing.T) {
	s := newManagedSupervisor(t)
	s.firstBackoff = time.Hour
	assert.NilError(t, s.Add(&Def{Name: new("flaky"), Argv: []string{"false"}}, false))
	waitState(t, s, "flaky", "backoff")

	restarted, err := s.RestartIfRunning("flaky")

	assert.NilError(t, err)
	assert.Assert(t, !restarted)
	list := s.List()
	assert.Equal(t, len(list), 1)
	assert.Equal(t, list[0].State, "backoff")
	assert.Equal(t, list[0].Restarts, uint32(1))
}

func TestRestartIfRunningReadsNoDefinitionOfAServiceThatDoesNotRun(t *testing.T) {
	rows := []struct {
		name  string
		def   *Def
		state string
	}{
		{"leaves an exited service with a malformed file alone", &Def{Name: new("sshd"), Argv: []string{"true"}, Restart: new("never")}, "exited"},
		{"leaves a service in backoff with a malformed file alone", &Def{Name: new("sshd"), Argv: []string{"false"}}, "backoff"},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			s := newManagedSupervisor(t)
			s.firstBackoff = time.Hour
			assert.NilError(t, s.Add(row.def, false))
			waitState(t, s, "sshd", row.state)
			assert.NilError(t, os.WriteFile(filepath.Join(s.dir, "sshd.json"), []byte("{not json"), 0o644))

			restarted, err := s.RestartIfRunning("sshd")

			assert.NilError(t, err)
			assert.Assert(t, !restarted)
			list := s.List()
			assert.Equal(t, len(list), 1)
			assert.Equal(t, list[0].State, row.state)
		})
	}
}

// Remove stops the service and lets it go, so a stopped service is not held.
func TestRestartIfRunningLeavesAServiceThatWasStoppedAlone(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"sleep", "30"}}, false))
	waitRunning(t, s, "web", 0)
	assert.NilError(t, s.Remove("web"))

	restarted, err := s.RestartIfRunning("web")

	assert.NilError(t, err)
	assert.Assert(t, !restarted)
	assert.Equal(t, len(s.List()), 0)
}

func TestRestartIfRunningLeavesAnUnknownNameAlone(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, os.MkdirAll(s.dir, 0o755))
	// a file that boot has not started yet is not running
	assert.NilError(t, os.WriteFile(filepath.Join(s.dir, "sshd.json"), []byte(`{"argv":["sleep","30"]}`), 0o644))

	restarted, err := s.RestartIfRunning("sshd")

	assert.NilError(t, err)
	assert.Assert(t, !restarted)
	assert.Equal(t, len(s.List()), 0)
}

func TestRestartRefusesAFileThatDoesNotParse(t *testing.T) {
	s := newManagedSupervisor(t)
	assert.NilError(t, os.MkdirAll(s.dir, 0o755))
	assert.NilError(t, os.WriteFile(filepath.Join(s.dir, "web.json"), []byte(`{`), 0o644))

	err := s.Restart("web")

	requireCode(t, err, proto.ErrBadRequest)
	assert.Check(t, cmp.Len(s.List(), 0), "restart started a service")
}

func TestRestartKeepsAServiceWhoseFileIsGone(t *testing.T) {
	s := newManagedSupervisor(t)
	s.startAt(&Def{Name: new("mem"), Argv: []string{"sleep", "30"}, Restart: new("always")}, "")
	first := waitRunning(t, s, "mem", 0)

	err := s.Restart("mem")

	assert.NilError(t, err)
	again := waitRunning(t, s, "mem", first.GetPid())
	assert.DeepEqual(t, again.Def, &Def{Name: new("mem"), Argv: []string{"sleep", "30"}, Restart: new("always")}, protocmp.Transform())
}

func TestAddAfterStopAllIsRefusedAsPoweringOff(t *testing.T) {
	s := newManagedSupervisor(t)
	s.StopAll()

	err := s.Add(&Def{Name: new("web"), Argv: []string{"true"}}, false)

	requireCode(t, err, proto.ErrPoweringOff)
}

func TestRestartAfterStopAllIsRefusedAsPoweringOff(t *testing.T) {
	s := newManagedSupervisor(t)
	s.StopAll()

	err := s.Restart("web")

	requireCode(t, err, proto.ErrPoweringOff)
}

func TestListSaysWhichServicesRunAsRoot(t *testing.T) {
	s := newManagedSupervisor(t)
	s.startAt(&Def{Name: new("rooted"), Argv: []string{"sleep", "30"}, Restart: new("always")}, "")
	s.startAt(&Def{Name: new("nobody"), Argv: []string{"sleep", "30"}, User: new("65534"), Restart: new("always")}, "")

	root := map[string]*bool{}
	for _, st := range s.List() {
		root[st.Name] = st.Root
	}

	assert.DeepEqual(t, root, map[string]*bool{"rooted": new(true), "nobody": new(false)})
}
