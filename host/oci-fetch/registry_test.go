package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/go-containerregistry/pkg/registry"
	"github.com/opencontainers/go-digest"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"gotest.tools/v3/assert"
)

func sha256Of(content []byte) string {
	sum := sha256.Sum256(content)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func runRegistry(args []string, stdin []byte) (code int, stdout, stderr string) {
	var out, errOut bytes.Buffer
	code = runMain(args, bytes.NewReader(stdin), &out, &errOut)
	return code, out.String(), errOut.String()
}

const blobType = "application/vnd.impz.part.disk.v1"

func TestABlobPutThenGetReturnsTheSameBytes(t *testing.T) {
	host := startRegistry(t)
	repository := host + "/impz/artifacts"
	content := []byte("the bytes of a part")
	digest := sha256Of(content)

	code, _, stderr := runRegistry([]string{"blob-has", repository, digest, blobType}, nil)
	assert.Equal(t, code, 3, stderr)

	code, _, stderr = runRegistry([]string{"blob-put", repository, digest, "19", blobType}, content)
	assert.Equal(t, code, 0, stderr)

	code, _, stderr = runRegistry([]string{"blob-has", repository, digest, blobType}, nil)
	assert.Equal(t, code, 0, stderr)

	code, stdout, stderr := runRegistry([]string{"blob-get", repository, digest, blobType}, nil)
	assert.Equal(t, code, 0, stderr)
	assert.Equal(t, stdout, string(content))
}

func TestABlobGetOfAMissingBlobExitsWithMissing(t *testing.T) {
	host := startRegistry(t)

	code, stdout, stderr := runRegistry([]string{"blob-get", host + "/impz/artifacts", sha256Of([]byte("x")), blobType}, nil)

	assert.Equal(t, code, 3)
	assert.Equal(t, stdout, "")
	assert.Assert(t, strings.Contains(stderr, "not found"), stderr)
}

func TestABlobPutWhoseBytesDoNotMatchItsDigestFails(t *testing.T) {
	host := startRegistry(t)
	repository := host + "/impz/artifacts"

	code, _, _ := runRegistry([]string{"blob-put", repository, sha256Of([]byte("expected")), "8", blobType}, []byte("tampered"))
	assert.Equal(t, code, 1)

	code, _, _ = runRegistry([]string{"blob-has", repository, sha256Of([]byte("expected")), blobType}, nil)
	assert.Equal(t, code, 3)
}

func TestAManifestPutAsABlobOfItsMediaTypeIsReadBackAsAManifest(t *testing.T) {
	host := startRegistry(t)
	repository := host + "/impz/artifacts"

	config := []byte("{}")
	configDigest := sha256Of(config)
	manifest, err := json.Marshal(ocispec.Manifest{
		MediaType: ocispec.MediaTypeImageManifest,
		Config:    ocispec.Descriptor{MediaType: "application/vnd.impz.artifact.config.v1+json", Digest: digestOf(t, configDigest), Size: 2},
		Layers:    []ocispec.Descriptor{},
	})
	assert.NilError(t, err)
	manifestDigest := sha256Of(manifest)

	code, _, stderr := runRegistry([]string{"blob-put", repository, configDigest, "2", "application/vnd.impz.artifact.config.v1+json"}, config)
	assert.Equal(t, code, 0, stderr)

	size := itoa(len(manifest))
	code, _, stderr = runRegistry([]string{"blob-put", repository, manifestDigest, size, ocispec.MediaTypeImageManifest}, manifest)
	assert.Equal(t, code, 0, stderr)

	code, stdout, stderr := runRegistry([]string{"blob-get", repository, manifestDigest, ocispec.MediaTypeImageManifest}, nil)
	assert.Equal(t, code, 0, stderr)
	assert.Equal(t, stdout, string(manifest))
}

func TestAnIndexPutThenGetReturnsTheSameBytesAndAMissingTagExitsWithMissing(t *testing.T) {
	host := startRegistry(t)
	repository := host + "/impz/artifacts"
	index := []byte(`{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}`)

	code, _, _ := runRegistry([]string{"index-get", repository, "move-1"}, nil)
	assert.Equal(t, code, 3)

	code, _, stderr := runRegistry([]string{"index-put", repository, "move-1"}, index)
	assert.Equal(t, code, 0, stderr)

	code, stdout, stderr := runRegistry([]string{"index-get", repository, "move-1"}, nil)
	assert.Equal(t, code, 0, stderr)
	assert.Equal(t, stdout, string(index))
}

func TestARegistryCommandLineTheCommandsDoNotAcceptExitsWithAUsageError(t *testing.T) {
	for _, tc := range []struct {
		name   string
		args   []string
		reason string
	}{
		{name: "a missing digest", args: []string{"blob-has", "localhost:5000/a"}, reason: "blob-has takes a repository, a digest and a media type"},
		{name: "a repository with a tag", args: []string{"index-get", "localhost:5000/a:v1", "t"}, reason: `repository "localhost:5000/a:v1" has a tag or a digest`},
		{name: "a digest of another algorithm", args: []string{"blob-has", "localhost:5000/a", "sha512:" + strings.Repeat("a", 128), blobType}, reason: `digest "sha512:` + strings.Repeat("a", 128) + `" is not sha256`},
		{name: "a size that is not a count", args: []string{"blob-put", "localhost:5000/a", sha256Of(nil), "many", blobType}, reason: `size "many" is not a byte count`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, stdout, stderr := runRegistry(tc.args, nil)

			assert.Equal(t, code, 2)
			assert.Equal(t, stdout, "")
			assert.Assert(t, strings.HasPrefix(stderr, "oci-fetch: "+tc.reason+"\n"), stderr)
		})
	}
}

func TestOnlyALoopbackHostSpeaksPlainHTTP(t *testing.T) {
	for host, want := range map[string]bool{
		"localhost":         true,
		"localhost:5000":    true,
		"127.0.0.1:5000":    true,
		"[::1]:5000":        true,
		"registry.example":  false,
		"10.0.0.5:5000":     false,
		"localhost.evil.io": false,
	} {
		assert.Equal(t, isLoopbackHost(host), want, host)
	}
}

func TestABasicAuthRegistryTakesItsCredentialsFromTheDockerConfig(t *testing.T) {
	host, requests := startAuthRegistry(t, "agent", "secret")
	repository := host + "/impz/artifacts"
	digest := sha256Of([]byte("x"))

	code, _, _ := runRegistry([]string{"blob-has", repository, digest, blobType}, nil)
	assert.Equal(t, code, 1)

	dir := t.TempDir()
	auth := base64.StdEncoding.EncodeToString([]byte("agent:" + "secret"))
	assert.NilError(t, os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"auths":{"`+host+`":{"auth":"`+auth+`"}}}`), 0o600))
	t.Setenv("DOCKER_CONFIG", dir)

	code, _, stderr := runRegistry([]string{"blob-has", repository, digest, blobType}, nil)
	assert.Equal(t, code, 3, stderr)
	assert.Assert(t, *requests > 0)
}

func itoa(n int) string { return strconv.Itoa(n) }

func digestOf(t *testing.T, value string) digest.Digest {
	t.Helper()
	parsed, err := digest.Parse(value)
	assert.NilError(t, err)
	return parsed
}

// startAuthRegistry fronts the in-memory registry with basic authentication.
func startAuthRegistry(t *testing.T, user, password string) (string, *int) {
	t.Helper()
	inner := registry.New(registry.Logger(log.New(io.Discard, "", 0)))
	count := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != user || p != password {
			w.Header().Set("WWW-Authenticate", `Basic realm="registry"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		count++
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return strings.TrimPrefix(server.URL, "http://"), &count
}

// startStalledRegistry answers every request with `head` bytes of a body that it
// declares longer, then sends nothing more.
func startStalledRegistry(t *testing.T, head string) string {
	t.Helper()
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if head != "" {
			w.Header().Set("Content-Length", "1000")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(head))
			w.(http.Flusher).Flush()
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(release) })
	return strings.TrimPrefix(server.URL, "http://")
}

func TestABlobGetThatStallsMidStreamEndsWithAnErrorWhenNoDataMoves(t *testing.T) {
	t.Setenv("OCI_FETCH_IDLE_TIMEOUT", "300ms")
	host := startStalledRegistry(t, "some bytes")
	started := time.Now()

	code, _, stderr := runRegistry([]string{"blob-get", host + "/impz/artifacts", sha256Of([]byte("x")), blobType}, nil)

	assert.Equal(t, code, 1, stderr)
	assert.Assert(t, strings.Contains(stderr, "no data moved"), stderr)
	assert.Assert(t, time.Since(started) < 10*time.Second)
}

func TestAnIndexGetThatNeverAnswersEndsWithAnErrorWhenNoDataMoves(t *testing.T) {
	t.Setenv("OCI_FETCH_IDLE_TIMEOUT", "300ms")
	host := startStalledRegistry(t, "")
	started := time.Now()

	code, _, stderr := runRegistry([]string{"index-get", host + "/impz/artifacts", "move-1"}, nil)

	assert.Equal(t, code, 1, stderr)
	assert.Assert(t, strings.Contains(stderr, "no data moved"), stderr)
	assert.Assert(t, time.Since(started) < 10*time.Second)
}

func TestARedirectPolicyRefusesPlainHTTPOffLoopbackOnly(t *testing.T) {
	for target, wantRefused := range map[string]bool{
		"http://registry.example/blob":  true,
		"http://10.0.0.5:5000/blob":     true,
		"https://registry.example/blob": false,
		"http://127.0.0.1:5000/blob":    false,
		"http://localhost:5000/blob":    false,
	} {
		req, err := http.NewRequest(http.MethodGet, target, nil)
		assert.NilError(t, err)

		err = refusePlainRedirect(req, nil)

		assert.Equal(t, err != nil, wantRefused, target)
	}
}

func TestABlobGetRedirectedToPlainHTTPOffLoopbackSendsThatEndpointNoRequest(t *testing.T) {
	address := findNonLoopbackAddress()
	if address == "" {
		t.Skip("this host has no address off loopback")
	}

	var received atomic.Int32
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	assert.NilError(t, err)
	target := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		_, _ = w.Write([]byte("leaked"))
	}))
	target.Listener = listener
	target.Start()
	t.Cleanup(target.Close)
	port := listener.Addr().(*net.TCPAddr).Port

	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://"+net.JoinHostPort(address, strconv.Itoa(port))+"/blob", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(front.Close)

	code, stdout, stderr := runRegistry([]string{
		"blob-get", strings.TrimPrefix(front.URL, "http://") + "/impz/artifacts", sha256Of([]byte("x")), blobType,
	}, nil)

	assert.Equal(t, code, 1, stderr)
	assert.Equal(t, stdout, "")
	assert.Assert(t, strings.Contains(stderr, "refusing a redirect to plain HTTP"), stderr)
	assert.Equal(t, received.Load(), int32(0))
}

func findNonLoopbackAddress() string {
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	for _, address := range addresses {
		if network, ok := address.(*net.IPNet); ok && network.IP.To4() != nil && !network.IP.IsLoopback() {
			return network.IP.String()
		}
	}
	return ""
}
