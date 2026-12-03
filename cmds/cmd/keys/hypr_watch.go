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
	"strconv"
	"strings"
	"time"
)

type hyprBind struct {
	Chord  Chord
	Label  string
	Family string
}

type luaAction struct {
	dispatcher string
	arg        string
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
		Dispatcher  string `json:"dispatcher"`
		Arg         string `json:"arg"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return out
	}

	var svalLua map[string]luaAction
	var nonSvalLua map[string]bool
	if bindsLuaPath != "" {
		if src, err := os.ReadFile(bindsLuaPath); err == nil {
			svalLua, nonSvalLua = parseBindsLua(string(src))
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
		if _, exists := out[ck]; exists {
			continue
		}
		if len(svalLua) > 0 {
			if _, ok := svalLua[ck]; !ok && nonSvalLua[ck] {
				continue
			}
		}
		disp, arg := b.Dispatcher, b.Arg
		if act, ok := svalLua[ck]; ok && isOpaqueLuaDispatch(disp, arg) {
			disp, arg = act.dispatcher, act.arg
		}
		out[ck] = hyprBind{
			Chord:  c,
			Label:  b.Description,
			Family: bindFamily(disp, arg),
		}
	}
	return out
}

func isOpaqueLuaDispatch(disp, arg string) bool {
	if !strings.HasPrefix(disp, "HL.Dispatcher(") {
		return false
	}
	_, err := strconv.Atoi(strings.TrimSpace(arg))
	return err == nil
}

func bindFamily(dispatcher, arg string) string {
	switch dispatcher {
	case "movewindow", "HL.Dispatcher(move)":
		return "movewindow"
	case "fullscreen", "HL.Dispatcher(fullscreen)":
		return "fullscreen"
	case "togglespecialworkspace", "HL.Dispatcher(toggle_special)":
		if a := strings.TrimSpace(arg); a != "" {
			if _, err := strconv.Atoi(a); err != nil {
				return "special:" + a
			}
		}
		return "special"
	case "exec", "HL.Dispatcher(exec_cmd)":
		fields := strings.Fields(arg)
		if len(fields) >= 2 && fields[0] == "hyprd" {
			switch fields[1] {
			case "ws":
				if len(fields) >= 3 {
					if _, err := strconv.Atoi(fields[2]); err == nil {
						return "hyprd:ws"
					}
				}
				return "hyprd:ws-move"
			case "tab":
				if len(fields) >= 4 && fields[3] == "group" {
					return "hyprd:tab-group"
				}
				return "hyprd:tab"
			default:
				return "hyprd:" + fields[1]
			}
		}
		return ""
	default:
		return ""
	}
}

var (
	reKeyboardStart = regexp.MustCompile(`^keyboard\((\w+),\s*function\(\)`)
	reSubmapStart   = regexp.MustCompile(`^hl\.define_submap\(`)
	reHelperBind    = regexp.MustCompile(`^(super|alt|bind)\(\s*"([^"]+)"\s*,\s*(?:"[^"]*"|nil)\s*,\s*(.+)\)\s*$`)
	reHLBind        = regexp.MustCompile(`^hl\.bind\(\s*"([^"]+)"\s*,\s*(.+?)\s*,\s*\{`)
	reExecCmd       = regexp.MustCompile(`hl\.dsp\.exec_cmd\(\s*"([^"]+)"\s*\)`)
	reToggleSpecial = regexp.MustCompile(`hl\.dsp\.workspace\.toggle_special\(\s*"([^"]+)"\s*\)`)
)

// parseBindsLua reads chord actions from binds.lua, since j/binds reports Lua actions as opaque IDs.
func parseBindsLua(src string) (sval map[string]luaAction, nonSval map[string]bool) {
	sval = make(map[string]luaAction)
	nonSval = make(map[string]bool)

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

		var keySpec, actionExpr string
		if m := reHelperBind.FindStringSubmatch(line); m != nil {
			switch m[1] {
			case "super":
				keySpec = "SUPER + " + m[2]
			case "alt":
				keySpec = "ALT + " + m[2]
			default:
				keySpec = m[2]
			}
			actionExpr = strings.TrimSpace(m[3])
		} else if m := reHLBind.FindStringSubmatch(line); m != nil {
			keySpec = m[1]
			actionExpr = strings.TrimSpace(m[2])
		} else {
			continue
		}

		c, ok := parseLuaChord(keySpec)
		if !ok {
			continue
		}
		ck := chordKey(c)
		if scope == "laptop" || scope == "corne" {
			nonSval[ck] = true
			continue
		}
		if _, exists := sval[ck]; !exists {
			sval[ck] = parseLuaAction(actionExpr)
		}
	}
	return sval, nonSval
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

func parseLuaAction(expr string) luaAction {
	if len(expr) >= 2 && expr[0] == '"' && expr[len(expr)-1] == '"' {
		return luaAction{dispatcher: "exec", arg: expr[1 : len(expr)-1]}
	}
	if m := reExecCmd.FindStringSubmatch(expr); m != nil {
		return luaAction{dispatcher: "exec", arg: m[1]}
	}
	if m := reToggleSpecial.FindStringSubmatch(expr); m != nil {
		return luaAction{dispatcher: "togglespecialworkspace", arg: m[1]}
	}
	switch {
	case strings.Contains(expr, "hl.dsp.window.move("):
		return luaAction{dispatcher: "movewindow"}
	case strings.Contains(expr, "hl.dsp.window.fullscreen("):
		return luaAction{dispatcher: "fullscreen"}
	case strings.Contains(expr, "hl.dsp.window.close("):
		return luaAction{dispatcher: "killactive"}
	default:
		return luaAction{}
	}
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
