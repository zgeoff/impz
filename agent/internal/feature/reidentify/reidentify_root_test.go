//go:build root

package reidentify

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/sys/unix"
	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
)

// The hostname goes to a UTS namespace of the test's own, and the files to a
// temp root, so the machine that runs the test keeps its name and its
// machine ID. The sockets and the entropy pool are the machine's, so their
// steps are stand-ins here.
func TestHandleSetsTheKernelHostnameAndWritesTheHostnameHostsAndMachineIDFiles(t *testing.T) {
	dir := t.TempDir()
	assert.NilError(t, os.MkdirAll(filepath.Join(dir, "etc"), 0o755))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/hostname"), []byte("web\n"), 0o644))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/hosts"), []byte("127.0.0.1\tlocalhost\n127.0.1.1\tweb\n"), 0o644))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "etc/machine-id"), []byte("0123456789abcdef0123456789abcdef\n"), 0o644))
	root, err := fsroot.Open(dir)
	assert.NilError(t, err)
	t.Cleanup(func() { root.Close() })
	image := imagecfg.NewLive(imagecfg.Config{})
	bootID := identity.NewCurrentBootID("old-boot-id")
	handler := New(Config{
		Root:     root,
		Image:    image,
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return nil },
			AddEntropy:     func([]byte) error { return nil },
		},
	})
	req := validRequest("claim-1")
	req.ResetHostKeys = false

	type result struct {
		kernelName string
		err        error
	}
	done := make(chan result, 1)
	go func() {
		// the thread ends with this goroutine, still locked, in its own UTS
		// namespace
		runtime.LockOSThread()
		if err := unix.Unshare(unix.CLONE_NEWUTS); err != nil {
			done <- result{err: err}
			return
		}
		_, err := handler.Handle(req)
		var uts unix.Utsname
		if uerr := unix.Uname(&uts); err == nil {
			err = uerr
		}
		done <- result{kernelName: unix.ByteSliceToString(uts.Nodename[:]), err: err}
	}()
	got := <-done

	assert.NilError(t, got.err)
	assert.Equal(t, got.kernelName, "web-fork")
	hostname, err := os.ReadFile(filepath.Join(dir, "etc/hostname"))
	assert.NilError(t, err)
	assert.Equal(t, string(hostname), "web-fork\n")
	hosts, err := os.ReadFile(filepath.Join(dir, "etc/hosts"))
	assert.NilError(t, err)
	assert.Equal(t, string(hosts), "127.0.0.1\tlocalhost\n127.0.1.1\tweb-fork\n")
	machineID, err := os.ReadFile(filepath.Join(dir, "etc/machine-id"))
	assert.NilError(t, err)
	assert.Equal(t, string(machineID), "3f1c2a9e7b4d4e589a102c4b8d7e5f31\n")
}
