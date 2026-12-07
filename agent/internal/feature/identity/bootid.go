package identity

import (
	"fmt"
	"log"
	"os"
	"strings"
	"sync"

	"github.com/zgeoff/impz/agent/internal/host/sysutil"
)

// The kernel changes boot_id on every cold boot and keeps it across a wake
// from memory; a restored boot template has the template's. Without procfs
// impd gets "" and records no cold boot.
func ReadBootID() string {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		log.Printf("boot: boot_id: %v", err)
		return ""
	}
	return strings.TrimSpace(string(b))
}

// Each copy of a boot template shares the kernel's boot_id, so this draws a
// random UUID instead, after the claim reseeded the CRNG.
func NewBootID() string {
	b := sysutil.NewUUID()
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// CurrentBootID is the boot ID the agent reports. A reidentify changes it
// while the agent serves.
type CurrentBootID struct {
	mu sync.Mutex
	id string
}

func NewCurrentBootID(id string) *CurrentBootID { return &CurrentBootID{id: id} }

// Get answers "" for a nil holder, as a server with no boot ID has.
func (c *CurrentBootID) Get() string {
	if c == nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.id
}

func (c *CurrentBootID) Set(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.id = id
}
