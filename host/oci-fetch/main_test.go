package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"
	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/registry"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/empty"
	"github.com/google/go-containerregistry/pkg/v1/mutate"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/tarball"
	"gotest.tools/v3/assert"
)

type entry struct {
	name     string
	typeflag byte
	body     string
	linkname string
}

func startRegistry(t *testing.T) string {
	t.Helper()
	server := httptest.NewServer(registry.New(registry.Logger(log.New(io.Discard, "", 0))))
	t.Cleanup(server.Close)
	return strings.TrimPrefix(server.URL, "http://")
}

func buildLayer(t *testing.T, entries []entry) v1.Layer {
	t.Helper()
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for _, item := range entries {
		header := &tar.Header{Name: item.name, Typeflag: item.typeflag, Linkname: item.linkname, Mode: 0o644, Size: int64(len(item.body))}
		if item.typeflag == tar.TypeDir {
			header.Mode = 0o755
		}
		assert.NilError(t, writer.WriteHeader(header))
		_, err := writer.Write([]byte(item.body))
		assert.NilError(t, err)
	}
	assert.NilError(t, writer.Close())
	layer, err := tarball.LayerFromOpener(func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(buffer.Bytes())), nil
	})
	assert.NilError(t, err)
	return layer
}

func buildImage(t *testing.T, env []string, layers ...v1.Layer) v1.Image {
	t.Helper()
	img, err := mutate.AppendLayers(empty.Image, layers...)
	assert.NilError(t, err)
	img, err = mutate.Config(img, v1.Config{Env: env})
	assert.NilError(t, err)
	return img
}

func pushImage(t *testing.T, host string, img v1.Image) string {
	t.Helper()
	digest, err := img.Digest()
	assert.NilError(t, err)
	ref, err := name.ParseReference(host + "/builder@" + digest.String())
	assert.NilError(t, err)
	assert.NilError(t, remote.Write(ref, img))
	return ref.String()
}

func readTree(t *testing.T, archive []byte) map[string]string {
	t.Helper()
	tree := map[string]string{}
	reader := tar.NewReader(bytes.NewReader(archive))
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return tree
		}
		assert.NilError(t, err)
		body, err := io.ReadAll(reader)
		assert.NilError(t, err)
		_, isListed := tree[header.Name]
		assert.Assert(t, !isListed, "%s is in the export twice", header.Name)
		tree[header.Name] = string(body)
	}
}

// readEntries lists the archive's entries in their order.
func readEntries(t *testing.T, archive []byte) []entry {
	t.Helper()
	var entries []entry
	reader := tar.NewReader(bytes.NewReader(archive))
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return entries
		}
		assert.NilError(t, err)
		body, err := io.ReadAll(reader)
		assert.NilError(t, err)
		entries = append(entries, entry{name: header.Name, typeflag: header.Typeflag, body: string(body), linkname: header.Linkname})
	}
}

func TestExportWritesTheFlattenedTreeWithoutWhiteouts(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "dev/", typeflag: tar.TypeDir},
			{name: "srv/", typeflag: tar.TypeDir},
			{name: "srv/gone", typeflag: tar.TypeReg, body: "old\n"},
			{name: "srv/kept", typeflag: tar.TypeReg, body: "kept\n"},
		}),
		buildLayer(t, []entry{
			{name: "srv/.wh.gone", typeflag: tar.TypeReg},
			{name: "srv/kept", typeflag: tar.TypeReg, body: "replaced\n"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
		"dev":      "",
		"srv":      "",
		"srv/kept": "replaced\n",
		"proc":     "",
		"sys":      "",
	})
}

func TestConfigPrintsTheImageDigestAndItsRuntimeConfig(t *testing.T) {
	host := startRegistry(t)
	img := buildImage(t, []string{"PATH=/usr/bin"}, buildLayer(t, []entry{{name: "srv/", typeflag: tar.TypeDir}}))
	ref := pushImage(t, host, img)
	digest, err := img.Digest()
	assert.NilError(t, err)
	var out bytes.Buffer

	assert.NilError(t, run([]string{"config", ref}, &out))

	var printed struct {
		Digest string
		Config struct{ Env []string }
	}
	assert.NilError(t, json.Unmarshal(out.Bytes(), &printed))
	assert.Equal(t, printed.Digest, digest.String())
	assert.DeepEqual(t, printed.Config.Env, []string{"PATH=/usr/bin"})
}

func TestConfigOfAMultiPlatformRefPrintsThePlatformManifestDigestAndArchitecture(t *testing.T) {
	host := startRegistry(t)
	layer := buildLayer(t, []entry{{name: "own", typeflag: tar.TypeReg, body: "own\n"}})
	other := withArchitecture(t, buildImage(t, nil, layer), "not-"+runtime.GOARCH)
	own := withArchitecture(t, buildImage(t, nil, layer), runtime.GOARCH)
	index := mutate.AppendManifests(empty.Index,
		mutate.IndexAddendum{Add: other, Descriptor: v1.Descriptor{Platform: &v1.Platform{OS: "linux", Architecture: "not-" + runtime.GOARCH}}},
		mutate.IndexAddendum{Add: own, Descriptor: v1.Descriptor{Platform: &v1.Platform{OS: "linux", Architecture: runtime.GOARCH}}},
	)
	indexDigest, err := index.Digest()
	assert.NilError(t, err)
	ref, err := name.ParseReference(host + "/builder@" + indexDigest.String())
	assert.NilError(t, err)
	assert.NilError(t, remote.WriteIndex(ref, index))
	ownDigest, err := own.Digest()
	assert.NilError(t, err)
	var out bytes.Buffer

	assert.NilError(t, run([]string{"config", ref.String()}, &out))

	var printed struct{ Digest, Architecture string }
	assert.NilError(t, json.Unmarshal(out.Bytes(), &printed))
	assert.Equal(t, printed.Digest, ownDigest.String())
	assert.Equal(t, printed.Architecture, runtime.GOARCH)
}

func withArchitecture(t *testing.T, img v1.Image, architecture string) v1.Image {
	t.Helper()
	file, err := img.ConfigFile()
	assert.NilError(t, err)
	file.Architecture = architecture
	img, err = mutate.ConfigFile(img, file)
	assert.NilError(t, err)
	return img
}

func TestExportPicksTheHostPlatformFromAMultiPlatformRef(t *testing.T) {
	host := startRegistry(t)
	own := buildImage(t, nil, buildLayer(t, []entry{{name: "own", typeflag: tar.TypeReg, body: "own\n"}}))
	other := buildImage(t, nil, buildLayer(t, []entry{{name: "other", typeflag: tar.TypeReg, body: "other\n"}}))
	index := mutate.AppendManifests(empty.Index,
		mutate.IndexAddendum{Add: other, Descriptor: v1.Descriptor{Platform: &v1.Platform{OS: "linux", Architecture: "not-" + runtime.GOARCH}}},
		mutate.IndexAddendum{Add: own, Descriptor: v1.Descriptor{Platform: &v1.Platform{OS: "linux", Architecture: runtime.GOARCH}}},
	)
	digest, err := index.Digest()
	assert.NilError(t, err)
	ref, err := name.ParseReference(host + "/builder@" + digest.String())
	assert.NilError(t, err)
	assert.NilError(t, remote.WriteIndex(ref, index))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref.String()}, &out))

	assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
		"own":  "own\n",
		"dev":  "",
		"proc": "",
		"sys":  "",
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// timeoutOnceTransport fails the first dial after the registry answers its
// ping with the i/o timeout of a dial that never reaches the registry, then
// dials as usual. The ping falls back from https to http on its own, so only a
// dial after it shows whether a request retries. Each request dials afresh,
// and none goes through a proxy that the shell sets.
func timeoutOnceTransport(t *testing.T) (http.RoundTripper, *atomic.Int32) {
	t.Helper()
	armed := &atomic.Bool{}
	timedOut := &atomic.Int32{}
	base := remote.DefaultTransport.(*http.Transport).Clone()
	base.Proxy = nil
	base.DisableKeepAlives = true
	base.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if armed.CompareAndSwap(true, false) {
			timedOut.Add(1)
			return (&net.Dialer{Timeout: time.Nanosecond}).DialContext(ctx, network, addr)
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		resp, err := base.RoundTrip(req)
		if err == nil && req.URL.Path == "/v2/" {
			armed.Store(true)
		}
		return resp, err
	})
	return transport, timedOut
}

func TestConfigRetriesADialThatTimesOut(t *testing.T) {
	host := startRegistry(t)
	img := buildImage(t, []string{"PATH=/usr/bin"}, buildLayer(t, []entry{{name: "srv/", typeflag: tar.TypeDir}}))
	ref := pushImage(t, host, img)
	digest, err := img.Digest()
	assert.NilError(t, err)
	transport, timedOut := timeoutOnceTransport(t)
	var out bytes.Buffer

	err = runWith([]string{"config", ref}, transport, &out)

	var printed struct{ Digest string }
	assert.NilError(t, err)
	assert.NilError(t, json.Unmarshal(out.Bytes(), &printed))
	assert.Equal(t, printed.Digest, digest.String())
	assert.Equal(t, timedOut.Load(), int32(1))
}

func TestConfigOfAHostThatDNSSaysDoesNotExistFailsWithoutARetry(t *testing.T) {
	dials := &atomic.Int32{}
	transport := remote.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(_ context.Context, network, addr string) (net.Conn, error) {
		dials.Add(1)
		return nil, &net.OpError{Op: "dial", Net: network, Err: &net.DNSError{Err: "no such host", Name: addr, IsNotFound: true}}
	}
	var out bytes.Buffer

	err := runWith([]string{"config", "registry.invalid/builder@sha256:" + strings.Repeat("a", 64)}, transport, &out)

	assert.ErrorContains(t, err, "no such host")
	assert.Equal(t, dials.Load(), int32(1))
}

func TestFetchOfAnImageTheRegistryLacksFails(t *testing.T) {
	host := startRegistry(t)
	var stdout, stderr bytes.Buffer

	code := runMain([]string{"config", host + "/builder@sha256:" + strings.Repeat("a", 64)}, &stdout, &stderr)

	assert.Equal(t, code, 1)
	assert.Assert(t, strings.HasPrefix(stderr.String(), "oci-fetch: fetch "+host+"/builder@sha256:"), stderr.String())
}

func TestACommandLineTheCommandsDoNotAcceptExitsWithAUsageError(t *testing.T) {
	for _, tc := range []struct {
		name   string
		args   []string
		reason string
	}{
		{name: "no command", args: nil, reason: "no command"},
		{name: "an unknown command", args: []string{"pull", "alpine"}, reason: `unknown command "pull"`},
		{name: "a missing ref", args: []string{"export"}, reason: "export takes one image ref"},
		{name: "a second ref", args: []string{"config", "alpine", "busybox"}, reason: "config takes one image ref"},
		{name: "an unknown flag", args: []string{"export", "-insecure", "alpine"}, reason: "export: flag provided but not defined: -insecure"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer

			code := runMain(tc.args, &stdout, &stderr)

			assert.Equal(t, code, 2)
			assert.Equal(t, stderr.String(), "oci-fetch: "+tc.reason+"\nusage: oci-fetch config REF\n       oci-fetch export REF\n")
			assert.Equal(t, stdout.String(), "")
		})
	}
}

func TestExportKeepsALowerLinkToAFileAnUpperLayerReplaced(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
			{name: "b", typeflag: tar.TypeLink, linkname: "a"},
		}),
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		{name: "b", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestExportKeepsALowerLinkToAFileAnUpperLayerDeleted(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
			{name: "b", typeflag: tar.TypeLink, linkname: "a"},
		}),
		buildLayer(t, []entry{
			{name: ".wh.a", typeflag: tar.TypeReg},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "b", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestExportLinksTheOtherLowerLinksToTheFirstOneThatKeepsTheFile(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
			{name: "b", typeflag: tar.TypeLink, linkname: "a"},
			{name: "c", typeflag: tar.TypeLink, linkname: "./b"},
		}),
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		{name: "b", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "c", typeflag: tar.TypeLink, linkname: "b"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestExportKeepsAMiddleLinkToALowerFileAnUpperLayerReplaced(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		}),
		buildLayer(t, []entry{
			{name: "c", typeflag: tar.TypeLink, linkname: "a"},
		}),
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "a", typeflag: tar.TypeReg, body: "upper\n"},
		{name: "c", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestExportWritesAnUpperLinkAfterItsLowerTarget(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		}),
		buildLayer(t, []entry{
			{name: "c", typeflag: tar.TypeLink, linkname: "a"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "c", typeflag: tar.TypeLink, linkname: "a"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestGNUTarExtractsAnUpperLinkToALowerFile(t *testing.T) {
	tarPath, err := exec.LookPath("tar")
	if err != nil {
		t.Skip("tar is not installed")
	}
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		}),
		buildLayer(t, []entry{
			{name: "c", typeflag: tar.TypeLink, linkname: "a"},
		}),
	))
	var out bytes.Buffer
	assert.NilError(t, run([]string{"export", ref}, &out))
	dir := t.TempDir()
	extract := exec.Command(tarPath, "-xf", "-", "-C", dir)
	extract.Stdin = &out

	output, err := extract.CombinedOutput()

	assert.NilError(t, err, string(output))
	body, err := os.ReadFile(filepath.Join(dir, "c"))
	assert.NilError(t, err)
	assert.Equal(t, string(body), "lower\n")
}

func TestExportOfAnImageWithACorruptLowerLayerFails(t *testing.T) {
	handler := registry.New(registry.Logger(log.New(io.Discard, "", 0)))
	pushServer := httptest.NewServer(handler)
	t.Cleanup(pushServer.Close)
	lower := buildLayer(t, []entry{{name: "lower", typeflag: tar.TypeReg, body: "lower\n"}})
	upper := buildLayer(t, []entry{{name: "upper", typeflag: tar.TypeReg, body: "upper\n"}})
	img := buildImage(t, nil, lower, upper)
	pushImage(t, strings.TrimPrefix(pushServer.URL, "http://"), img)
	imageDigest, err := img.Digest()
	assert.NilError(t, err)
	digest, err := lower.Digest()
	assert.NilError(t, err)
	// The upper layer exports before the lower layer's blob fails to verify.
	corruptServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/blobs/"+digest.String()) {
			_, _ = w.Write([]byte("not the layer"))
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(corruptServer.Close)
	var out bytes.Buffer

	err = run([]string{"export", strings.TrimPrefix(corruptServer.URL, "http://") + "/builder@" + imageDigest.String()}, &out)

	assert.ErrorContains(t, err, "layer 0: ")
}

func TestExportWritesALinkToALowerLayersLinkAfterThatLink(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		}),
		buildLayer(t, []entry{
			{name: "b", typeflag: tar.TypeLink, linkname: "a"},
		}),
		buildLayer(t, []entry{
			{name: "c", typeflag: tar.TypeLink, linkname: "b"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "a", typeflag: tar.TypeReg, body: "lower\n"},
		{name: "b", typeflag: tar.TypeLink, linkname: "a"},
		{name: "c", typeflag: tar.TypeLink, linkname: "b"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestGNUTarExtractsAChainOfLinks(t *testing.T) {
	tarPath, err := exec.LookPath("tar")
	if err != nil {
		t.Skip("tar is not installed")
	}
	for _, tc := range []struct {
		name   string
		layers [][]entry
	}{
		{
			name: "one link per layer",
			layers: [][]entry{
				{{name: "a", typeflag: tar.TypeReg, body: "lower\n"}},
				{{name: "b", typeflag: tar.TypeLink, linkname: "a"}},
				{{name: "c", typeflag: tar.TypeLink, linkname: "b"}},
			},
		},
		{
			name: "both links in one upper layer",
			layers: [][]entry{
				{{name: "a", typeflag: tar.TypeReg, body: "lower\n"}},
				{
					{name: "b", typeflag: tar.TypeLink, linkname: "a"},
					{name: "c", typeflag: tar.TypeLink, linkname: "b"},
				},
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := startRegistry(t)
			var layers []v1.Layer
			for _, entries := range tc.layers {
				layers = append(layers, buildLayer(t, entries))
			}
			ref := pushImage(t, host, buildImage(t, nil, layers...))
			var out bytes.Buffer
			assert.NilError(t, run([]string{"export", ref}, &out))
			dir := t.TempDir()
			extract := exec.Command(tarPath, "-xf", "-", "-C", dir)
			extract.Stdin = &out

			output, err := extract.CombinedOutput()

			assert.NilError(t, err, string(output))
			body, err := os.ReadFile(filepath.Join(dir, "c"))
			assert.NilError(t, err)
			assert.Equal(t, string(body), "lower\n")
		})
	}
}

func TestExportKeepsAFileThatReplacesItsOwnLayersWhiteout(t *testing.T) {
	for _, tc := range []struct {
		name  string
		upper []entry
	}{
		{
			name: "whiteout first",
			upper: []entry{
				{name: ".wh.foo", typeflag: tar.TypeReg},
				{name: "foo", typeflag: tar.TypeReg, body: "new\n"},
			},
		},
		{
			name: "whiteout last",
			upper: []entry{
				{name: "foo", typeflag: tar.TypeReg, body: "new\n"},
				{name: ".wh.foo", typeflag: tar.TypeReg},
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := startRegistry(t)
			ref := pushImage(t, host, buildImage(t, nil,
				buildLayer(t, []entry{
					{name: "foo", typeflag: tar.TypeReg, body: "old\n"},
				}),
				buildLayer(t, tc.upper),
			))
			var out bytes.Buffer

			assert.NilError(t, run([]string{"export", ref}, &out))

			assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
				"foo":  "new\n",
				"dev":  "",
				"proc": "",
				"sys":  "",
			})
		})
	}
}

func TestExportKeepsADirectoryThatReplacesItsOwnLayersWhiteoutAndHidesTheLowerChildren(t *testing.T) {
	for _, tc := range []struct {
		name  string
		upper []entry
	}{
		{
			name: "whiteout first",
			upper: []entry{
				{name: ".wh.foo", typeflag: tar.TypeReg},
				{name: "foo/", typeflag: tar.TypeDir},
				{name: "foo/new", typeflag: tar.TypeReg, body: "new\n"},
			},
		},
		{
			name: "whiteout between the directory and its child",
			upper: []entry{
				{name: "foo/", typeflag: tar.TypeDir},
				{name: ".wh.foo", typeflag: tar.TypeReg},
				{name: "foo/new", typeflag: tar.TypeReg, body: "new\n"},
			},
		},
		{
			name: "whiteout last",
			upper: []entry{
				{name: "foo/", typeflag: tar.TypeDir},
				{name: "foo/new", typeflag: tar.TypeReg, body: "new\n"},
				{name: ".wh.foo", typeflag: tar.TypeReg},
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := startRegistry(t)
			ref := pushImage(t, host, buildImage(t, nil,
				buildLayer(t, []entry{
					{name: "foo/", typeflag: tar.TypeDir},
					{name: "foo/old", typeflag: tar.TypeReg, body: "old\n"},
				}),
				buildLayer(t, tc.upper),
			))
			var out bytes.Buffer

			assert.NilError(t, run([]string{"export", ref}, &out))

			assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
				"foo":     "",
				"foo/new": "new\n",
				"dev":     "",
				"proc":    "",
				"sys":     "",
			})
		})
	}
}

func TestExportHidesALowerDirectoryAndItsChildrenUnderAnUpperWhiteout(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "foo/", typeflag: tar.TypeDir},
			{name: "foo/old", typeflag: tar.TypeReg, body: "old\n"},
		}),
		buildLayer(t, []entry{
			{name: ".wh.foo", typeflag: tar.TypeReg},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
		"dev":  "",
		"proc": "",
		"sys":  "",
	})
}

func TestExportKeepsASymlinkToANameThatStartsWithTwoDots(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "..data/", typeflag: tar.TypeDir},
			{name: "current", typeflag: tar.TypeSymlink, linkname: "..data"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readEntries(t, out.Bytes()), []entry{
		{name: "..data", typeflag: tar.TypeDir},
		{name: "current", typeflag: tar.TypeSymlink, linkname: "..data"},
		{name: "dev", typeflag: tar.TypeDir},
		{name: "proc", typeflag: tar.TypeDir},
		{name: "sys", typeflag: tar.TypeDir},
	}, cmp.AllowUnexported(entry{}))
}

func TestExportDropsASymlinkThatLeavesTheTree(t *testing.T) {
	for _, tc := range []struct {
		name     string
		linkname string
	}{
		{name: "the root's parent", linkname: "../.."},
		{name: "a name beside the root", linkname: "../../outside"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host := startRegistry(t)
			ref := pushImage(t, host, buildImage(t, nil,
				buildLayer(t, []entry{
					{name: "srv/", typeflag: tar.TypeDir},
					{name: "srv/escape", typeflag: tar.TypeSymlink, linkname: tc.linkname},
				}),
			))
			var out bytes.Buffer

			assert.NilError(t, run([]string{"export", ref}, &out))

			assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
				"srv":  "",
				"dev":  "",
				"proc": "",
				"sys":  "",
			})
		})
	}
}

func TestExportOfAnEntryThatLeavesTheTreeFails(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{{name: "../outside", typeflag: tar.TypeReg, body: "outside\n"}}),
	))
	var out bytes.Buffer

	err := run([]string{"export", ref}, &out)

	assert.ErrorContains(t, err, `unsafe tar path "../outside"`)
}

func TestExportKeepsAnOpaqueDirectorysOwnChildrenAndHidesTheLowerOnes(t *testing.T) {
	host := startRegistry(t)
	ref := pushImage(t, host, buildImage(t, nil,
		buildLayer(t, []entry{
			{name: "srv/", typeflag: tar.TypeDir},
			{name: "srv/old", typeflag: tar.TypeReg, body: "old\n"},
		}),
		buildLayer(t, []entry{
			{name: "srv/", typeflag: tar.TypeDir},
			{name: "srv/.wh..wh..opq", typeflag: tar.TypeReg},
			{name: "srv/new", typeflag: tar.TypeReg, body: "new\n"},
		}),
	))
	var out bytes.Buffer

	assert.NilError(t, run([]string{"export", ref}, &out))

	assert.DeepEqual(t, readTree(t, out.Bytes()), map[string]string{
		"srv":     "",
		"srv/new": "new\n",
		"dev":     "",
		"proc":    "",
		"sys":     "",
	})
}
