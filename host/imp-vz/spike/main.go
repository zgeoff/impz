//go:build darwin

// spike drives imp-vz for the save and restore spike
// (docs/design/macos/vz-runner.md#the-spike). Each subcommand does one step,
// and run-spike.sh strings them into checks 1, 2, 3, 4 and 6.
//
//	spike launch  DIR                 start a detached imp-vz on DIR
//	spike call    DIR METHOD PATH [BODY]   one control API call; prints the body and the time it took
//	spike wait    DIR [TIMEOUT_S]     wait until the agent answers a ping; prints the ping
//	spike ping    DIR                 one agent ping
//	spike exec    DIR CMD             run CMD with sh -c in the guest, as root, outside the inner container
//	spike exec-inner DIR CMD          the same, inside the inner container, where the user's memory limit applies
//	spike freeze  DIR | thaw DIR      the agent's freeze and thaw of the user disk
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const agentPort = 1024

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: spike launch|call|wait|ping|exec|freeze|thaw DIR ...")
		os.Exit(2)
	}
	cmd, dir, rest := os.Args[1], os.Args[2], os.Args[3:]
	var err error
	switch cmd {
	case "launch":
		err = launch(dir)
	case "call":
		err = call(dir, rest)
	case "wait":
		timeout := 120.0
		if len(rest) > 0 {
			timeout, _ = strconv.ParseFloat(rest[0], 64)
		}
		err = waitAgent(dir, time.Duration(timeout*float64(time.Second)))
	case "ping":
		var b []byte
		b, err = unary(dir, map[string]any{"op": "ping"}, 5*time.Second)
		if err == nil {
			fmt.Println(string(b))
		}
	case "exec", "exec-inner":
		op := "exec.outer"
		if cmd == "exec-inner" {
			op = "exec"
		}
		var code int
		code, err = execGuest(dir, op, strings.Join(rest, " "))
		if err == nil && code != 0 {
			os.Exit(code)
		}
	case "zeros", "punch":
		// dir is the save file here
		bs := 16384
		if v, e := strconv.Atoi(os.Getenv("BLOCK")); e == nil {
			bs = v
		}
		err = punchZeroRuns(dir, bs, cmd == "punch")
	case "freeze", "thaw":
		var b []byte
		b, err = unary(dir, map[string]any{"op": cmd}, 30*time.Second)
		if err == nil && !bytes.Contains(b, []byte(`"ok":true`)) {
			err = fmt.Errorf("%s: %s", cmd, b)
		}
		if err == nil {
			fmt.Println(string(b))
		}
	default:
		err = fmt.Errorf("unknown command %q", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "spike:", err)
		os.Exit(1)
	}
}

func launch(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	self, _ := os.Executable()
	helper := filepath.Join(filepath.Dir(self), "imp-vz")
	logf, err := os.OpenFile(filepath.Join(dir, "helper.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	c := exec.Command(helper, "--dir", dir)
	c.Stdout, c.Stderr = logf, logf
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := c.Start(); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(dir, "helper.pid"), []byte(strconv.Itoa(c.Process.Pid)), 0o600)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if conn, err := net.Dial("unix", filepath.Join(dir, "control.sock")); err == nil {
			conn.Close()
			fmt.Println(c.Process.Pid)
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	return errors.New("the helper's control socket never appeared")
}

func call(dir string, args []string) error {
	if len(args) < 2 {
		return errors.New("usage: spike call DIR METHOD PATH [BODY]")
	}
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return net.Dial("unix", filepath.Join(dir, "control.sock"))
		},
	}}
	var body io.Reader
	if len(args) > 2 {
		body = strings.NewReader(args[2])
	}
	req, err := http.NewRequest(args[0], "http://imp-vz"+args[1], body)
	if err != nil {
		return err
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	ms := time.Since(start).Milliseconds()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("%s %s: %d %s", args[0], args[1], resp.StatusCode, strings.TrimSpace(string(b)))
	}
	fmt.Fprintf(os.Stderr, "%s %s took %d ms\n", args[0], args[1], ms)
	if len(b) > 0 {
		fmt.Println(strings.TrimSpace(string(b)))
	}
	return nil
}

func dialAgent(dir string) (net.Conn, *bufio.Reader, error) {
	c, err := net.Dial("unix", filepath.Join(dir, "vsock.sock"))
	if err != nil {
		return nil, nil, err
	}
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprintf(c, "CONNECT %d\n", agentPort)
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		c.Close()
		return nil, nil, err
	}
	if !strings.HasPrefix(line, "OK ") {
		c.Close()
		return nil, nil, fmt.Errorf("handshake: %s", strings.TrimSpace(line))
	}
	_ = c.SetDeadline(time.Time{})
	return c, br, nil
}

func writeFrame(w io.Writer, t byte, payload []byte) error {
	hdr := make([]byte, 5)
	hdr[0] = t
	binary.BigEndian.PutUint32(hdr[1:], uint32(len(payload)))
	_, err := w.Write(append(hdr, payload...))
	return err
}

func readFrame(r io.Reader) (byte, []byte, error) {
	hdr := make([]byte, 5)
	if _, err := io.ReadFull(r, hdr); err != nil {
		return 0, nil, err
	}
	b := make([]byte, binary.BigEndian.Uint32(hdr[1:]))
	_, err := io.ReadFull(r, b)
	return hdr[0], b, err
}

func unary(dir string, req map[string]any, timeout time.Duration) ([]byte, error) {
	c, br, err := dialAgent(dir)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(timeout))
	b, _ := json.Marshal(req)
	if err := writeFrame(c, 1, b); err != nil {
		return nil, err
	}
	_, payload, err := readFrame(br)
	return payload, err
}

func waitAgent(dir string, timeout time.Duration) error {
	start := time.Now()
	var last error
	for time.Since(start) < timeout {
		b, err := unary(dir, map[string]any{"op": "ping"}, 2*time.Second)
		if err == nil && bytes.Contains(b, []byte(`"ok":true`)) {
			fmt.Fprintf(os.Stderr, "the agent answered after %d ms\n", time.Since(start).Milliseconds())
			fmt.Println(string(b))
			return nil
		}
		last = err
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("no agent within %s: %v", timeout, last)
}

func execGuest(dir, op, script string) (int, error) {
	c, br, err := dialAgent(dir)
	if err != nil {
		return 0, err
	}
	defer c.Close()
	b, _ := json.Marshal(map[string]any{"op": op, "argv": []string{"/bin/sh", "-c", script}})
	if err := writeFrame(c, 1, b); err != nil {
		return 0, err
	}
	_ = writeFrame(c, 4, nil)
	for {
		t, payload, err := readFrame(br)
		if err != nil {
			return 0, err
		}
		switch t {
		case 8:
			os.Stdout.Write(payload)
		case 9:
			os.Stderr.Write(payload)
		case 2:
			return 0, fmt.Errorf("agent: %s", payload)
		case 10:
			var exit struct{ Code, Signal int }
			_ = json.Unmarshal(payload, &exit)
			if exit.Signal != 0 {
				return 128 + exit.Signal, nil
			}
			return exit.Code, nil
		}
	}
}
