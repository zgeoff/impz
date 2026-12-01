//go:build darwin

package main

import (
	"encoding/binary"
	"testing"
)

// An IPv4 header shorter than 20 bytes is malformed, and the stub drops the
// frame instead of reading past the packet.
func TestAnswerDropsShortIPv4Header(t *testing.T) {
	frame := make([]byte, 14+20)
	binary.BigEndian.PutUint16(frame[12:14], 0x0800)
	ip := frame[14:]
	ip[0] = 0x41 // version 4, IHL 1 word: a 4-byte header
	binary.BigEndian.PutUint16(ip[2:4], 12)
	ip[9] = 1 // ICMP
	copy(ip[16:20], gatewayIP)
	ip[4] = 8 // echo request, at offset IHL
	if out := answer(frame); out != nil {
		t.Fatalf("answered a malformed packet: % x", out)
	}
}

func TestAnswerEchoesPingToGateway(t *testing.T) {
	frame := make([]byte, 14+28)
	binary.BigEndian.PutUint16(frame[12:14], 0x0800)
	ip := frame[14:]
	ip[0] = 0x45
	binary.BigEndian.PutUint16(ip[2:4], 28)
	ip[9] = 1
	copy(ip[12:16], []byte{10, 0, 0, 2})
	copy(ip[16:20], gatewayIP)
	ip[20] = 8
	out := answer(frame)
	if out == nil || out[14+20] != 0 {
		t.Fatalf("no echo reply: % x", out)
	}
}
