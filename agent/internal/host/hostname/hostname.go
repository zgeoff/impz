// Package hostname gives a guest its name: the kernel's, /etc/hostname and
// /etc/hosts.
package hostname

import (
	"errors"
	"regexp"

	"golang.org/x/sys/unix"

	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/hosts"
)

// The kernel refuses a name over 64 bytes, and a name with a space or a
// newline would break the line /etc/hosts holds.
var valid = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$`)

// Valid says whether the boot path can use name.
func Valid(name string) bool { return valid.MatchString(name) }

// SetKernel sets the name the kernel reports, in the caller's UTS namespace.
func SetKernel(name string) error { return unix.Sethostname([]byte(name)) }

// WriteFiles writes name to /etc/hostname and /etc/hosts in root.
func WriteFiles(root fsroot.FS, name string) error {
	var errs []error
	if err := fsroot.RewriteFile(root, "/etc/hostname", []byte(name+"\n"), 0o644); err != nil {
		errs = append(errs, err)
	}
	if err := hosts.Update(root, "/etc/hosts", name); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}
