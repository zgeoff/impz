package server

import (
	"encoding/json"
	"os"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"
	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/feature/services"
	"github.com/zgeoff/impz/agent/internal/host/fsroot"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/host/proc"
	"github.com/zgeoff/impz/agent/internal/proto"
)

func TestServicesOpsReplyWithTheSupervisorsErrorCode(t *testing.T) {
	data, err := os.ReadFile("../contract/testdata/service-errors.json")
	assert.NilError(t, err)
	var cases []struct {
		Request json.RawMessage
		Code    string
	}
	assert.NilError(t, json.Unmarshal(data, &cases))
	assert.Assert(t, len(cases) > 0)
	for _, tc := range cases {
		t.Run(string(tc.Request), func(t *testing.T) {
			var req proto.Request
			assert.NilError(t, protojson.Unmarshal(tc.Request, &req))
			// the supervisor's paths resolve in a root of the test's own,
			// never in the host's /etc/imp/services.d
			root, err := fsroot.Open(t.TempDir())
			assert.NilError(t, err)
			t.Cleanup(func() { root.Close() })
			s := &Server{Services: services.New(&proc.Direct{Reaper: testReaper}, root, imagecfg.NewLive(imagecfg.Config{}))}

			resp := roundTrip(t, s, &req)

			assert.Equal(t, errorCode(t, resp), tc.Code)
		})
	}
}
