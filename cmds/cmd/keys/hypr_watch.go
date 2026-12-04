package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type hyprBind struct {
	Chord Chord
	Label string
}

type hyprEvent struct {
	Focus  bool
	Reload bool
	Locked *bool
	At     time.Time
}

func chordKey(c Chord) string {
	return strings.Join(c.Mods, "+") + ":" + c.Key
}

func loadBindTable(bindsLuaPath string) map[string]hyprBind {
	out := make(map[string]hyprBind)
	client, err := connect()
	if err != nil {
		return out
	}
	data, err := client.Request("j/binds")
	if err != nil {
		return out
	}
	var raw []struct {
		Modmask     int    `json:"modmask"`
		Submap      string `json:"submap"`
		Key         string `json:"key"`
		Keycode     int    `json:"keycode"`
		Mouse       bool   `json:"mouse"`
		Description string `json:"description"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return out
	}

	var offBoard map[string]bool
	if bindsLuaPath != "" {
		if src, err := os.ReadFile(bindsLuaPath); err == nil {
			offBoard = offBoardChords(string(src))
		}
	}

	for _, b := range raw {
		if b.Submap != "" || b.Mouse || b.Description == "" || strings.HasPrefix(b.Description, "Corne: ") {
			continue
		}
		var m mods
		for bit, mod := range map[int]mods{1: shift, 4: ctrl, 8: alt, 64: super} {
			if b.Modmask&bit != 0 {
				m |= mod
			}
		}
		key := strings.ToLower(b.Key)
		if key == "" {
			key = fmt.Sprintf("code:%d", b.Keycode)
		}
		c := press(m, key)
		ck := chordKey(c)
		if _, exists := out[ck]; exists || offBoard[ck] {
			continue
		}
		out[ck] = hyprBind{Chord: c, Label: b.Description}
	}
	return out
}

var (
	reKeyboardStart = regexp.MustCompile(`^keyboard\((\w+),\s*function\(\)`)
	reSubmapStart   = regexp.MustCompile(`^hl\.define_submap\(`)
	reHelperBind    = regexp.MustCompile(`^(super|alt|bind)\(\s*"([^"]+)"\s*,\s*(?:"[^"]*"|nil)\s*,\s*.+\)\s*$`)
	reHLBind        = regexp.MustCompile(`^hl\.bind\(\s*"([^"]+)"\s*,\s*.+?\s*,\s*\{`)
)

// offBoardChords returns chords that binds.lua binds only in its laptop or corne keyboard blocks.
func offBoardChords(src string) map[string]bool {
	onBoard := make(map[string]bool)
	offBoard := make(map[string]bool)

	scope := ""
	blockDepth := 0
	for rawLine := range strings.SplitSeq(src, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "--") {
			continue
		}
		if m := reKeyboardStart.FindStringSubmatch(line); m != nil {
			scope = m[1]
			blockDepth = 1
			continue
		}
		if reSubmapStart.MatchString(line) {
			scope = "submap"
			blockDepth = 1
			continue
		}
		if scope != "" {
			if strings.HasPrefix(line, "for ") || strings.HasPrefix(line, "if ") || strings.Contains(line, "function(") {
				blockDepth++
			}
			if line == "end" || line == "end)" {
				blockDepth--
				if blockDepth <= 0 {
					scope = ""
					blockDepth = 0
				}
				continue
			}
		}
		if scope == "submap" {
			continue
		}

		var keySpec string
		if m := reHelperBind.FindStringSubmatch(line); m != nil {
			switch m[1] {
			case "super":
				keySpec = "SUPER + " + m[2]
			case "alt":
				keySpec = "ALT + " + m[2]
			default:
				keySpec = m[2]
			}
		} else if m := reHLBind.FindStringSubmatch(line); m != nil {
			keySpec = m[1]
		} else {
			continue
		}

		c, ok := parseLuaChord(keySpec)
		if !ok {
			continue
		}
		ck := chordKey(c)
		if scope == "laptop" || scope == "corne" {
			offBoard[ck] = true
		} else {
			onBoard[ck] = true
		}
	}
	for ck := range onBoard {
		delete(offBoard, ck)
	}
	return offBoard
}

func parseLuaChord(spec string) (Chord, bool) {
	var m mods
	var key string
	for part := range strings.SplitSeq(spec, "+") {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		switch strings.ToUpper(tok) {
		case "SUPER":
			m |= super
		case "ALT":
			m |= alt
		case "CTRL", "CONTROL":
			m |= ctrl
		case "SHIFT":
			m |= shift
		default:
			key = strings.ToLower(tok)
		}
	}
	if key == "" || strings.HasPrefix(key, "mouse:") {
		return Chord{}, false
	}
	return press(m, key), true
}

func lockIntentPath() string {
	dir := os.Getenv("XDG_RUNTIME_DIR")
	if dir == "" {
		dir = fmt.Sprintf("/run/user/%d", os.Getuid())
	}
	sig := os.Getenv("HYPRLAND_INSTANCE_SIGNATURE")
	if sig == "" {
		var err error
		sig, err = newestInstance()
		if err != nil {
			return ""
		}
	}
	if strings.ContainsRune(sig, '/') {
		return ""
	}
	return filepath.Join(dir, "hyprd-lock-"+sig)
}

// hyprLocked fails closed: hyprd's lock intent file or any error reads as locked.
func hyprLocked() bool {
	if p := lockIntentPath(); p != "" {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	client, err := connect()
	if err != nil {
		return true
	}
	locked, err := client.Locked()
	if err != nil {
		return true
	}
	return locked
}

func runHyprWatch(ctx context.Context, emit func(hyprEvent)) {
	lockBarrier := false
	emitLock := func(locked bool) {
		v := locked
		emit(hyprEvent{Locked: &v, At: time.Now()})
	}

	sockCh := make(chan string, 32)
	go watchHyprSocket(ctx, sockCh)

	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	emitLock(hyprLocked())

	for {
		select {
		case <-ctx.Done():
			return
		case line := <-sockCh:
			ev, data, ok := strings.Cut(line, ">>")
			if !ok {
				continue
			}
			now := time.Now()
			switch ev {
			case "activewindow", "activewindowv2", "workspace", "workspacev2", "focusedmon":
				emit(hyprEvent{Focus: true, At: now})
			case "configreloaded":
				emit(hyprEvent{Reload: true, At: now})
			case "submap":
				if strings.TrimSpace(data) == "lockbarrier" {
					lockBarrier = true
					emitLock(true)
				} else if lockBarrier {
					lockBarrier = false
					emitLock(hyprLocked())
				}
			}
		case <-ticker.C:
			emitLock(lockBarrier || hyprLocked())
		}
	}
}

func watchHyprSocket(ctx context.Context, out chan<- string) {
	for ctx.Err() == nil {
		client, err := connect()
		if err != nil {
			if !sleepCtx(ctx, time.Second) {
				return
			}
			continue
		}
		var d net.Dialer
		conn, err := d.DialContext(ctx, "unix", client.EventSocketPath())
		if err != nil {
			if !sleepCtx(ctx, time.Second) {
				return
			}
			continue
		}
		done := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				conn.Close()
			case <-done:
			}
		}()
		scanner := bufio.NewScanner(conn)
		for scanner.Scan() {
			select {
			case out <- scanner.Text():
			case <-ctx.Done():
				break
			}
		}
		close(done)
		conn.Close()
		if ctx.Err() != nil {
			return
		}
		if !sleepCtx(ctx, time.Second) {
			return
		}
	}
}
