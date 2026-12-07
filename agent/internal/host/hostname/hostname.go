// Package hostname gives a guest its name: the kernel's, /etc/hostname and
// /etc/hosts.
package hostname

import (
	"errors"

	"golang.org/x/sys/unix"

	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/hosts"
)

const maxLen = 64

// Valid says whether name can be the guest's name on both paths that set it,
// a boot and a reidentify. The boot takes any name that the kernel command
// line can hold, such as node_1, so this refuses only what the kernel or the
// files would break on: an empty name, one over 64 bytes, and a byte that is
// not printable ASCII, since a space or a newline would split the line
// /etc/hosts holds.
func Valid(name string) bool {
	if name == "" || len(name) > maxLen {
		return false
	}
	for i := range len(name) {
		if c := name[i]; c <= ' ' || c > '~' {
			return false
		}
	}
	return true
}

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
