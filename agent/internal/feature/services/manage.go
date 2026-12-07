package services

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	gproto "google.golang.org/protobuf/proto"

	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/proto"
)

// impd checks the same rule.
var NameRule = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

func checkName(name string) error {
	if !NameRule.MatchString(name) {
		return badRequest("name " + name + ": want a lowercase letter or digit, then up to 62 of a-z 0-9 -")
	}
	return nil
}

func badRequest(msg string) error {
	return &proto.Error{Code: proto.ErrBadRequest, Message: msg}
}

func noService(name string) error {
	return &proto.Error{Code: proto.ErrNoService, Message: "no service " + name}
}

func (s *Supervisor) Add(def *Def, replace bool) error {
	if err := checkName(def.GetName()); err != nil {
		return err
	}
	if err := checkDef(def); err != nil {
		return badRequest(err.Error())
	}
	def.Source = new("api")
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if err := s.refuseStopping(); err != nil {
		return err
	}
	old := s.find(def.GetName())
	path := filepath.Join(s.dir, def.GetName()+".json")
	if !replace {
		if old != nil || exists(s.fsys, path) {
			return &proto.Error{Code: proto.ErrServiceTaken, Message: "service " + def.GetName() + " exists"}
		}
	}
	if old != nil {
		s.stopOne(old)
		// a replaced file under another name would start it again at boot
		if old.path != "" && old.path != path {
			if err := removeFile(s.fsys, old.path); err != nil {
				return err
			}
		}
	}
	if err := writeDef(s.fsys, path, def); err != nil {
		return err
	}
	s.startAt(def, path)
	return nil
}

func (s *Supervisor) Remove(name string) error {
	if err := checkName(name); err != nil {
		return err
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	svc := s.find(name)
	path := filepath.Join(s.dir, name+".json")
	if svc == nil {
		if !exists(s.fsys, path) {
			return noService(name)
		}
		return removeFile(s.fsys, path)
	}
	s.stopOne(svc)
	if svc.path != "" {
		path = svc.path
	}
	return removeFile(s.fsys, path)
}

func (s *Supervisor) Restart(name string) error {
	if err := checkName(name); err != nil {
		return err
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if err := s.refuseStopping(); err != nil {
		return err
	}
	_, err := s.restartLocked(name, s.find(name), func(*service) bool { return true })
	return err
}

// RestartIfRunning restarts the service called name when the supervisor holds
// it as running, and answers whether it did. The state is read under mu as the
// service is stopped, so a service that exited, stopped or was removed is left
// alone, not started again.
func (s *Supervisor) RestartIfRunning(name string) (bool, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if err := s.refuseStopping(); err != nil {
		return false, err
	}
	running := func(svc *service) bool { return svc.state == "running" }
	svc := s.find(name)
	if svc == nil || !s.holds(svc, running) {
		return false, nil
	}
	return s.restartLocked(name, svc, running)
}

// holds answers whether when, called under mu, is true of svc.
func (s *Supervisor) holds(svc *service, when func(*service) bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return when(svc)
}

// restartLocked, with opMu held, stops svc when stopWhen says so, under mu,
// starts the service again from its file, and answers whether it did.
func (s *Supervisor) restartLocked(name string, svc *service, stopWhen func(*service) bool) (bool, error) {
	path := filepath.Join(s.dir, name+".json")
	if svc != nil && svc.path != "" {
		path = svc.path
	}
	def, err := ReadDef(s.fsys, path)
	switch {
	case errors.Is(err, fs.ErrNotExist) && svc != nil:
		def, path = svc.def, svc.path
	case errors.Is(err, fs.ErrNotExist):
		return false, noService(name)
	case err != nil:
		return false, badRequest(path + ": " + err.Error())
	}
	if svc != nil && !s.stopIf(svc, stopWhen) {
		return false, nil
	}
	s.startAt(def, path)
	return true, nil
}

func (s *Supervisor) refuseStopping() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopping {
		return &proto.Error{Code: proto.ErrPoweringOff, Message: "the services are stopping"}
	}
	return nil
}

func (s *Supervisor) find(name string) *service {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.services[name]
}

func (s *Supervisor) stopOne(svc *service) {
	s.stopIf(svc, func(*service) bool { return true })
}

// stopIf stops svc when when, called under mu, says so, and answers whether it
// did.
func (s *Supervisor) stopIf(svc *service, when func(*service) bool) bool {
	s.mu.Lock()
	if !when(svc) {
		s.mu.Unlock()
		return false
	}
	if !isClosed(svc.stop) {
		close(svc.stop)
	}
	if svc.proc != nil {
		_ = svc.proc.Signal(syscall.SIGTERM)
	}
	s.mu.Unlock()

	select {
	case <-svc.done:
	case <-time.After(stopGrace):
		s.mu.Lock()
		if svc.proc != nil {
			_ = svc.proc.Signal(syscall.SIGKILL)
		}
		s.mu.Unlock()
		<-svc.done
	}

	s.mu.Lock()
	if s.services[svc.def.GetName()] == svc {
		delete(s.services, svc.def.GetName())
	}
	s.mu.Unlock()
	return true
}

// A crash leaves at most the temp file, whose name does not end in .json, so
// boot starts nothing half-written.
func writeDef(fsys fsroot.FS, path string, def *Def) error {
	// the file name is the name
	file := gproto.CloneOf(def)
	file.Name = nil
	b, err := protojson.MarshalOptions{Multiline: true, Indent: "  ", UseProtoNames: true}.Marshal(file)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := fsys.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	f, err := fsys.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		f.Close()
		_ = fsys.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		_ = fsys.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = fsys.Remove(tmp)
		return err
	}
	if err := fsys.Rename(tmp, path); err != nil {
		_ = fsys.Remove(tmp)
		return err
	}
	return syncDir(fsys, dir)
}

func removeFile(fsys fsroot.FS, path string) error {
	if err := fsys.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return syncDir(fsys, filepath.Dir(path))
}

func syncDir(fsys fsroot.FS, dir string) error {
	d, err := fsys.OpenFile(dir, os.O_RDONLY, 0)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func exists(fsys fsroot.FS, path string) bool {
	_, err := fsys.Stat(path)
	return err == nil
}
