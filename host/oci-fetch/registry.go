package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/opencontainers/go-digest"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"oras.land/oras-go/v2/errdef"
	"oras.land/oras-go/v2/registry/remote"
	"oras.land/oras-go/v2/registry/remote/auth"
	"oras.land/oras-go/v2/registry/remote/credentials"
	"oras.land/oras-go/v2/registry/remote/retry"
)

// exitMissing is the exit code of a blob or an index that the registry lacks.
const exitMissing = 3

// maxIndexBytes bounds an index document, which holds descriptors and
// annotations only.
const maxIndexBytes = 16 << 20

// defaultIdleTimeout ends a command that moves no byte for this long. A registry
// that checks a large upload's digest sends nothing meanwhile, so it is generous.
const defaultIdleTimeout = 5 * time.Minute

// maxRedirects bounds the redirects that one request follows.
const maxRedirects = 10

var errMissing = errors.New("not found")

// readIdleTimeout reads OCI_FETCH_IDLE_TIMEOUT, a Go duration such as 30s.
func readIdleTimeout() time.Duration {
	value, err := time.ParseDuration(os.Getenv("OCI_FETCH_IDLE_TIMEOUT"))
	if err != nil || value <= 0 {
		return defaultIdleTimeout
	}
	return value
}

// watchdog cancels its context when impd ends the command with a signal, or when the
// command moves no byte for the idle timeout, so a stalled registry cannot hold the
// command, and the operation that waits on it, forever.
type watchdog struct {
	idle  time.Duration
	timer *time.Timer
	stop  func()
}

func newWatchdog() (context.Context, *watchdog) {
	ctx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	ctx, cancel := context.WithCancelCause(ctx)
	idle := readIdleTimeout()
	timer := time.AfterFunc(idle, func() {
		cancel(fmt.Errorf("no data moved for %s", idle))
	})
	return ctx, &watchdog{idle: idle, timer: timer, stop: func() {
		timer.Stop()
		cancel(nil)
		stopSignals()
	}}
}

func (w *watchdog) touch() { w.timer.Reset(w.idle) }

type touchReader struct {
	in io.Reader
	w  *watchdog
}

func (r touchReader) Read(p []byte) (int, error) {
	n, err := r.in.Read(p)
	if n > 0 {
		r.w.touch()
	}
	return n, err
}

type touchWriter struct {
	out io.Writer
	w   *watchdog
}

func (r touchWriter) Write(p []byte) (int, error) {
	n, err := r.out.Write(p)
	if n > 0 {
		r.w.touch()
	}
	return n, err
}

// refusePlainRedirect stops a redirect to plain HTTP off loopback: the first request
// chose its scheme by its host, and a redirect must not lower it.
func refusePlainRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxRedirects {
		return fmt.Errorf("stopped after %d redirects", maxRedirects)
	}
	if req.URL.Scheme != "https" && !isLoopbackHost(req.URL.Host) {
		return fmt.Errorf("refusing a redirect to plain HTTP at %s", req.URL.Host)
	}
	return nil
}

type registryCommand func(args []string, in io.Reader, out io.Writer) error

// Each command names the repository as its first argument. impd passes the
// one from its setting, and no request of a caller reaches this argument.
var registryCommands = map[string]registryCommand{
	"blob-has":  blobHas,
	"blob-put":  blobPut,
	"blob-get":  blobGet,
	"index-put": indexPut,
	"index-get": indexGet,
}

// isManifestMediaType is a blob that a registry keeps as a manifest: an
// artifact's manifest, which an index names, is pushed and read as one.
func isManifestMediaType(mediaType string) bool {
	return mediaType == ocispec.MediaTypeImageManifest || mediaType == ocispec.MediaTypeImageIndex
}

// isLoopbackHost reports whether a registry host, with or without a port, is
// the machine's own, the only one that may speak plain HTTP.
func isLoopbackHost(host string) bool {
	name := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		name = h
	}
	name = strings.Trim(name, "[]")
	if name == "localhost" {
		return true
	}
	ip := net.ParseIP(name)
	return ip != nil && ip.IsLoopback()
}

// openRepository reads the Docker config file that DOCKER_CONFIG names, as
// oras-go does, for the repository's credentials.
func openRepository(reference string) (*remote.Repository, error) {
	repo, err := remote.NewRepository(reference)
	if err != nil {
		return nil, &usageError{reason: fmt.Sprintf("repository %q: %v", reference, err)}
	}
	if repo.Reference.Reference != "" {
		return nil, &usageError{reason: fmt.Sprintf("repository %q has a tag or a digest", reference)}
	}
	repo.PlainHTTP = isLoopbackHost(repo.Reference.Registry)

	store, err := credentials.NewStoreFromDocker(credentials.StoreOptions{})
	if err != nil {
		return nil, fmt.Errorf("read the Docker config: %w", err)
	}
	repo.Client = &auth.Client{
		Client:     &http.Client{Transport: retry.NewTransport(nil), CheckRedirect: refusePlainRedirect},
		Cache:      auth.NewCache(),
		Credential: credentials.Credential(store),
		Header:     map[string][]string{"User-Agent": {"imp-oci-fetch"}},
	}
	return repo, nil
}

// stalled names why the watchdog ended a command, in place of a bare "context canceled".
func stalled(ctx context.Context, err error) error {
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return fmt.Errorf("%w: %v", err, cause)
	}
	return err
}

func parseDigest(value string) (digest.Digest, error) {
	parsed, err := digest.Parse(value)
	if err != nil {
		return "", &usageError{reason: fmt.Sprintf("digest %q: %v", value, err)}
	}
	if parsed.Algorithm() != digest.SHA256 {
		return "", &usageError{reason: fmt.Sprintf("digest %q is not sha256", value)}
	}
	return parsed, nil
}

func requireArgs(command string, args []string, shape string, count int) error {
	if len(args) != count {
		return &usageError{reason: fmt.Sprintf("%s takes %s", command, shape)}
	}
	return nil
}

func blobHas(args []string, _ io.Reader, _ io.Writer) error {
	if err := requireArgs("blob-has", args, "a repository, a digest and a media type", 3); err != nil {
		return err
	}
	repo, err := openRepository(args[0])
	if err != nil {
		return err
	}
	value, err := parseDigest(args[1])
	if err != nil {
		return err
	}
	desc := ocispec.Descriptor{MediaType: args[2], Digest: value}

	ctx, dog := newWatchdog()
	defer dog.stop()

	var found bool
	if isManifestMediaType(args[2]) {
		found, err = repo.Manifests().Exists(ctx, desc)
	} else {
		found, err = repo.Blobs().Exists(ctx, desc)
	}
	if err != nil {
		return fmt.Errorf("check %s: %w", value, stalled(ctx, err))
	}
	if !found {
		return fmt.Errorf("%s: %w", value, errMissing)
	}
	return nil
}

// blobPut streams stdin to the registry, which checks the digest and the size.
func blobPut(args []string, in io.Reader, _ io.Writer) error {
	if err := requireArgs("blob-put", args, "a repository, a digest, a size and a media type", 4); err != nil {
		return err
	}
	repo, err := openRepository(args[0])
	if err != nil {
		return err
	}
	value, err := parseDigest(args[1])
	if err != nil {
		return err
	}
	size, err := strconv.ParseInt(args[2], 10, 64)
	if err != nil || size < 0 {
		return &usageError{reason: fmt.Sprintf("size %q is not a byte count", args[2])}
	}
	desc := ocispec.Descriptor{MediaType: args[3], Digest: value, Size: size}

	ctx, dog := newWatchdog()
	defer dog.stop()

	body := io.LimitReader(touchReader{in: in, w: dog}, size)
	if isManifestMediaType(args[3]) {
		err = repo.Manifests().Push(ctx, desc, body)
	} else {
		err = repo.Blobs().Push(ctx, desc, body)
	}
	if err != nil {
		return fmt.Errorf("push %s: %w", value, stalled(ctx, err))
	}
	return nil
}

func blobGet(args []string, _ io.Reader, out io.Writer) error {
	if err := requireArgs("blob-get", args, "a repository, a digest and a media type", 3); err != nil {
		return err
	}
	repo, err := openRepository(args[0])
	if err != nil {
		return err
	}
	value, err := parseDigest(args[1])
	if err != nil {
		return err
	}

	ctx, dog := newWatchdog()
	defer dog.stop()

	var body io.ReadCloser
	if isManifestMediaType(args[2]) {
		_, body, err = repo.Manifests().FetchReference(ctx, value.String())
	} else {
		_, body, err = repo.Blobs().FetchReference(ctx, value.String())
	}
	if errors.Is(err, errdef.ErrNotFound) {
		return fmt.Errorf("%s: %w", value, errMissing)
	}
	if err != nil {
		return fmt.Errorf("fetch %s: %w", value, stalled(ctx, err))
	}
	defer body.Close()

	if _, err := io.Copy(touchWriter{out: out, w: dog}, touchReader{in: body, w: dog}); err != nil {
		return fmt.Errorf("read %s: %w", value, stalled(ctx, err))
	}
	return nil
}

func indexPut(args []string, in io.Reader, _ io.Writer) error {
	if err := requireArgs("index-put", args, "a repository and a tag", 2); err != nil {
		return err
	}
	repo, err := openRepository(args[0])
	if err != nil {
		return err
	}
	ctx, dog := newWatchdog()
	defer dog.stop()

	content, err := io.ReadAll(io.LimitReader(touchReader{in: in, w: dog}, maxIndexBytes+1))
	if err != nil {
		return fmt.Errorf("read the index: %w", err)
	}
	if len(content) > maxIndexBytes {
		return fmt.Errorf("the index is over %d bytes", maxIndexBytes)
	}
	sum := sha256.Sum256(content)
	desc := ocispec.Descriptor{
		MediaType: ocispec.MediaTypeImageIndex,
		Digest:    digest.Digest("sha256:" + hex.EncodeToString(sum[:])),
		Size:      int64(len(content)),
	}
	if err := repo.Manifests().PushReference(ctx, desc, bytes.NewReader(content), args[1]); err != nil {
		return fmt.Errorf("push index %s: %w", args[1], stalled(ctx, err))
	}
	return nil
}

func indexGet(args []string, _ io.Reader, out io.Writer) error {
	if err := requireArgs("index-get", args, "a repository and a tag", 2); err != nil {
		return err
	}
	repo, err := openRepository(args[0])
	if err != nil {
		return err
	}
	ctx, dog := newWatchdog()
	defer dog.stop()

	_, body, err := repo.Manifests().FetchReference(ctx, args[1])
	if errors.Is(err, errdef.ErrNotFound) {
		return fmt.Errorf("index %s: %w", args[1], errMissing)
	}
	if err != nil {
		return fmt.Errorf("fetch index %s: %w", args[1], stalled(ctx, err))
	}
	defer body.Close()

	content, err := io.ReadAll(io.LimitReader(touchReader{in: body, w: dog}, maxIndexBytes+1))
	if err != nil {
		return fmt.Errorf("read index %s: %w", args[1], stalled(ctx, err))
	}
	if len(content) > maxIndexBytes {
		return fmt.Errorf("index %s is over %d bytes", args[1], maxIndexBytes)
	}
	_, err = out.Write(content)
	return err
}
