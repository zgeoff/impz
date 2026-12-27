package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"
	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/feature/files"
	"github.com/zgeoff/impz/agent/internal/proto"
)

type fileStep struct {
	Guest     int
	Request   json.RawMessage
	ZeroBytes *int
	Reply     any
}

type expectedFile struct {
	Guest     int
	Path      string
	Data      *string
	ZeroBytes *int
}

type fileGuest struct {
	dir    string
	server *Server
}

func TestGuestFilesContract(t *testing.T) {
	data, err := os.ReadFile("../contract/testdata/files.json")
	assert.NilError(t, err)

	var cases []struct {
		Title string
		Steps []fileStep
		Files []expectedFile
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	assert.NilError(t, decoder.Decode(&cases))
	assert.Assert(t, len(cases) > 0)
	for _, tc := range cases {
		t.Run(tc.Title, func(t *testing.T) {
			guests := setupFileGuests(t, tc.Steps)
			assert.Assert(t, len(tc.Steps) > 0)
			for i, step := range tc.Steps {
				t.Logf("step %d: %s", i+1, step.Request)
				reply := step.run(t, guests[step.Guest].server)
				assert.DeepEqual(t, reply, step.Reply)
			}
			for _, file := range tc.Files {
				file.check(t, guests[file.Guest].dir)
			}
		})
	}
}

func setupFileGuests(t *testing.T, steps []fileStep) map[int]fileGuest {
	t.Helper()
	guests := make(map[int]fileGuest)
	for _, step := range steps {
		if _, ok := guests[step.Guest]; !ok {
			dir := t.TempDir()
			guests[step.Guest] = fileGuest{dir: dir, server: &Server{Files: files.New(dir)}}
		}
	}
	return guests
}

func (step fileStep) run(t *testing.T, s *Server) any {
	t.Helper()
	var req proto.Request
	assert.NilError(t, protojson.Unmarshal(step.Request, &req))
	assert.Assert(t, req.Op == proto.OpFilesWrite || req.Op == proto.OpFilesRemove)
	if step.ZeroBytes != nil {
		req.Data = make([]byte, *step.ZeroBytes)
	}
	resp := roundTrip(t, s, &req)
	if _, ok := step.Reply.(string); ok {
		return errorCode(t, resp)
	}
	var reply any
	assert.NilError(t, json.Unmarshal(resp, &reply))
	return reply
}

func (file expectedFile) check(t *testing.T, dir string) {
	t.Helper()
	assert.Assert(t, dir != "")
	assert.Assert(t, filepath.IsLocal(file.Path))
	content, err := os.ReadFile(filepath.Join(dir, file.Path))
	if file.ZeroBytes != nil {
		assert.NilError(t, err)
		assert.Equal(t, len(content), *file.ZeroBytes)
		assert.Assert(t, bytes.Equal(content, make([]byte, *file.ZeroBytes)))
		return
	}
	if file.Data == nil {
		assert.ErrorIs(t, err, os.ErrNotExist)
		return
	}
	assert.NilError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString(content), *file.Data, "guest %d file %s", file.Guest, file.Path)
}
