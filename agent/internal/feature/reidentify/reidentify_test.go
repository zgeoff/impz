package reidentify

import (
	"errors"
	"strings"
	"testing"

	"gotest.tools/v3/assert"

	"github.com/zgeoff/impz/agent/internal/feature/identity"
	"github.com/zgeoff/impz/agent/internal/feature/launch"
	"github.com/zgeoff/impz/agent/internal/feature/listen"
	"github.com/zgeoff/impz/agent/internal/feature/session"
	"github.com/zgeoff/impz/agent/internal/host/imagecfg"
	"github.com/zgeoff/impz/agent/internal/proto"
)

type recorder struct {
	calls   []string
	failing string
	failed  bool
}

func (r *recorder) step(name string) error {
	r.calls = append(r.calls, name)
	if name == r.failing && !r.failed {
		r.failed = true
		return errors.New(name + " broke")
	}
	return nil
}

type fixture struct {
	handler *Handler
	bootID  *identity.CurrentBootID
	rec     *recorder
}

func setupTest(failing string) *fixture {
	rec := &recorder{failing: failing}
	bootID := identity.NewCurrentBootID("old-boot-id")
	image := imagecfg.NewLive(imagecfg.Config{})
	handler := New(Config{
		Sessions: session.NewManager(launch.New(nil, image, nil), bootID),
		Listen:   listen.NewManager("", "", image, nil, nil),
		BootID:   bootID,
		System: &System{
			DestroySockets: func() error { return rec.step("sockets") },
			AddEntropy:     func([]byte) error { return rec.step("entropy") },
			SetHostname:    func(string) error { return rec.step("hostname") },
			WriteMachineID: func(string) error { return rec.step("machine id") },
			ResetHostKeys:  func() error { return rec.step("host keys") },
			RestartSSHD:    func() error { return rec.step("sshd") },
			Sync:           func() { _ = rec.step("sync") },
		},
	})
	return &fixture{handler: handler, bootID: bootID, rec: rec}
}

func validRequest(claimID string) *proto.Reidentify {
	return &proto.Reidentify{
		ClaimId:       claimID,
		Hostname:      "web-fork",
		MachineId:     "3f1c2a9e7b4d4e589a102c4b8d7e5f31",
		ResetHostKeys: true,
		Seed:          make([]byte, 32),
	}
}

func TestHandleAnswersANewBootIDAndReportsItFromThen(t *testing.T) {
	f := setupTest("")

	resp, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Assert(t, resp.BootId != "old-boot-id")
	assert.Equal(t, f.bootID.Get(), resp.BootId)
}

func TestHandleRunsTheStepsInTheOrderOfTheDesign(t *testing.T) {
	f := setupTest("")

	_, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sshd", "sync"})
}

func TestHandleLeavesTheHostKeysAloneWhenNotAsked(t *testing.T) {
	f := setupTest("")
	req := validRequest("claim-1")
	req.ResetHostKeys = false

	_, err := f.handler.Handle(req)

	assert.NilError(t, err)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy", "hostname", "machine id", "sync"})
}

func TestHandleAnswersARepeatedClaimIDWithTheFirstAnswerAndRunsNothing(t *testing.T) {
	f := setupTest("")
	first, err := f.handler.Handle(validRequest("claim-1"))
	assert.NilError(t, err)
	ran := len(f.rec.calls)

	second, err := f.handler.Handle(validRequest("claim-1"))

	assert.NilError(t, err)
	assert.Equal(t, second.BootId, first.BootId)
	assert.Equal(t, len(f.rec.calls), ran)
}

func TestHandleRunsEveryStepAgainForAnotherClaimIDAndAnswersAnotherBootID(t *testing.T) {
	f := setupTest("")
	first, err := f.handler.Handle(validRequest("claim-1"))
	assert.NilError(t, err)
	ran := len(f.rec.calls)

	second, err := f.handler.Handle(validRequest("claim-2"))

	assert.NilError(t, err)
	assert.Assert(t, second.BootId != first.BootId)
	assert.Equal(t, len(f.rec.calls), 2*ran)
	assert.Equal(t, f.bootID.Get(), second.BootId)
}

func TestHandleRefusesABadRequestBeforeChangingAnything(t *testing.T) {
	tests := []struct {
		name   string
		change func(*proto.Reidentify)
	}{
		{"an empty claim_id", func(r *proto.Reidentify) { r.ClaimId = "" }},
		{"an empty hostname", func(r *proto.Reidentify) { r.Hostname = "" }},
		{"a hostname with a space", func(r *proto.Reidentify) { r.Hostname = "web fork" }},
		{"a hostname with a newline", func(r *proto.Reidentify) { r.Hostname = "web\n127.0.0.1 evil" }},
		{"a hostname of 65 bytes", func(r *proto.Reidentify) { r.Hostname = strings.Repeat("a", 65) }},
		{"a hostname that starts with a hyphen", func(r *proto.Reidentify) { r.Hostname = "-web" }},
		{"a machine_id of 31 digits", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("a", 31) }},
		{"a machine_id in upper case", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("A", 32) }},
		{"a machine_id that is not hex", func(r *proto.Reidentify) { r.MachineId = strings.Repeat("g", 32) }},
		{"a seed of 31 bytes", func(r *proto.Reidentify) { r.Seed = make([]byte, 31) }},
		{"no seed", func(r *proto.Reidentify) { r.Seed = nil }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := setupTest("")
			req := validRequest("claim-1")
			tt.change(req)

			resp, err := f.handler.Handle(req)

			var pe *proto.Error
			assert.Assert(t, errors.As(err, &pe), "error %v", err)
			assert.Equal(t, pe.Code, proto.ErrBadRequest)
			assert.Assert(t, resp == nil)
			assert.DeepEqual(t, f.rec.calls, []string(nil))
			assert.Equal(t, f.bootID.Get(), "old-boot-id")
		})
	}
}

func TestHandleAnswersInternalForAStepThatFailsAndRecordsNoClaim(t *testing.T) {
	for _, failing := range []string{"sockets", "entropy", "hostname", "machine id", "host keys", "sshd"} {
		t.Run(failing, func(t *testing.T) {
			f := setupTest(failing)

			resp, err := f.handler.Handle(validRequest("claim-1"))

			var pe *proto.Error
			assert.Assert(t, errors.As(err, &pe), "error %v", err)
			assert.Equal(t, pe.Code, proto.ErrInternal)
			assert.Assert(t, resp == nil)
			assert.Equal(t, f.bootID.Get(), "old-boot-id")

			again, err := f.handler.Handle(validRequest("claim-1"))

			assert.NilError(t, err)
			assert.Assert(t, again.BootId != "old-boot-id")
			assert.Equal(t, f.bootID.Get(), again.BootId)
		})
	}
}

func TestHandleStopsAtTheStepThatFailed(t *testing.T) {
	f := setupTest("entropy")

	_, err := f.handler.Handle(validRequest("claim-1"))

	assert.Assert(t, err != nil)
	assert.DeepEqual(t, f.rec.calls, []string{"sockets", "entropy"})
}
