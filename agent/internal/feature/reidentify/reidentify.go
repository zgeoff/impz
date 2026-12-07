// Package reidentify gives a serving guest another identity, for a restore
// that made it a copy of another imp (docs/design/vm-runtime.md).
package reidentify

import (
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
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
		if err := h.steps.restartSSHD(); err != nil {
			return nil, failed(req, "sshd restart", err)
		}
	}
	// the new files must outlive a crash, as a boot's identity reset has it
	h.steps.sync()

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

// The shipped images run no sshd, so this reaches only a service that the
// user added to run one. A service that is not running reads the new keys when
// it starts.
func restartSSHD(sup *services.Supervisor) error {
	return sup.RestartRunning(func(def *proto.ServiceDef) bool { return runsSSHD(def.GetArgv()) })
}

// Whether a command line runs sshd: as its program, or as a command of a
// shell line such as sh -c 'exec /usr/sbin/sshd -D'. A word of the line that
// only mentions sshd, such as the file tail -f /var/log/sshd reads, does not
// count.
func runsSSHD(argv []string) bool {
	if len(argv) == 0 {
		return false
	}
	if i := slices.Index(argv, "-c"); i == 1 && i+1 < len(argv) && isShell(argv[0]) {
		return slices.ContainsFunc(shellCommands(argv[i+1]), startsSSHD)
	}
	return startsSSHD(argv)
}

func isShell(program string) bool {
	return slices.Contains([]string{"sh", "bash", "dash", "ash", "zsh"}, filepath.Base(program))
}

// the words of each command of a shell line, split where a command ends
func shellCommands(line string) [][]string {
	var commands [][]string
	for _, part := range strings.FieldsFunc(line, func(r rune) bool { return strings.ContainsRune(";&|()\n", r) }) {
		if words := strings.Fields(part); len(words) > 0 {
			commands = append(commands, words)
		}
	}
	return commands
}

// whether the program of a command is sshd, past what runs it or sets its
// environment
func startsSSHD(words []string) bool {
	for _, w := range words {
		if slices.Contains([]string{"exec", "env", "nohup", "then", "do", "else"}, w) || isAssignment(w) {
			continue
		}
		return filepath.Base(strings.Trim(w, "'\"`")) == "sshd"
	}
	return false
}

func isAssignment(w string) bool {
	name, _, ok := strings.Cut(w, "=")
	return ok && name != "" && !strings.ContainsAny(name, "/'\"`")
}
