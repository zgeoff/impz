package services

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/zgeoff/impz/agent/internal/base/reaper"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/proto"
	"gotest.tools/v3/assert"
	"gotest.tools/v3/assert/cmp"
)

func newCheckedSupervisor(t *testing.T, imageUser string) (*Supervisor, <-chan proc.Spec) {
	t.Helper()
	root := t.TempDir()
	assert.NilError(t, os.Mkdir(filepath.Join(root, "etc"), 0o755))
	assert.NilError(t, os.WriteFile(filepath.Join(root, "etc/passwd"), []byte(
		"operator:x:0:0::/operator:/bin/sh\nworker:x:1420:1420::/worker:/bin/sh\n",
	), 0o644))
	fsys, err := fsroot.Open(root)
	assert.NilError(t, err)
	t.Cleanup(func() { assert.NilError(t, fsys.Close()) })
	runner := &checkedRunner{starts: make(chan proc.Spec, 4)}
	s := New(runner, fsys, imagecfg.NewLive(imagecfg.Config{User: imageUser}))
	t.Cleanup(s.StopAll)
	return s, runner.starts
}

type checkedRunner struct {
	starts chan proc.Spec
	pid    int
}

func (r *checkedRunner) Start(spec proc.Spec) (*proc.Process, error) {
	r.pid++
	done := make(chan reaper.Status, 1)
	var once sync.Once
	r.starts <- spec
	return proc.NewProcess(r.pid, done, func(_ int, signal syscall.Signal, _ bool) error {
		once.Do(func() { done <- reaper.Status{Signal: signal} })
		return nil
	}), nil
}

func TestCheckedAddRequiresAResolvedNonRootImageUser(t *testing.T) {
	s, _ := newCheckedSupervisor(t, "operator")

	err := s.AddChecked(&Def{Name: new("web"), Argv: []string{"fixture"}}, false, "", true)

	requireCode(t, err, proto.ErrServiceForbidden)
	assert.Check(t, cmp.Len(s.List(), 0))
	_, statErr := s.fsys.Stat(filepath.Join(s.dir, "web.json"))
	assert.Check(t, os.IsNotExist(statErr))
}

func TestCheckedAddPassesTheResolvedNonRootCredentialsToTheRunner(t *testing.T) {
	s, starts := newCheckedSupervisor(t, "worker")
	assert.NilError(t, s.AddChecked(&Def{Name: new("web"), Argv: []string{"fixture"}}, false, "", true))

	select {
	case spec := <-starts:
		assert.Assert(t, spec.Cred != nil)
		assert.Check(t, cmp.Equal(spec.Cred.Uid, uint32(1420)))
		assert.Check(t, cmp.Equal(proc.Get(spec.Env, "HOME"), "/worker"))
	case <-time.After(time.Second):
		t.Fatal("service did not start")
	}
}

func TestCheckedMutationsPreserveRootServices(t *testing.T) {
	mutations := map[string]func(*Supervisor) error{
		"replace": func(s *Supervisor) error {
			return s.AddChecked(&Def{Name: new("web"), Argv: []string{"replacement"}}, true, "", true)
		},
		"remove":  func(s *Supervisor) error { return s.RemoveChecked("web", "", true) },
		"restart": func(s *Supervisor) error { return s.RestartChecked("web", true) },
	}
	for name, mutate := range mutations {
		t.Run(name+"/running-root", func(t *testing.T) {
			s, _ := newCheckedSupervisor(t, "worker")
			assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"original"}, User: new("operator")}, false))
			first := waitRunning(t, s, "web", 0)
			accounts, err := s.fsys.OpenFile("etc/passwd", os.O_WRONLY|os.O_TRUNC, 0)
			assert.NilError(t, err)
			_, err = accounts.WriteString("operator:x:1400:1400::/operator:/bin/sh\nworker:x:1420:1420::/worker:/bin/sh\n")
			assert.NilError(t, err)
			assert.NilError(t, accounts.Close())

			err = mutate(s)

			requireCode(t, err, proto.ErrServiceForbidden)
			listed := s.List()
			assert.Assert(t, cmp.Len(listed, 1))
			assert.Check(t, listed[0].GetRoot())
			assert.Check(t, cmp.Equal(listed[0].GetPid(), first.GetPid()))
		})
		t.Run(name+"/stored-root", func(t *testing.T) {
			s, _ := newCheckedSupervisor(t, "worker")
			assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"original"}}, false))
			first := waitRunning(t, s, "web", 0)
			path := filepath.Join(s.dir, "web.json")
			assert.NilError(t, writeDef(s.fsys, path, &Def{Argv: []string{"root-definition"}, User: new("operator")}))

			err := mutate(s)

			requireCode(t, err, proto.ErrServiceForbidden)
			listed := s.List()
			assert.Assert(t, cmp.Len(listed, 1))
			assert.Check(t, cmp.Equal(listed[0].GetPid(), first.GetPid()))
			saved, err := ReadDef(s.fsys, path)
			assert.NilError(t, err)
			assert.Check(t, cmp.DeepEqual(saved.GetArgv(), []string{"root-definition"}))
		})
	}
}

func TestReconcileRevokesAnAddressedMutationThatHasNotStarted(t *testing.T) {
	s, _ := newCheckedSupervisor(t, "worker")
	assert.NilError(t, s.Prepare("web", "queued"))

	listed, err := s.Reconcile("web", "queued")
	assert.NilError(t, err)
	assert.Check(t, cmp.Len(listed.Services, 0))

	err = s.AddChecked(&Def{Name: new("web"), Argv: []string{"fixture"}}, false, "queued", false)

	requireCode(t, err, proto.ErrBadRequest)
	assert.Check(t, cmp.Len(s.List(), 0))
}

func TestReconcileReadsTheCommittedAttemptAfterTheAgentRestarts(t *testing.T) {
	s, _ := newCheckedSupervisor(t, "worker")
	assert.NilError(t, s.Prepare("web", "applied"))
	assert.NilError(t, s.AddChecked(&Def{Name: new("web"), Argv: []string{"fixture"}}, false, "applied", false))
	assert.NilError(t, s.Prepare("web", "queued"))
	s.StopAll()

	restarted := New(s.runner, s.fsys, s.image)
	t.Cleanup(restarted.StopAll)

	answer, err := restarted.Reconcile("web", "queued")
	assert.NilError(t, err)
	assert.Assert(t, cmp.Len(answer.Services, 1))
	assert.Check(t, cmp.Equal(answer.Services[0].Def.GetAddressAttempt(), "applied"))
}

type heldDefinitionRename struct {
	fsroot.FS
	reached chan struct{}
	release chan struct{}
}

func (f *heldDefinitionRename) Rename(oldpath, newpath string) error {
	close(f.reached)
	<-f.release
	return f.FS.Rename(oldpath, newpath)
}

func TestReconcileWaitsForAnAddressedReplacementPastTheStop(t *testing.T) {
	s, _ := newCheckedSupervisor(t, "worker")
	assert.NilError(t, s.Add(&Def{Name: new("web"), Argv: []string{"first"}}, false))
	waitRunning(t, s, "web", 0)

	held := &heldDefinitionRename{FS: s.fsys, reached: make(chan struct{}), release: make(chan struct{})}
	s.fsys = held
	var release sync.Once
	resume := func() { release.Do(func() { close(held.release) }) }
	t.Cleanup(resume)

	assert.NilError(t, s.Prepare("web", "replacement"))
	finished := make(chan error, 1)
	go func() {
		finished <- s.AddChecked(&Def{Name: new("web"), Argv: []string{"second"}}, true, "replacement", false)
	}()
	select {
	case <-held.reached:
	case <-time.After(time.Second):
		t.Fatal("replacement did not reach the durable write")
	}
	assert.Check(t, cmp.Len(s.List(), 0))

	type observation struct {
		list *proto.ServicesList
		err  error
	}
	observed := make(chan observation, 1)
	go func() {
		list, err := s.Reconcile("web", "replacement")
		observed <- observation{list, err}
	}()
	select {
	case <-observed:
		t.Fatal("reconciliation returned while replacement was in flight")
	case <-time.After(25 * time.Millisecond):
	}

	resume()
	assert.NilError(t, <-finished)
	answer := <-observed
	assert.NilError(t, answer.err)
	assert.Assert(t, cmp.Len(answer.list.Services, 1))
	assert.Check(t, cmp.Equal(answer.list.Services[0].Def.GetAddressAttempt(), "replacement"))
}
