package services

import (
	"errors"
	"io/fs"
	"path/filepath"

	"github.com/zgeoff/impz/agent/internal/proto"
)

func (s *Supervisor) Prepare(name, attempt string) error {
	if err := checkName(name); err != nil {
		return err
	}
	if attempt == "" {
		return badRequest("service_attempt is required")
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if err := s.refuseStopping(); err != nil {
		return err
	}
	s.prepared[name] = attempt
	return nil
}

// consumeAttempt runs with opMu held, before the mutation can change a file.
func (s *Supervisor) consumeAttempt(name, attempt string) error {
	if attempt == "" {
		return nil
	}
	if s.prepared[name] != attempt {
		return badRequest("service attempt is no longer prepared")
	}
	delete(s.prepared, name)
	return nil
}

// Reconcile waits for a running mutation and revokes a queued one. It checks
// the committed file even if a replacement stopped the old process and then
// failed to write the new definition.
func (s *Supervisor) Reconcile(name, attempt string) (*proto.ServicesList, error) {
	if err := checkName(name); err != nil {
		return nil, err
	}
	if attempt == "" {
		return nil, badRequest("service_attempt is required")
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if s.prepared[name] == attempt {
		delete(s.prepared, name)
	}
	svc := s.find(name)
	path := filepath.Join(s.dir, name+".json")
	if svc != nil && svc.path != "" {
		path = svc.path
	}
	def, err := ReadDef(s.fsys, path)
	switch {
	case err == nil:
	case errors.Is(err, fs.ErrNotExist) && svc != nil:
		def = svc.def
	case errors.Is(err, fs.ErrNotExist):
		return &proto.ServicesList{}, nil
	default:
		return nil, err
	}
	return &proto.ServicesList{Services: []*proto.ServiceStatus{
		{Name: name, Def: &Def{AddressAttempt: def.AddressAttempt}},
	}}, nil
}
