package main

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"math/bits"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	statusIdle      = "idle"
	statusRecording = "recording"
	statusPaused    = "paused"
	statusLocked    = "locked"

	maxHistory        = 10
	maxLabelRunes     = 40
	maxTypedBuffer    = 16
	maxTypoRun        = 5
	bkspHoldThreshold = 450 * time.Millisecond
	bkspRunGap        = 1500 * time.Millisecond
	typedIdleReset    = 4 * time.Second
	misfireWindow     = 2 * time.Second
	maxIntervalCap    = 30 * time.Second
)

type Stats struct {
	Version string       `json:"version"`
	Status  string       `json:"status"`
	Capture CaptureState `json:"capture"`
	Current Session      `json:"current"`
	History []Session    `json:"history"`
}

type CaptureState struct {
	Connected bool     `json:"connected"`
	Error     string   `json:"error"`
	Drift     []string `json:"drift"`
}

type Session struct {
	Label      string           `json:"label"`
	StartedAt  string           `json:"startedAt"`
	EndedAt    string           `json:"endedAt"`
	ElapsedSec int              `json:"elapsedSec"`
	Totals     Totals           `json:"totals"`
	Layers     map[string]Layer `json:"layers"`
	Binds      []BindStat       `json:"binds"`
	Mouse      Mouse            `json:"mouse"`
}

type Totals struct {
	Presses     int `json:"presses"`
	Typed       int `json:"typed"`
	Backspaces  int `json:"backspaces"`
	Corrections int `json:"corrections"`
	Misfires    int `json:"misfires"`
}

type Layer struct {
	Presses int             `json:"presses"`
	Keys    map[string]Cell `json:"keys"`
}

type Cell struct {
	Presses    int `json:"presses"`
	Backspaced int `json:"backspaced"`
	Misfires   int `json:"misfires"`
}

type BindStat struct {
	Chord    Chord  `json:"chord"`
	Label    string `json:"label"`
	Pos      string `json:"pos"`
	Presses  int    `json:"presses"`
	Misfires int    `json:"misfires"`
}

type Mouse struct {
	Activations int     `json:"activations"`
	ActiveSec   float64 `json:"activeSec"`
	Clicks      int     `json:"clicks"`
}

type matrixPos struct {
	row int
	col int
}

type typedEntry struct {
	layer int
	pos   string
	at    time.Time
}

type pendingBind struct {
	ck     string
	family string
	layer  int
	pos    string
	at     time.Time
}

type tracker struct {
	status  string
	capture CaptureState
	current Session
	history []Session

	keymapErr string
	connErr   string
	keymap    *Keymap
	binds     map[string]hyprBind

	recordedDur time.Duration
	recSince    time.Time

	heldMods map[matrixPos]mods

	// Backspace attribution state; never persisted or served.
	buf        []typedEntry
	bkspRun    []typedEntry
	bkspCount  int
	bkspLast   time.Time
	bkspDownAt time.Time
	bkspBulk   bool

	pending *pendingBind

	mouseActive   bool
	mouseSince    time.Time
	mouseDur      time.Duration
	prevMouseBtns uint8
}

func newTracker() *tracker {
	return &tracker{
		status: statusIdle,
		capture: CaptureState{
			Drift: []string{},
		},
		current:  emptySession(),
		history:  []Session{},
		binds:    map[string]hyprBind{},
		heldMods: map[matrixPos]mods{},
	}
}

func emptySession() Session {
	return Session{
		Layers: map[string]Layer{},
		Binds:  []BindStat{},
	}
}

func normalizeSession(s *Session) {
	if s.Layers == nil {
		s.Layers = map[string]Layer{}
	}
	for k, l := range s.Layers {
		if l.Keys == nil {
			l.Keys = map[string]Cell{}
			s.Layers[k] = l
		}
	}
	if s.Binds == nil {
		s.Binds = []BindStat{}
	}
	for i := range s.Binds {
		if s.Binds[i].Chord.Mods == nil {
			s.Binds[i].Chord.Mods = []string{}
		}
	}
}

func cloneSession(s Session) Session {
	out := s
	out.Layers = make(map[string]Layer, len(s.Layers))
	for lk, lv := range s.Layers {
		km := make(map[string]Cell, len(lv.Keys))
		maps.Copy(km, lv.Keys)
		out.Layers[lk] = Layer{Presses: lv.Presses, Keys: km}
	}
	out.Binds = make([]BindStat, len(s.Binds))
	for i, b := range s.Binds {
		cp := b
		cp.Chord.Mods = slices.Clone(b.Chord.Mods)
		if cp.Chord.Mods == nil {
			cp.Chord.Mods = []string{}
		}
		out.Binds[i] = cp
	}
	slices.SortFunc(out.Binds, func(a, b BindStat) int {
		if c := cmp.Compare(b.Misfires, a.Misfires); c != 0 {
			return c
		}
		if c := cmp.Compare(b.Presses, a.Presses); c != 0 {
			return c
		}
		if c := cmp.Compare(a.Label, b.Label); c != 0 {
			return c
		}
		return cmp.Compare(a.Pos, b.Pos)
	})
	return out
}

func trimLabel(s string) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > maxLabelRunes {
		return string(r[:maxLabelRunes])
	}
	return s
}

func (t *tracker) setKeymap(km *Keymap, drift []string, errMsg string) {
	t.keymap = km
	if drift == nil {
		drift = []string{}
	}
	t.capture.Drift = slices.Clone(drift)
	t.keymapErr = errMsg
}

func (t *tracker) setBinds(binds map[string]hyprBind) {
	if binds == nil {
		t.binds = map[string]hyprBind{}
		return
	}
	t.binds = binds
}

func (t *tracker) setConnected(connected bool, errMsg string, ts time.Time) {
	t.capture.Connected = connected
	if !connected {
		if errMsg != "" {
			t.connErr = errMsg
		}
		t.closeTransient(ts)
	} else {
		t.connErr = ""
	}
}

func (t *tracker) start(label *string, locked bool, ts time.Time) {
	if label != nil {
		t.current.Label = trimLabel(*label)
	}
	if t.current.StartedAt == "" {
		t.current.StartedAt = ts.UTC().Format(time.RFC3339)
	}
	if locked {
		t.pauseClock(ts)
		t.closeTransient(ts)
		t.status = statusLocked
		return
	}
	if t.status != statusRecording {
		t.recSince = ts
		t.status = statusRecording
	}
}

func (t *tracker) stop(ts time.Time) {
	t.pauseClock(ts)
	t.commitBkspRun(ts, true)
	t.closeTransient(ts)
	t.capture.Connected = false
	if t.status == statusRecording || t.status == statusLocked {
		t.status = statusPaused
	}
}

func (t *tracker) setLocked(locked bool, ts time.Time) {
	if locked {
		if t.status == statusRecording {
			t.pauseClock(ts)
			t.commitBkspRun(ts, true)
			t.closeTransient(ts)
			t.capture.Connected = false
			t.status = statusLocked
		}
		return
	}
	if t.status == statusLocked {
		t.recSince = ts
		t.status = statusRecording
	}
}

func (t *tracker) reset(all bool, ts time.Time) {
	t.pauseClock(ts)
	t.commitBkspRun(ts, true)
	t.closeTransient(ts)

	if !all && t.current.Totals.Presses > 0 {
		archived := t.frozenCurrent(ts)
		archived.EndedAt = ts.UTC().Format(time.RFC3339)
		t.history = append([]Session{archived}, t.history...)
		if len(t.history) > maxHistory {
			t.history = t.history[:maxHistory]
		}
	}
	if all {
		t.history = []Session{}
	}

	t.current = emptySession()
	t.recordedDur = 0
	t.mouseDur = 0
	if t.status == statusRecording {
		t.current.StartedAt = ts.UTC().Format(time.RFC3339)
		t.recSince = ts
	}
}

func (t *tracker) pauseClock(ts time.Time) {
	if t.status == statusRecording && !t.recSince.IsZero() {
		if d := ts.Sub(t.recSince); d > 0 {
			t.recordedDur += d
		}
		t.recSince = time.Time{}
	}
}

func (t *tracker) closeTransient(ts time.Time) {
	if t.mouseActive {
		t.mouseDur += clampInterval(ts.Sub(t.mouseSince))
		t.mouseActive = false
		t.mouseSince = time.Time{}
	}
	clear(t.heldMods)
	t.buf = t.buf[:0]
	t.bkspRun = t.bkspRun[:0]
	t.bkspCount = 0
	t.bkspDownAt = time.Time{}
	t.bkspBulk = false
	t.pending = nil
	t.prevMouseBtns = 0
}

func (t *tracker) effectiveMods() mods {
	var m mods
	for _, hm := range t.heldMods {
		m |= hm
	}
	return m
}

func (t *tracker) handleFocus(ts time.Time) {
	if t.status != statusRecording {
		return
	}
	t.commitBkspRun(ts, true)
	t.buf = t.buf[:0]
	t.bkspBulk = false
}

func (t *tracker) handleMouseOff(ts time.Time) {
	if t.status != statusRecording || !t.mouseActive {
		return
	}
	t.mouseDur += clampInterval(ts.Sub(t.mouseSince))
	t.mouseActive = false
	t.mouseSince = time.Time{}
}

func (t *tracker) handleMouseReport(ev mouseReportEvent, ts time.Time) {
	if t.status != statusRecording {
		return
	}
	rising := ev.Buttons &^ t.prevMouseBtns
	t.prevMouseBtns = ev.Buttons
	if rising != 0 {
		t.current.Mouse.Clicks += bits.OnesCount8(rising)
		t.commitBkspRun(ts, true)
		t.buf = t.buf[:0]
		t.bkspBulk = false
		t.pending = nil
	}
	if ev.Motion {
		t.pending = nil
		if !t.mouseActive {
			t.mouseActive = true
			t.mouseSince = ts
			t.current.Mouse.Activations++
		}
	}
}

func (t *tracker) handleConsoleKey(ev consoleKeyEvent, ts time.Time) {
	if t.status != statusRecording {
		return
	}
	if ev.Row == vialMagic && ev.Col == vialMagic {
		return
	}
	mp := matrixPos{row: ev.Row, col: ev.Col}
	base, embedded, modOnly := resolveKeycode(ev.Keycode, ev.TapCount)

	if !ev.Pressed {
		delete(t.heldMods, mp)
		if base == kcBspace && !t.bkspDownAt.IsZero() {
			if ts.Sub(t.bkspDownAt) >= bkspHoldThreshold {
				t.bkspRun = t.bkspRun[:0]
				t.bkspCount = 0
				t.buf = t.buf[:0]
				t.bkspBulk = true
			}
			t.bkspDownAt = time.Time{}
		}
		return
	}

	if (len(t.bkspRun) > 0 || t.bkspCount > 0) && base != kcBspace {
		t.commitBkspRun(ts, true)
	}

	t.current.Totals.Presses++
	posStr := fmt.Sprintf("%d,%d", ev.Row, ev.Col)
	layer, credited := t.keymap.CreditLayer(ev.Row, ev.Col, ev.Keycode)
	if credited {
		t.creditCellPress(layer, posStr)
	}

	if modOnly {
		t.heldMods[mp] = embedded
		return
	}
	if isLayerOp(ev.Keycode, ev.TapCount) {
		return
	}

	activeMods := t.effectiveMods() | embedded
	nonShiftMods := activeMods & (ctrl | alt | super)

	if base == kcBspace && nonShiftMods == 0 {
		t.handleBackspacePress(ts)
		return
	}

	t.bkspBulk = false

	if c, ok := chordFromUsage(base, activeMods); ok {
		ck := chordKey(c)
		if hb, found := t.binds[ck]; found {
			t.buf = t.buf[:0]
			t.handleBindPress(ck, hb, layer, credited, posStr, ts)
			return
		}
	}

	t.pending = nil

	if nonShiftMods != 0 || isNavigationUsage(base) {
		t.buf = t.buf[:0]
		return
	}

	if isPrintableUsage(base) {
		t.current.Totals.Typed++
		if credited {
			if len(t.buf) > 0 && ts.Sub(t.buf[len(t.buf)-1].at) > typedIdleReset {
				t.buf = t.buf[:0]
			}
			if len(t.buf) >= maxTypedBuffer {
				copy(t.buf, t.buf[1:])
				t.buf[maxTypedBuffer-1] = typedEntry{layer: layer, pos: posStr, at: ts}
			} else {
				t.buf = append(t.buf, typedEntry{layer: layer, pos: posStr, at: ts})
			}
		}
		return
	}

	t.buf = t.buf[:0]
}

func isLayerOp(kc uint16, tapCount uint8) bool {
	if kc >= qkLyrTapMin && kc <= qkLyrTapMax {
		return tapCount == 0
	}
	return kc >= 0x5000 && kc <= 0x52FF
}

func (t *tracker) handleBackspacePress(ts time.Time) {
	t.current.Totals.Backspaces++
	t.pending = nil
	t.bkspDownAt = ts
	if t.bkspCount > 0 && ts.Sub(t.bkspLast) > bkspRunGap {
		t.commitBkspRun(ts, true)
	}
	t.bkspLast = ts
	if t.bkspBulk {
		return
	}
	if t.bkspCount == 0 && len(t.buf) > 0 && ts.Sub(t.buf[len(t.buf)-1].at) > typedIdleReset {
		t.buf = t.buf[:0]
	}
	t.bkspCount++
	if t.bkspCount > maxTypoRun {
		t.bkspRun = t.bkspRun[:0]
		t.bkspCount = 0
		t.buf = t.buf[:0]
		t.bkspBulk = true
		return
	}
	if len(t.buf) > 0 {
		top := t.buf[len(t.buf)-1]
		t.buf = t.buf[:len(t.buf)-1]
		t.bkspRun = append(t.bkspRun, top)
	}
}

func (t *tracker) commitBkspRun(ts time.Time, force bool) {
	if len(t.bkspRun) == 0 && t.bkspCount == 0 {
		return
	}
	if !t.bkspDownAt.IsZero() && ts.Sub(t.bkspDownAt) >= bkspHoldThreshold {
		t.bkspRun = t.bkspRun[:0]
		t.bkspCount = 0
		t.buf = t.buf[:0]
		t.bkspBulk = true
		return
	}
	if !force && ts.Sub(t.bkspLast) < bkspRunGap {
		return
	}
	if len(t.bkspRun) > 0 && t.bkspCount == len(t.bkspRun) {
		origin := t.bkspRun[len(t.bkspRun)-1]
		t.creditCellBackspaced(origin.layer, origin.pos)
		t.current.Totals.Corrections++
	}
	t.bkspRun = t.bkspRun[:0]
	t.bkspCount = 0
}

func (t *tracker) handleBindPress(ck string, hb hyprBind, layer int, credited bool, pos string, ts time.Time) {
	idx := t.findOrAddBind(hb, pos)
	t.current.Binds[idx].Presses++

	if t.pending != nil && ts.Sub(t.pending.at) <= misfireWindow {
		if t.pending.ck != ck && hb.Family != "" && t.pending.family == hb.Family {
			t.chargeBindMisfire(t.pending)
		}
	}
	pl := -1
	if credited {
		pl = layer
	}
	t.pending = &pendingBind{
		ck:     ck,
		family: hb.Family,
		layer:  pl,
		pos:    pos,
		at:     ts,
	}
}

func (t *tracker) findOrAddBind(hb hyprBind, pos string) int {
	ck := chordKey(hb.Chord)
	for i := range t.current.Binds {
		if chordKey(t.current.Binds[i].Chord) == ck && t.current.Binds[i].Pos == pos {
			return i
		}
	}
	t.current.Binds = append(t.current.Binds, BindStat{
		Chord: Chord{Mods: slices.Clone(hb.Chord.Mods), Key: hb.Chord.Key},
		Label: hb.Label,
		Pos:   pos,
	})
	return len(t.current.Binds) - 1
}

func (t *tracker) chargeBindMisfire(pb *pendingBind) {
	t.current.Totals.Misfires++
	for i := range t.current.Binds {
		if chordKey(t.current.Binds[i].Chord) == pb.ck && t.current.Binds[i].Pos == pb.pos {
			t.current.Binds[i].Misfires++
			break
		}
	}
	if pb.layer >= 0 {
		t.creditCellMisfire(pb.layer, pb.pos)
	}
}

func (t *tracker) creditCellPress(layer int, pos string) {
	lk := strconv.Itoa(layer)
	l, ok := t.current.Layers[lk]
	if !ok {
		l = Layer{Keys: map[string]Cell{}}
	}
	l.Presses++
	c := l.Keys[pos]
	c.Presses++
	l.Keys[pos] = c
	t.current.Layers[lk] = l
}

func (t *tracker) creditCellBackspaced(layer int, pos string) {
	lk := strconv.Itoa(layer)
	l, ok := t.current.Layers[lk]
	if !ok {
		return
	}
	c := l.Keys[pos]
	c.Backspaced++
	l.Keys[pos] = c
	t.current.Layers[lk] = l
}

func (t *tracker) creditCellMisfire(layer int, pos string) {
	lk := strconv.Itoa(layer)
	l, ok := t.current.Layers[lk]
	if !ok {
		return
	}
	c := l.Keys[pos]
	c.Misfires++
	l.Keys[pos] = c
	t.current.Layers[lk] = l
}

func (t *tracker) frozenCurrent(ts time.Time) Session {
	cur := cloneSession(t.current)
	dur := t.recordedDur
	if t.status == statusRecording && !t.recSince.IsZero() {
		if d := ts.Sub(t.recSince); d > 0 {
			dur += d
		}
	}
	cur.ElapsedSec = int(dur.Seconds())

	mdur := t.mouseDur
	if t.status == statusRecording && t.mouseActive {
		mdur += clampInterval(ts.Sub(t.mouseSince))
	}
	cur.Mouse.ActiveSec = math.Round(mdur.Seconds()*10) / 10
	return cur
}

func (t *tracker) snapshot(ts time.Time) Stats {
	t.commitBkspRun(ts, false)
	hist := make([]Session, len(t.history))
	for i, h := range t.history {
		hist[i] = cloneSession(h)
	}
	drift := slices.Clone(t.capture.Drift)
	if drift == nil {
		drift = []string{}
	}
	var errs []string
	if t.keymapErr != "" {
		errs = append(errs, t.keymapErr)
	}
	if t.connErr != "" {
		errs = append(errs, t.connErr)
	}
	st := Stats{
		Status: t.status,
		Capture: CaptureState{
			Connected: t.capture.Connected,
			Error:     strings.Join(errs, "; "),
			Drift:     drift,
		},
		Current: t.frozenCurrent(ts),
		History: hist,
	}
	body, err := json.Marshal(st)
	if err == nil {
		sum := sha256.Sum256(body)
		st.Version = hex.EncodeToString(sum[:])[:16]
	}
	return st
}

func clampInterval(d time.Duration) time.Duration {
	if d < 0 {
		return 0
	}
	if d > maxIntervalCap {
		return maxIntervalCap
	}
	return d
}
