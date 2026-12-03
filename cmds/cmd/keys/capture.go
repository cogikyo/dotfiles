package main

import (
	"bytes"
	"context"
	encbin "encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const (
	svalHIDID = "0003:0000303A:00004044"

	viaGetLayerCount = 0x11
	viaGetBuffer     = 0x12
	viaPacketLen     = 32
	viaChunkMax      = 28
	viaPollTimeoutMs = 500

	mouseReportID = 0x02
)

type svalNodes struct {
	vial    string
	shared  string
	console string
}

type consoleKeyEvent struct {
	Row      int
	Col      int
	Keycode  uint16
	Pressed  bool
	TapCount uint8
	TapInt   uint8
	FwTime   uint16
}

type mouseReportEvent struct {
	Buttons uint8
	Motion  bool
}

type captureEvent struct {
	Key       *consoleKeyEvent
	MouseOff  bool
	Mouse     *mouseReportEvent
	Connected *bool
	Err       string
	At        time.Time
}

func discoverSvalboard() svalNodes {
	var nodes svalNodes
	entries, err := os.ReadDir("/sys/class/hidraw")
	if err != nil {
		return nodes
	}
	for _, entry := range entries {
		name := entry.Name()
		devDir := filepath.Join("/sys/class/hidraw", name, "device")
		uevent, err := os.ReadFile(filepath.Join(devDir, "uevent"))
		if err != nil || !strings.Contains(strings.ToUpper(string(uevent)), "HID_ID="+svalHIDID) {
			continue
		}
		realDev, err := filepath.EvalSymlinks(devDir)
		if err != nil {
			continue
		}
		rawIf, err := os.ReadFile(filepath.Join(filepath.Dir(realDev), "bInterfaceNumber"))
		if err != nil {
			continue
		}
		devPath := filepath.Join("/dev", name)
		switch strings.TrimSpace(string(rawIf)) {
		case "01":
			nodes.vial = devPath
		case "02":
			nodes.shared = devPath
		case "03":
			nodes.console = devPath
		}
	}
	return nodes
}

// readLiveKeymap sends only VIA get commands (0x11, 0x12) over if01.
func readLiveKeymap(vialPath string) (*Keymap, error) {
	if vialPath == "" {
		return nil, errors.New("svalboard Vial interface (if01) not found")
	}
	fd, err := unix.Open(vialPath, unix.O_RDWR|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", vialPath, err)
	}
	defer unix.Close(fd)

	resp, err := viaGet(fd, []byte{viaGetLayerCount})
	if err != nil {
		return nil, fmt.Errorf("read layer count: %w", err)
	}
	layers := int(resp[1])
	if layers < 1 || layers > 32 {
		return nil, fmt.Errorf("invalid layer count %d", layers)
	}

	totalBytes := layers * matrixRows * matrixCols * 2
	raw := make([]byte, totalBytes)
	for off := 0; off < totalBytes; off += viaChunkMax {
		sz := min(viaChunkMax, totalBytes-off)
		req := []byte{viaGetBuffer, byte(off >> 8), byte(off), byte(sz)}
		chunk, err := viaGet(fd, req)
		if err != nil {
			return nil, fmt.Errorf("read keymap offset %d: %w", off, err)
		}
		copy(raw[off:off+sz], chunk[4:4+sz])
	}

	km := &Keymap{Layers: make([][matrixRows][matrixCols]uint16, layers)}
	for l := range layers {
		for r := range matrixRows {
			for c := range matrixCols {
				i := ((l*matrixRows+r)*matrixCols + c) * 2
				km.Layers[l][r][c] = encbin.BigEndian.Uint16(raw[i : i+2])
			}
		}
	}
	return km, nil
}

func viaReplyMatches(cmd, reply []byte) bool {
	if len(cmd) == 0 || len(reply) < max(4, len(cmd)) {
		return false
	}
	if cmd[0] == viaGetBuffer && len(cmd) >= 4 && len(reply) < 4+int(cmd[3]) {
		return false
	}
	return bytes.Equal(reply[:len(cmd)], cmd)
}

func viaReadMatching(readNext func(timeoutMs int) ([]byte, error), cmd []byte, timeout time.Duration) ([]byte, error) {
	deadline := time.Now().Add(timeout)
	for {
		rem := time.Until(deadline)
		if rem <= 0 {
			return nil, errors.New("timed out waiting for Vial reply")
		}
		ms := max(1, int(rem.Milliseconds()))
		reply, err := readNext(ms)
		if err != nil {
			return nil, err
		}
		if viaReplyMatches(cmd, reply) {
			return reply, nil
		}
	}
}

func viaGet(fd int, cmd []byte) ([]byte, error) {
	if len(cmd) == 0 || (cmd[0] != viaGetLayerCount && cmd[0] != viaGetBuffer) {
		return nil, fmt.Errorf("refusing disallowed VIA command 0x%02x", cmd[0])
	}
	pkt := make([]byte, viaPacketLen+1)
	copy(pkt[1:], cmd)
	if _, err := unix.Write(fd, pkt); err != nil {
		return nil, err
	}
	pfd := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	return viaReadMatching(func(timeoutMs int) ([]byte, error) {
		n, err := pollRetry(pfd, timeoutMs)
		if err != nil {
			return nil, err
		}
		if n == 0 {
			return nil, errors.New("timed out waiting for Vial reply")
		}
		reply := make([]byte, viaPacketLen)
		got, err := unix.Read(fd, reply)
		if err != nil {
			return nil, err
		}
		return reply[:got], nil
	}, cmd, viaPollTimeoutMs*time.Millisecond)
}

func parseConsoleLine(line string) (captureEvent, bool) {
	line = strings.TrimSpace(line)
	if line == "" {
		return captureEvent{}, false
	}
	if strings.Contains(line, "mh_auto_buttons: off") {
		return captureEvent{MouseOff: true}, true
	}
	rest, ok := strings.CutPrefix(line, "KL:")
	if !ok {
		return captureEvent{}, false
	}
	var ev consoleKeyEvent
	var hasKC, hasCol, hasRow, hasPressed bool
	for part := range strings.SplitSeq(rest, ",") {
		k, v, ok := strings.Cut(part, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "kc":
			n, err := strconv.ParseUint(v, 0, 16)
			if err != nil {
				return captureEvent{}, false
			}
			ev.Keycode = uint16(n)
			hasKC = true
		case "col":
			n, err := strconv.Atoi(v)
			if err != nil {
				return captureEvent{}, false
			}
			ev.Col = n
			hasCol = true
		case "row":
			n, err := strconv.Atoi(v)
			if err != nil {
				return captureEvent{}, false
			}
			ev.Row = n
			hasRow = true
		case "pressed":
			n, err := strconv.Atoi(v)
			if err != nil {
				return captureEvent{}, false
			}
			ev.Pressed = n != 0
			hasPressed = true
		case "time":
			if n, err := strconv.ParseUint(v, 10, 16); err == nil {
				ev.FwTime = uint16(n)
			}
		case "int":
			if n, err := strconv.ParseUint(v, 10, 8); err == nil {
				ev.TapInt = uint8(n)
			}
		case "count":
			if n, err := strconv.ParseUint(v, 10, 8); err == nil {
				ev.TapCount = uint8(n)
			}
		}
	}
	if !hasKC || !hasCol || !hasRow || !hasPressed {
		return captureEvent{}, false
	}
	return captureEvent{Key: &ev}, true
}

func parseMouseReport(pkt []byte) (mouseReportEvent, bool) {
	if len(pkt) < 12 || pkt[0] != mouseReportID {
		return mouseReportEvent{}, false
	}
	dx := int16(encbin.LittleEndian.Uint16(pkt[4:6]))
	dy := int16(encbin.LittleEndian.Uint16(pkt[6:8]))
	v := int16(encbin.LittleEndian.Uint16(pkt[8:10]))
	h := int16(encbin.LittleEndian.Uint16(pkt[10:12]))
	return mouseReportEvent{
		Buttons: pkt[1],
		Motion:  dx != 0 || dy != 0 || v != 0 || h != 0,
	}, true
}

func runHIDCapture(ctx context.Context, emit func(captureEvent)) {
	for ctx.Err() == nil {
		nodes := discoverSvalboard()
		if nodes.console == "" {
			connected := false
			emit(captureEvent{Connected: &connected, Err: "svalboard console interface (if03) not found", At: time.Now()})
			if !sleepCtx(ctx, time.Second) {
				return
			}
			continue
		}

		conFD, err := unix.Open(nodes.console, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err != nil {
			connected := false
			emit(captureEvent{Connected: &connected, Err: fmt.Sprintf("open %s: %v", nodes.console, err), At: time.Now()})
			if !sleepCtx(ctx, time.Second) {
				return
			}
			continue
		}

		mouseFD := -1
		if nodes.shared != "" {
			if fd, err := unix.Open(nodes.shared, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0); err == nil {
				mouseFD = fd
			}
		}

		drainFD(conFD)
		if mouseFD >= 0 {
			drainFD(mouseFD)
		}

		connected := true
		emit(captureEvent{Connected: &connected, At: time.Now()})

		err = streamHID(ctx, conFD, mouseFD, emit)
		unix.Close(conFD)
		if mouseFD >= 0 {
			unix.Close(mouseFD)
		}
		if ctx.Err() != nil {
			return
		}
		disconnected := false
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		emit(captureEvent{Connected: &disconnected, Err: msg, At: time.Now()})
		if !sleepCtx(ctx, time.Second) {
			return
		}
	}
}

func streamHID(ctx context.Context, conFD, mouseFD int, emit func(captureEvent)) error {
	var lineBuf []byte
	pkt := make([]byte, 64)

	for ctx.Err() == nil {
		pfds := []unix.PollFd{{Fd: int32(conFD), Events: unix.POLLIN}}
		if mouseFD >= 0 {
			pfds = append(pfds, unix.PollFd{Fd: int32(mouseFD), Events: unix.POLLIN})
		}
		n, err := pollRetry(pfds, 100)
		if err != nil {
			return err
		}
		if n == 0 {
			continue
		}
		now := time.Now()
		if pfds[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
			return errors.New("svalboard console disconnected")
		}
		if pfds[0].Revents&unix.POLLIN != 0 {
			got, err := unix.Read(conFD, pkt)
			if err != nil {
				if errors.Is(err, unix.EAGAIN) {
					continue
				}
				return fmt.Errorf("read console: %w", err)
			}
			for _, b := range pkt[:got] {
				if b != 0 {
					lineBuf = append(lineBuf, b)
				}
			}
			for {
				i := bytes.IndexByte(lineBuf, '\n')
				if i < 0 {
					if len(lineBuf) > 512 {
						lineBuf = lineBuf[:0]
					}
					break
				}
				line := string(lineBuf[:i])
				lineBuf = append(lineBuf[:0], lineBuf[i+1:]...)
				if ev, ok := parseConsoleLine(line); ok {
					ev.At = now
					emit(ev)
				}
			}
		}
		if len(pfds) > 1 {
			if pfds[1].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
				return errors.New("svalboard shared HID disconnected")
			}
			if pfds[1].Revents&unix.POLLIN != 0 {
				got, err := unix.Read(mouseFD, pkt)
				if err != nil {
					if !errors.Is(err, unix.EAGAIN) {
						return fmt.Errorf("read shared HID: %w", err)
					}
				} else if mr, ok := parseMouseReport(pkt[:got]); ok {
					emit(captureEvent{Mouse: &mr, At: now})
				}
			}
		}
	}
	return nil
}

func drainFD(fd int) {
	buf := make([]byte, 64)
	pfd := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	for range 32 {
		n, err := pollRetry(pfd, 10)
		if err != nil || n == 0 || pfd[0].Revents&unix.POLLIN == 0 {
			return
		}
		if _, err := unix.Read(fd, buf); err != nil {
			return
		}
	}
}

func pollRetry(pfds []unix.PollFd, timeoutMs int) (int, error) {
	for {
		n, err := unix.Poll(pfds, timeoutMs)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return n, err
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
