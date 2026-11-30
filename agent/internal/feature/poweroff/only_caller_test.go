package poweroff

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"gotest.tools/v3/assert"
)

// rebootUse matches each use of the reboot syscall, with its argument when it
// is called. A call that only turns Ctrl-Alt-Del handling on or off doesn't
// end the guest, so it may stay outside Restart.
var rebootUse = regexp.MustCompile(`\b(?:unix|syscall)\.Reboot\b(?:\(([^)]*)\))?|\bSYS_REBOOT\b`)

func endsTheGuest(source []byte) bool {
	for _, match := range rebootUse.FindAllSubmatch(source, -1) {
		if !strings.Contains(string(match[1]), "LINUX_REBOOT_CMD_CAD_") {
			return true
		}
	}
	return false
}

// The tests of rebootCommand cover the command Restart passes. This test keeps
// every path that ends the guest, main's fatal path included, going through
// Restart, so no path can end an arm64 guest with the wrong command.
func TestOnlyRestartMakesTheRebootSyscall(t *testing.T) {
	agentRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	assert.NilError(t, err)
	self, err := filepath.Abs("poweroff.go")
	assert.NilError(t, err)

	var offenders []string
	err = filepath.WalkDir(agentRoot, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") || path == self {
			return nil
		}
		source, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if endsTheGuest(source) {
			offenders = append(offenders, path)
		}
		return nil
	})

	assert.NilError(t, err)
	assert.DeepEqual(t, offenders, []string(nil))
}
