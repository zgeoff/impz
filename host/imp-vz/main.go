//go:build darwin

// imp-vz hosts one Virtualization.framework VM. A VM lives inside the process
// that made it, so impd starts one helper per VM and drives it over an HTTP API
// on a unix socket, as it drives Firecracker. The guest agent's vsock port is
// reached through a second unix socket with Firecracker's CONNECT handshake.
//
//	imp-vz --dir <run dir>
//
// The run dir holds control.sock, vsock.sock and console.log. The helper keeps
// running after impd exits, and exits once the VM stops or a stop action ends
// it.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
)

func main() {
	dir := flag.String("dir", "", "the run dir for the sockets and the console log")
	flag.Parse()
	if *dir == "" {
		fmt.Fprintln(os.Stderr, "usage: imp-vz --dir <run dir>")
		os.Exit(2)
	}
	log.SetFlags(log.Lmicroseconds)
	log.SetPrefix(fmt.Sprintf("imp-vz[%d]: ", os.Getpid()))

	h, err := newHelper(*dir)
	if err != nil {
		log.Fatal(err)
	}
	if err := h.serveVsock(filepath.Join(*dir, "vsock.sock")); err != nil {
		log.Fatal(err)
	}
	if err := h.serveControl(filepath.Join(*dir, "control.sock")); err != nil {
		log.Fatal(err)
	}
}
