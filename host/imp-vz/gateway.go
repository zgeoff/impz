//go:build darwin

package main

import (
	"encoding/binary"
	"log"
	"net"
	"os"
	"sync"
	"sync/atomic"
)

// gatewayStub stands in for imp-net in the spike: it answers ARP for the
// guest's gateway and ICMP echo to it, which is enough to show that frames
// flow on the NIC's socketpair. Every other frame is counted and dropped.
type gatewayStub struct {
	f        *os.File
	once     sync.Once
	received atomic.Uint64
	answered atomic.Uint64
}

type gatewayCounts struct {
	Received uint64 `json:"received"`
	Answered uint64 `json:"answered"`
}

var (
	gatewayIP  = net.IPv4(10, 0, 0, 1).To4()
	gatewayMac = net.HardwareAddr{0x06, 0x00, 0x0a, 0x00, 0x00, 0x01}
)

func startGatewayStub(f *os.File, _ string) *gatewayStub {
	g := &gatewayStub{f: f}
	go g.run()
	return g
}

func (g *gatewayStub) stop() { g.once.Do(func() { g.f.Close() }) }

func (g *gatewayStub) counts() gatewayCounts {
	return gatewayCounts{Received: g.received.Load(), Answered: g.answered.Load()}
}

func (g *gatewayStub) run() {
	buf := make([]byte, 65536)
	for {
		n, err := g.f.Read(buf)
		if err != nil {
			log.Printf("gateway stub: %v", err)
			return
		}
		g.received.Add(1)
		if out := answer(buf[:n]); out != nil {
			if _, err := g.f.Write(out); err == nil {
				g.answered.Add(1)
			}
		}
	}
}

func answer(frame []byte) []byte {
	if len(frame) < 14 {
		return nil
	}
	src := net.HardwareAddr(frame[6:12])
	switch binary.BigEndian.Uint16(frame[12:14]) {
	case 0x0806:
		return answerArp(frame, src)
	case 0x0800:
		return answerEcho(frame, src)
	}
	return nil
}

func answerArp(frame []byte, src net.HardwareAddr) []byte {
	a := frame[14:]
	if len(a) < 28 || binary.BigEndian.Uint16(a[6:8]) != 1 || !net.IP(a[24:28]).Equal(gatewayIP) {
		return nil
	}
	out := make([]byte, 42)
	copy(out[0:6], src)
	copy(out[6:12], gatewayMac)
	binary.BigEndian.PutUint16(out[12:14], 0x0806)
	r := out[14:]
	copy(r[0:6], a[0:6]) // hardware and protocol types and sizes
	binary.BigEndian.PutUint16(r[6:8], 2)
	copy(r[8:14], gatewayMac)
	copy(r[14:18], gatewayIP)
	copy(r[18:24], a[8:14])
	copy(r[24:28], a[14:18])
	return out
}

func answerEcho(frame []byte, src net.HardwareAddr) []byte {
	ip := frame[14:]
	if len(ip) < 20 {
		return nil
	}
	ihl := int(ip[0]&0x0f) * 4
	total := int(binary.BigEndian.Uint16(ip[2:4]))
	if ihl < 20 || ip[9] != 1 || !net.IP(ip[16:20]).Equal(gatewayIP) || total > len(ip) || ihl+8 > total {
		return nil
	}
	icmp := ip[ihl:total]
	if icmp[0] != 8 {
		return nil
	}
	out := make([]byte, 14+total)
	copy(out[0:6], src)
	copy(out[6:12], gatewayMac)
	binary.BigEndian.PutUint16(out[12:14], 0x0800)
	rip := out[14:]
	copy(rip, ip[:total])
	copy(rip[12:16], ip[16:20])
	copy(rip[16:20], ip[12:16])
	rip[8] = 64
	rip[10], rip[11] = 0, 0
	binary.BigEndian.PutUint16(rip[10:12], checksum(rip[:ihl]))
	ricmp := rip[ihl:]
	ricmp[0] = 0
	ricmp[2], ricmp[3] = 0, 0
	binary.BigEndian.PutUint16(ricmp[2:4], checksum(ricmp))
	return out
}

func checksum(b []byte) uint16 {
	var s uint32
	for i := 0; i+1 < len(b); i += 2 {
		s += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	if len(b)%2 == 1 {
		s += uint32(b[len(b)-1]) << 8
	}
	for s>>16 != 0 {
		s = (s & 0xffff) + s>>16
	}
	return ^uint16(s)
}
