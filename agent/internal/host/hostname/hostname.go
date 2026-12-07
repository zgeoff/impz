// Package hostname gives a guest its name: the kernel's, /etc/hostname and
// /etc/hosts.
package hostname

import (
	"errors"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/hosts"
)

const maxLen = 64

// Valid says whether name can be the guest's name. The boot takes any name
// that the kernel command line can hold, such as node_1 or web-förk, so this
// refuses only what the kernel or the files would break on: an empty name, one
// over 64 bytes, bytes that are not UTF-8, and a space or control character,
// since one would split the line /etc/hosts holds.
func Valid(name string) bool {
	if name == "" || len(name) > maxLen || !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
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
