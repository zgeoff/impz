// Package reidentify gives a serving guest another identity, for a restore
// that made it a copy of another imp (docs/design/vm-runtime.md).
package reidentify

import (
	"errors"
	"fmt"
	"log"
	"regexp"
	"sync"

	"golang.org/x/sys/unix"

	"github.com/zgeoff/impz/agent/internal/feature/claim"
	"github.com/zgeoff/impz/agent/internal/feature/exec"
	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/services"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/hostname"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/host/sockdiag"
	"github.com/zgeoff/impz/agent/internal/proto"
)

const minSeedBytes = 32

var machineIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// What the request works on. The agent holds no identity token and no broker
// credential: impd mints both and keys them by lease, so there is none to drop.
type Config struct {
	Runner   proc.Runner
	Root     fsroot.FS
	Image    *imagecfg.Live
	Sessions *session.Manager
	// every manager of commands: the inner exec and the outer one
	Execs    []*exec.Manager
	Listen   *listen.Manager
	Services *services.Supervisor
	BootID   *identity.CurrentBootID
	// where the processes' namespaces are found
	ProcRoot string
	// the steps that change the guest's system, which a test replaces
	System *System
}

// A step that is nil runs the guest's own.
type System struct {
	DestroySockets func() error
	AddEntropy     func(seed []byte) error
	SetHostname    func(name string) error
	WriteMachineID func(id string) error
	ResetHostKeys  func() error
	RestartSSHD    func() error
	Sync           func()
}

// A Handler runs one reidentify at a time and keeps the last claim it
// answered, in memory, which is where a fork's identity lives. From the sweep
// of the old boot until the new boot ID is published, it holds every start of
// a command, a session and a listener, so none begins after its manager was
// swept and ends up with the old boot ID. Those starts go on once the answer
// is ready.
type Handler struct {
	steps steps
	// a test's hook, called with every start held, after the last step and
	// before the new boot ID is published
	whileHeld func()

	mu       sync.Mutex
	answered *answer
}

type answer struct {
	claimID string
	bootID  string
}

// Each step of a request, so a test can fail or count any of them.
type steps struct {
	holdStarts     func() (release func())
	endOldBoot     func() error
	destroySockets func() error
	addEntropy     func(seed []byte) error
	setHostname    func(name string) error
	writeMachineID func(id string) error
	resetHostKeys  func() error
	restartSSHD    func() error
	sync           func()
	newBootID      func() string
	publishBootID  func(id string)
}

func New(c Config) *Handler {
	s := steps{
		holdStarts: func() func() {
			releases := []func(){c.Sessions.Hold(), c.Listen.Hold()}
			for _, m := range c.Execs {
				releases = append(releases, m.Hold())
			}
			return func() {
				for _, release := range releases {
					release()
				}
			}
		},
		// every process of the old boot has exited when this returns, with the
		// starts held; each manager ends its own at the same time
		endOldBoot: func() error {
			kills := []func() error{c.Sessions.KillHeld}
			for _, m := range c.Execs {
				kills = append(kills, m.KillHeld)
			}
			errs := make([]error, len(kills))
			var wg sync.WaitGroup
			for i, kill := range kills {
				wg.Go(func() { errs[i] = kill() })
			}
			c.Listen.CloseHeld()
			wg.Wait()
			return errors.Join(errs...)
		},
		destroySockets: func() error {
			d, err := sockdiag.DestroyEstablished(c.ProcRoot)
			log.Printf("reidentify: destroyed %d established sockets in %d namespaces (%d skipped)", d.Sockets, d.Namespaces, d.Skipped)
			return err
		},
		addEntropy: claim.AddEntropy,
		setHostname: func(name string) error {
			return errors.Join(hostname.SetKernel(name), hostname.WriteFiles(c.Root, name))
		},
		writeMachineID: func(id string) error { return identity.WriteMachineID(c.Root, id) },
		resetHostKeys: func() error {
			return identity.ResetHostKeys(c.Runner, c.Root, c.Image.Get().Env)
		},
		restartSSHD:   func() error { return restartSSHD(c.Services) },
		sync:          unix.Sync,
		newBootID:     identity.NewBootID,
		publishBootID: c.BootID.Set,
	}
	if o := c.System; o != nil {
		if o.DestroySockets != nil {
			s.destroySockets = o.DestroySockets
		}
		if o.AddEntropy != nil {
			s.addEntropy = o.AddEntropy
		}
		if o.SetHostname != nil {
			s.setHostname = o.SetHostname
		}
		if o.WriteMachineID != nil {
			s.writeMachineID = o.WriteMachineID
		}
		if o.ResetHostKeys != nil {
			s.resetHostKeys = o.ResetHostKeys
		}
		if o.RestartSSHD != nil {
			s.restartSSHD = o.RestartSSHD
		}
		if o.Sync != nil {
			s.sync = o.Sync
		}
	}
	return &Handler{steps: s}
}

// Handle answers a repeat of the last claim_id with its first answer and
// changes nothing. Any other claim_id runs every step again, as a fork of a
// fork needs. A step that fails answers INTERNAL and records nothing, and
// every step is safe to run again, so the caller sends the request again.
func (h *Handler) Handle(req *proto.Reidentify) (*proto.Reidentified, error) {
	if err := check(req); err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.answered != nil && h.answered.claimID == req.ClaimId {
		return &proto.Reidentified{BootId: h.answered.bootID}, nil
	}

	release := h.steps.holdStarts()
	defer release()
	log.Printf("reidentify: claim %s: ending the old boot", req.ClaimId)
	if err := h.steps.endOldBoot(); err != nil {
		return nil, failed(req, "old processes", err)
	}
	if err := h.steps.destroySockets(); err != nil {
		return nil, failed(req, "sockets", err)
	}
	if err := h.steps.addEntropy(req.Seed); err != nil {
		return nil, failed(req, "entropy", err)
	}
	if err := h.steps.setHostname(req.Hostname); err != nil {
		return nil, failed(req, "hostname", err)
	}
	if err := h.steps.writeMachineID(req.MachineId); err != nil {
		return nil, failed(req, "machine id", err)
	}
	if req.ResetHostKeys {
		if err := h.steps.resetHostKeys(); err != nil {
			return nil, failed(req, "ssh host keys", err)
		}
	}
	// the new files must outlive a crash, as a boot's identity reset has it
	h.steps.sync()
	// A restart that fails leaves sshd as the guest's own service left it, and
	// the new identity stands.
	if req.ResetHostKeys {
		if err := h.steps.restartSSHD(); err != nil {
			for _, one := range splitJoined(err) {
				log.Printf("reidentify: claim %s: sshd restart: %v", req.ClaimId, one)
			}
		}
	}

	if h.whileHeld != nil {
		h.whileHeld()
	}
	bootID := h.steps.newBootID()
	h.steps.publishBootID(bootID)
	h.answered = &answer{claimID: req.ClaimId, bootID: bootID}
	log.Printf("reidentify: claim %s: boot %s", req.ClaimId, bootID)
	return &proto.Reidentified{BootId: bootID}, nil
}

// every refusal before a step changes anything
func check(req *proto.Reidentify) error {
	switch {
	case req.GetClaimId() == "":
		return badRequest("reidentify needs a claim_id")
	case !hostname.Valid(req.Hostname):
		return badRequest("reidentify needs a hostname of 1 to 64 bytes of UTF-8, with no space or control character")
	case !machineIDPattern.MatchString(req.MachineId):
		return badRequest("reidentify needs a machine_id of 32 lower-case hex digits")
	case len(req.Seed) < minSeedBytes:
		return badRequest(fmt.Sprintf("reidentify needs a seed of at least %d bytes, got %d", minSeedBytes, len(req.Seed)))
	}
	return nil
}

func badRequest(msg string) error {
	return &proto.Error{Code: proto.ErrBadRequest, Message: msg}
}

func failed(req *proto.Reidentify, step string, err error) error {
	log.Printf("reidentify: claim %s: %s: %v", req.ClaimId, step, err)
	return &proto.Error{Code: proto.ErrInternal, Message: fmt.Sprintf("reidentify: %s: %v", step, err)}
}

// splitJoined answers the errors that errors.Join put in err, so a log line
// holds one of them, or err itself when it joins none.
func splitJoined(err error) []error {
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		return joined.Unwrap()
	}
	return []error{err}
}

// The names of a supervised service that runs sshd.
var sshServices = []string{"ssh", "sshd"}

// restartSSHD restarts each supervised service named ssh or sshd that runs
// now, and says which restarts failed. One that does not run reads the new
// keys when it starts.
func restartSSHD(sup *services.Supervisor) error {
	var errs []error
	for _, name := range sshServices {
		if _, err := sup.RestartIfRunning(name); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", name, err))
		}
	}
	return errors.Join(errs...)
}
