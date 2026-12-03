//go:build darwin

package main

import (
	"bytes"
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

// fpunchhole is F_PUNCHHOLE's argument, from <sys/fcntl.h>.
type fpunchhole struct {
	flags    uint32
	reserved uint32
	offset   int64
	length   int64
}

// punchZeroRuns finds every zero block of blockSize in a save file and, when
// punch is set, punches a hole over each run of them. It prints the counts.
func punchZeroRuns(path string, blockSize int, punch bool) error {
	flag := os.O_RDONLY
	if punch {
		flag = os.O_RDWR
	}
	f, err := os.OpenFile(path, flag, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	zero := make([]byte, blockSize)
	buf := make([]byte, blockSize)
	var blocks, zeroBlocks, runs, punched int64
	runStart := int64(-1)
	flush := func(end int64) error {
		if runStart < 0 {
			return nil
		}
		runs++
		if punch {
			arg := fpunchhole{offset: runStart, length: end - runStart}
			_, _, e := unix.Syscall(unix.SYS_FCNTL, f.Fd(), unix.F_PUNCHHOLE, uintptr(unsafe.Pointer(&arg)))
			if e != 0 {
				return fmt.Errorf("F_PUNCHHOLE at %d: %w", runStart, e)
			}
			punched += end - runStart
		}
		runStart = -1
		return nil
	}
	for off := int64(0); off+int64(blockSize) <= st.Size(); off += int64(blockSize) {
		if _, err := f.ReadAt(buf, off); err != nil {
			return err
		}
		blocks++
		if bytes.Equal(buf, zero) {
			zeroBlocks++
			if runStart < 0 {
				runStart = off
			}
		} else if err := flush(off); err != nil {
			return err
		}
	}
	if err := flush(st.Size() / int64(blockSize) * int64(blockSize)); err != nil {
		return err
	}
	fmt.Printf("size %d MiB, %d blocks of %d, %d zero (%.1f%%) in %d runs, punched %d MiB\n",
		st.Size()>>20, blocks, blockSize, zeroBlocks, 100*float64(zeroBlocks)/float64(max(blocks, 1)), runs, punched>>20)
	return nil
}
