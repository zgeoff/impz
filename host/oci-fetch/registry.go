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
	"strconv"
	"strings"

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

var errMissing = errors.New("not found")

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
		Client:     retry.DefaultClient,
		Cache:      auth.NewCache(),
		Credential: credentials.Credential(store),
		Header:     map[string][]string{"User-Agent": {"imp-oci-fetch"}},
	}
	return repo, nil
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

	var found bool
	if isManifestMediaType(args[2]) {
		found, err = repo.Manifests().Exists(context.Background(), desc)
	} else {
		found, err = repo.Blobs().Exists(context.Background(), desc)
	}
	if err != nil {
		return fmt.Errorf("check %s: %w", value, err)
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

	if isManifestMediaType(args[3]) {
		err = repo.Manifests().Push(context.Background(), desc, io.LimitReader(in, size))
	} else {
		err = repo.Blobs().Push(context.Background(), desc, io.LimitReader(in, size))
	}
	if err != nil {
		return fmt.Errorf("push %s: %w", value, err)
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

	var body io.ReadCloser
	if isManifestMediaType(args[2]) {
		_, body, err = repo.Manifests().FetchReference(context.Background(), value.String())
	} else {
		_, body, err = repo.Blobs().FetchReference(context.Background(), value.String())
	}
	if errors.Is(err, errdef.ErrNotFound) {
		return fmt.Errorf("%s: %w", value, errMissing)
	}
	if err != nil {
		return fmt.Errorf("fetch %s: %w", value, err)
	}
	defer body.Close()

	if _, err := io.Copy(out, body); err != nil {
		return fmt.Errorf("read %s: %w", value, err)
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
	content, err := io.ReadAll(io.LimitReader(in, maxIndexBytes+1))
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
	if err := repo.Manifests().PushReference(context.Background(), desc, bytes.NewReader(content), args[1]); err != nil {
		return fmt.Errorf("push index %s: %w", args[1], err)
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
	_, body, err := repo.Manifests().FetchReference(context.Background(), args[1])
	if errors.Is(err, errdef.ErrNotFound) {
		return fmt.Errorf("index %s: %w", args[1], errMissing)
	}
	if err != nil {
		return fmt.Errorf("fetch index %s: %w", args[1], err)
	}
	defer body.Close()

	content, err := io.ReadAll(io.LimitReader(body, maxIndexBytes+1))
	if err != nil {
		return fmt.Errorf("read index %s: %w", args[1], err)
	}
	if len(content) > maxIndexBytes {
		return fmt.Errorf("index %s is over %d bytes", args[1], maxIndexBytes)
	}
	_, err = out.Write(content)
	return err
}
