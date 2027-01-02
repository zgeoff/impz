package main

import (
	"archive/tar"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"runtime"
	"syscall"
	"time"

	"github.com/google/go-containerregistry/pkg/authn"
	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/remote"
)

const usage = `usage: oci-fetch config REF
       oci-fetch export REF`

// usageError is a command line that the commands do not accept.
type usageError struct{ reason string }

func (err *usageError) Error() string { return err.reason }

type command func(ref string, transport http.RoundTripper, out io.Writer) error

var commands = map[string]command{
	"config": writeConfig,
	"export": writeExport,
}

func main() {
	os.Exit(runMain(os.Args[1:], os.Stdout, os.Stderr))
}

// runMain runs one command line and returns its exit code: 2 for a
// usage error, 1 for a failed command.
func runMain(args []string, stdout, stderr io.Writer) int {
	err := run(args, stdout)
	var usageErr *usageError
	if errors.As(err, &usageErr) {
		fmt.Fprintf(stderr, "oci-fetch: %v\n%s\n", err, usage)
		return 2
	}
	if err != nil {
		fmt.Fprintf(stderr, "oci-fetch: %v\n", err)
		return 1
	}
	return 0
}

func run(args []string, out io.Writer) error {
	return runWith(args, remote.DefaultTransport, out)
}

// runWith runs one command line over the transport that reaches the registry.
func runWith(args []string, transport http.RoundTripper, out io.Writer) error {
	write, ref, err := parseArgs(args)
	if err != nil {
		return err
	}
	return write(ref, transport, out)
}

// parseArgs reads the command's name and its one image ref.
func parseArgs(args []string) (command, string, error) {
	global := flag.NewFlagSet("oci-fetch", flag.ContinueOnError)
	global.SetOutput(io.Discard)
	if err := global.Parse(args); err != nil {
		return nil, "", &usageError{reason: err.Error()}
	}
	if global.NArg() == 0 {
		return nil, "", &usageError{reason: "no command"}
	}

	name := global.Arg(0)
	write, ok := commands[name]
	if !ok {
		return nil, "", &usageError{reason: fmt.Sprintf("unknown command %q", name)}
	}

	command := flag.NewFlagSet(name, flag.ContinueOnError)
	command.SetOutput(io.Discard)
	if err := command.Parse(global.Args()[1:]); err != nil {
		return nil, "", &usageError{reason: fmt.Sprintf("%s: %v", name, err)}
	}
	if command.NArg() != 1 {
		return nil, "", &usageError{reason: fmt.Sprintf("%s takes one image ref", name)}
	}
	return write, command.Arg(0), nil
}

// Digest is the digest of the platform's own manifest, which a multi-platform
// ref resolves to, and Architecture is that platform's.
type imageConfig struct {
	Digest       string          `json:"digest"`
	Architecture string          `json:"architecture"`
	Config       json.RawMessage `json:"config"`
}

func writeConfig(ref string, transport http.RoundTripper, out io.Writer) error {
	img, err := readImage(ref, transport)
	if err != nil {
		return err
	}

	digest, err := img.Digest()
	if err != nil {
		return fmt.Errorf("digest of %s: %w", ref, err)
	}

	file, err := img.ConfigFile()
	if err != nil {
		return fmt.Errorf("config of %s: %w", ref, err)
	}

	config, err := json.Marshal(file.Config)
	if err != nil {
		return err
	}

	return json.NewEncoder(out).Encode(imageConfig{Digest: digest.String(), Architecture: file.Architecture, Config: config})
}

// docker export adds these directories to every container's tree, and the
// guest mounts on them at boot.
var mountDirs = []string{"dev", "proc", "sys"}

func writeExport(ref string, transport http.RoundTripper, out io.Writer) error {
	img, err := readImage(ref, transport)
	if err != nil {
		return err
	}

	tree := tar.NewWriter(out)
	f, err := flatten(img, tree)
	if err != nil {
		return err
	}

	for _, dir := range mountDirs {
		if f.seen[dir] {
			continue
		}
		header := &tar.Header{Typeflag: tar.TypeDir, Name: dir, Mode: 0o755}
		if err := tree.WriteHeader(header); err != nil {
			return err
		}
	}

	return tree.Close()
}

// A multi-platform ref resolves to the image for the host's own platform,
// the one its imps run.
func readImage(ref string, transport http.RoundTripper) (v1.Image, error) {
	parsed, err := name.ParseReference(ref)
	if err != nil {
		return nil, err
	}

	img, err := remote.Image(parsed,
		remote.WithAuthFromKeychain(authn.DefaultKeychain),
		remote.WithPlatform(v1.Platform{OS: "linux", Architecture: runtime.GOARCH}),
		remote.WithUserAgent("imp-oci-fetch"),
		remote.WithTransport(transport),
		remote.WithRetryPredicate(isTransient),
		remote.WithRetryBackoff(retryBackoff),
	)
	if err != nil {
		return nil, fmt.Errorf("fetch %s: %w", ref, err)
	}

	return img, nil
}

// Five tries, with 1 s, 3 s, 9 s and 27 s between them. A dial that times out
// takes 30 s of its own, so the last try starts about three minutes in, well
// inside the ten minutes that impd gives a builder image fetch.
var retryBackoff = remote.Backoff{Duration: time.Second, Factor: 3, Jitter: 0.1, Steps: 5}

// isTransient says whether a request that failed may work when it is sent
// again. go-containerregistry's own predicate retries only an error that calls
// itself temporary, and a dial that times out calls itself a deadline instead,
// so the first blip on the way to the registry failed the whole fetch. This
// predicate keeps the cases that one retries, and adds a timeout and a failed
// dial.
func isTransient(err error) bool {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}

	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		return true
	}

	var temporary interface{ Temporary() bool }
	if errors.As(err, &temporary) && temporary.Temporary() {
		return true
	}

	return errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, net.ErrClosed)
}
