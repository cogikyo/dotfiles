package main

import (
	"bytes"
	"context"
	encbin "encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testKeymap() *Keymap {
	km := &Keymap{Layers: make([][matrixRows][matrixCols]uint16, 16)}
	km.Layers[0][0][1] = kcLGui
	km.Layers[0][0][2] = kcLShift
	km.Layers[0][0][3] = parseQMKString("MO(1)")
	km.Layers[0][0][4] = kcLCtrl
	km.Layers[0][1][0] = parseQMKString("KC_D")
	km.Layers[0][1][2] = parseQMKString("KC_T")
	km.Layers[0][2][2] = parseQMKString("KC_E")
	km.Layers[0][3][0] = parseQMKString("KC_B")
	km.Layers[0][3][2] = parseQMKString("KC_S")
	km.Layers[0][4][2] = parseQMKString("KC_A")
	km.Layers[0][4][4] = kcEscape
	km.Layers[0][5][1] = kcBspace
	km.Layers[0][5][2] = kcSpace
	km.Layers[0][5][4] = kcEnter
	km.Layers[0][6][0] = parseQMKString("KC_H")
	km.Layers[0][6][2] = parseQMKString("KC_N")
	for c := range matrixCols {
		km.Layers[1][0][c] = kcTrns
		km.Layers[1][5][c] = kcTrns
	}
	km.Layers[1][1][3] = parseQMKString("LSFT(KC_4)")
	km.Layers[1][2][4] = parseQMKString("KC_LEFT")
	km.Layers[1][3][3] = parseQMKString("LSFT(KC_MINUS)")
	// Layer 2 repeats a layer 1 keycode, so presses credit the lowest layer.
	km.Layers[2][1][3] = parseQMKString("LSFT(KC_4)")
	for r := range matrixRows {
		for c := range matrixCols {
			km.Layers[15][r][c] = kcTrns
		}
	}
	km.Layers[15][0][1] = parseQMKString("KC_BTN1")
	return km
}

func tapKey(t *tracker, row, col int, kc uint16, at time.Time, hold time.Duration) {
	t.handleConsoleKey(consoleKeyEvent{Row: row, Col: col, Keycode: kc, Pressed: true}, at)
	t.handleConsoleKey(consoleKeyEvent{Row: row, Col: col, Keycode: kc, Pressed: false}, at.Add(hold))
}

func TestLayerCreditAndDrift(t *testing.T) {
	km := testKeymap()
	tr := newTracker()
	tr.setKeymap(km, nil, "")
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	tr.start(nil, false, now)

	tapKey(tr, 1, 2, parseQMKString("KC_T"), now.Add(10*time.Millisecond), 40*time.Millisecond)
	// (5,1) is KC_TRNS on layer 1, so Bksp under MO(1) credits layer 0.
	tr.handleConsoleKey(consoleKeyEvent{Row: 0, Col: 3, Keycode: parseQMKString("MO(1)"), Pressed: true}, now.Add(100*time.Millisecond))
	tapKey(tr, 5, 1, kcBspace, now.Add(120*time.Millisecond), 40*time.Millisecond)
	tapKey(tr, 1, 3, parseQMKString("LSFT(KC_4)"), now.Add(200*time.Millisecond), 40*time.Millisecond)
	tr.handleConsoleKey(consoleKeyEvent{Row: 0, Col: 3, Keycode: parseQMKString("MO(1)"), Pressed: false}, now.Add(260*time.Millisecond))
	// Credit follows the reported keycode, so KC_BTN1 at (0,1) credits layer 15.
	tapKey(tr, 0, 1, parseQMKString("KC_BTN1"), now.Add(300*time.Millisecond), 40*time.Millisecond)
	// A keycode on no layer counts in totals only.
	tapKey(tr, 4, 2, parseQMKString("KC_Z"), now.Add(400*time.Millisecond), 40*time.Millisecond)

	st := tr.snapshot(now.Add(2 * time.Second))
	if st.Current.Totals.Presses != 6 {
		t.Fatalf("totals.presses = %d, want 6", st.Current.Totals.Presses)
	}
	if got := st.Current.Layers["0"].Keys["5,1"].Presses; got != 1 {
		t.Fatalf("KC_TRNS fall-through layer 0 (5,1) presses = %d, want 1", got)
	}
	if _, ok := st.Current.Layers["1"].Keys["5,1"]; ok {
		t.Fatalf("KC_TRNS cell on layer 1 (5,1) should not be credited")
	}
	if got := st.Current.Layers["1"].Keys["1,3"].Presses; got != 1 {
		t.Fatalf("lowest-layer tie-break layer 1 (1,3) presses = %d, want 1", got)
	}
	if _, ok := st.Current.Layers["2"]; ok {
		t.Fatalf("layer 2 should not have presses when layer 1 matched first")
	}
	if got := st.Current.Layers["15"].Keys["0,1"].Presses; got != 1 {
		t.Fatalf("layer 15 (0,1) presses = %d, want 1", got)
	}

	vil := testKeymap()
	live := testKeymap()
	live.Layers[1][3][3] = parseQMKString("LGUI(KC_QUOTE)")
	drift := live.Diff(vil)
	if len(drift) != 1 || drift[0] != "1:3,3" {
		t.Fatalf("drift = %v, want [1:3,3]", drift)
	}
}

func TestBackspaceAttribution(t *testing.T) {
	km := testKeymap()
	base := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)

	t.Run("1-char typo", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 30*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(100*time.Millisecond), 50*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(250*time.Millisecond), 30*time.Millisecond)

		st := tr.snapshot(base.Add(time.Second))
		if st.Current.Totals.Backspaces != 1 || st.Current.Totals.Corrections != 1 {
			t.Fatalf("totals = %+v, want backspaces=1 corrections=1", st.Current.Totals)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 1 {
			t.Fatalf("T backspaced = %d, want 1", got)
		}
	})

	t.Run("origin-only 3-char run", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		// Three backspaces after T, E, H credit only T.
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 30*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(80*time.Millisecond), 30*time.Millisecond)
		tapKey(tr, 6, 0, parseQMKString("KC_H"), base.Add(150*time.Millisecond), 30*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(250*time.Millisecond), 40*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(350*time.Millisecond), 40*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(450*time.Millisecond), 40*time.Millisecond)
		tapKey(tr, 3, 2, parseQMKString("KC_S"), base.Add(600*time.Millisecond), 30*time.Millisecond)

		st := tr.snapshot(base.Add(time.Second))
		if st.Current.Totals.Backspaces != 3 || st.Current.Totals.Corrections != 1 {
			t.Fatalf("totals = %+v, want backspaces=3 corrections=1", st.Current.Totals)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 1 {
			t.Fatalf("origin T backspaced = %d, want 1", got)
		}
		if got := st.Current.Layers["0"].Keys["2,2"].Backspaced; got != 0 {
			t.Fatalf("collateral E backspaced = %d, want 0", got)
		}
		if got := st.Current.Layers["0"].Keys["6,0"].Backspaced; got != 0 {
			t.Fatalf("collateral H backspaced = %d, want 0", got)
		}
	})

	t.Run("run over 5 is bulk delete", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		ts := base
		for range 7 {
			tapKey(tr, 4, 2, parseQMKString("KC_A"), ts, 20*time.Millisecond)
			ts = ts.Add(50 * time.Millisecond)
		}
		for range 6 {
			tapKey(tr, 5, 1, kcBspace, ts, 40*time.Millisecond)
			ts = ts.Add(80 * time.Millisecond)
		}
		tapKey(tr, 3, 2, parseQMKString("KC_S"), ts.Add(100*time.Millisecond), 20*time.Millisecond)

		st := tr.snapshot(ts.Add(time.Second))
		if st.Current.Totals.Backspaces != 6 {
			t.Fatalf("backspaces = %d, want 6", st.Current.Totals.Backspaces)
		}
		if st.Current.Totals.Corrections != 0 {
			t.Fatalf("corrections = %d, want 0 for >5 bulk run", st.Current.Totals.Corrections)
		}
		if got := st.Current.Layers["0"].Keys["4,2"].Backspaced; got != 0 {
			t.Fatalf("A backspaced = %d, want 0", got)
		}
	})

	t.Run("short buffer plus 8 backspaces is bulk delete", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(60*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 3, 2, parseQMKString("KC_S"), base.Add(110*time.Millisecond), 20*time.Millisecond)
		ts := base.Add(200 * time.Millisecond)
		for range 8 {
			tapKey(tr, 5, 1, kcBspace, ts, 40*time.Millisecond)
			ts = ts.Add(80 * time.Millisecond)
		}
		tapKey(tr, 4, 2, parseQMKString("KC_A"), ts.Add(100*time.Millisecond), 20*time.Millisecond)

		st := tr.snapshot(ts.Add(time.Second))
		if st.Current.Totals.Backspaces != 8 {
			t.Fatalf("backspaces = %d, want 8", st.Current.Totals.Backspaces)
		}
		if st.Current.Totals.Corrections != 0 {
			t.Fatalf("corrections = %d, want 0 for 3-char buf + 8 backspaces", st.Current.Totals.Corrections)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 0 {
			t.Fatalf("T backspaced = %d, want 0", got)
		}
	})

	t.Run("te plus 4 backspaces deletes past buffer and is uncharged", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(60*time.Millisecond), 20*time.Millisecond)
		ts := base.Add(150 * time.Millisecond)
		for range 4 {
			tapKey(tr, 5, 1, kcBspace, ts, 40*time.Millisecond)
			ts = ts.Add(80 * time.Millisecond)
		}
		tapKey(tr, 4, 2, parseQMKString("KC_A"), ts.Add(100*time.Millisecond), 20*time.Millisecond)

		st := tr.snapshot(ts.Add(time.Second))
		if st.Current.Totals.Backspaces != 4 {
			t.Fatalf("backspaces = %d, want 4", st.Current.Totals.Backspaces)
		}
		if st.Current.Totals.Corrections != 0 {
			t.Fatalf("corrections = %d, want 0 when backspaces exceed tracked buffer", st.Current.Totals.Corrections)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 0 {
			t.Fatalf("T backspaced = %d, want 0", got)
		}
		if got := st.Current.Layers["0"].Keys["2,2"].Backspaced; got != 0 {
			t.Fatalf("E backspaced = %d, want 0", got)
		}
	})

	t.Run("tes plus 2 backspaces charges E", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(60*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 3, 2, parseQMKString("KC_S"), base.Add(110*time.Millisecond), 20*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(200*time.Millisecond), 40*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(280*time.Millisecond), 40*time.Millisecond)
		tapKey(tr, 4, 2, parseQMKString("KC_A"), base.Add(400*time.Millisecond), 20*time.Millisecond)

		st := tr.snapshot(base.Add(2 * time.Second))
		if st.Current.Totals.Backspaces != 2 || st.Current.Totals.Corrections != 1 {
			t.Fatalf("totals = %+v, want backspaces=2 corrections=1", st.Current.Totals)
		}
		if got := st.Current.Layers["0"].Keys["2,2"].Backspaced; got != 1 {
			t.Fatalf("E backspaced = %d, want 1", got)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 0 {
			t.Fatalf("T backspaced = %d, want 0", got)
		}
		if got := st.Current.Layers["0"].Keys["3,2"].Backspaced; got != 0 {
			t.Fatalf("S backspaced = %d, want 0", got)
		}
	})

	t.Run("held backspace >= 450ms is bulk delete", func(t *testing.T) {
		tr := newTracker()
		tr.setKeymap(km, nil, "")
		tr.start(nil, false, base)
		tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 30*time.Millisecond)
		tapKey(tr, 5, 1, kcBspace, base.Add(100*time.Millisecond), 460*time.Millisecond)
		tapKey(tr, 2, 2, parseQMKString("KC_E"), base.Add(700*time.Millisecond), 30*time.Millisecond)

		st := tr.snapshot(base.Add(2 * time.Second))
		if st.Current.Totals.Backspaces != 1 || st.Current.Totals.Corrections != 0 {
			t.Fatalf("totals = %+v, want backspaces=1 corrections=0", st.Current.Totals)
		}
		if got := st.Current.Layers["0"].Keys["1,2"].Backspaced; got != 0 {
			t.Fatalf("T backspaced = %d, want 0", got)
		}
	})

	t.Run("buffer resets on nav, focus, click, enter, idle", func(t *testing.T) {
		cases := []struct {
			name  string
			reset func(tr *tracker, ts time.Time) time.Time
		}{
			{"enter", func(tr *tracker, ts time.Time) time.Time {
				tapKey(tr, 5, 4, kcEnter, ts, 30*time.Millisecond)
				return ts.Add(80 * time.Millisecond)
			}},
			{"arrow", func(tr *tracker, ts time.Time) time.Time {
				tapKey(tr, 2, 4, parseQMKString("KC_LEFT"), ts, 30*time.Millisecond)
				return ts.Add(80 * time.Millisecond)
			}},
			{"focus", func(tr *tracker, ts time.Time) time.Time {
				tr.handleFocus(ts)
				return ts.Add(80 * time.Millisecond)
			}},
			{"mouse_click", func(tr *tracker, ts time.Time) time.Time {
				tr.handleMouseReport(mouseReportEvent{Buttons: 1}, ts)
				tr.handleMouseReport(mouseReportEvent{Buttons: 0}, ts.Add(30*time.Millisecond))
				return ts.Add(80 * time.Millisecond)
			}},
			{"idle_4s", func(tr *tracker, ts time.Time) time.Time {
				return ts.Add(5 * time.Second)
			}},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				tr := newTracker()
				tr.setKeymap(km, nil, "")
				tr.start(nil, false, base)
				tapKey(tr, 1, 2, parseQMKString("KC_T"), base.Add(10*time.Millisecond), 30*time.Millisecond)
				after := tc.reset(tr, base.Add(100*time.Millisecond))
				tapKey(tr, 5, 1, kcBspace, after, 40*time.Millisecond)
				st := tr.snapshot(after.Add(2 * time.Second))
				if st.Current.Totals.Corrections != 0 {
					t.Fatalf("%s: corrections = %d, want 0", tc.name, st.Current.Totals.Corrections)
				}
			})
		}
	})
}

func TestBindFamilyAndMisfires(t *testing.T) {
	luaSrc := `
alt("A", "Editor", "hyprd three-body editor")
alt("C", "Agents", "hyprd three-body agents")
keyboard(svalboard, function()
	super("S", "Workspace 1 (chat)", "hyprd ws 1")
	super("E", "Workspace 2 (misc)", "hyprd ws 2")
	super("T", "Workspace 3 (work)", "hyprd ws 3")
	super("B", "Toggle monocle", "hyprd monocle")
end)
keyboard(laptop, function()
	super("S", "Toggle shadow", "hyprd shadow")
end)
`
	sval, nonSval := parseBindsLua(luaSrc)
	if nonSval["super:s"] != true {
		t.Fatalf("expected laptop super:s in nonSval")
	}
	wsFam1 := bindFamily(sval["super:t"].dispatcher, sval["super:t"].arg)
	wsFam2 := bindFamily(sval["super:e"].dispatcher, sval["super:e"].arg)
	monFam := bindFamily(sval["super:b"].dispatcher, sval["super:b"].arg)
	if wsFam1 != "hyprd:ws" || wsFam2 != "hyprd:ws" {
		t.Fatalf("ws families = %q, %q; want hyprd:ws", wsFam1, wsFam2)
	}
	if monFam != "hyprd:monocle" {
		t.Fatalf("monocle family = %q, want hyprd:monocle", monFam)
	}

	km := testKeymap()
	tr := newTracker()
	tr.setKeymap(km, nil, "")
	tr.setBinds(map[string]hyprBind{
		"super:t": {Chord: Chord{Mods: []string{"super"}, Key: "t"}, Label: "Workspace 3 (work)", Family: wsFam1},
		"super:e": {Chord: Chord{Mods: []string{"super"}, Key: "e"}, Label: "Workspace 2 (misc)", Family: wsFam2},
		"super:s": {Chord: Chord{Mods: []string{"super"}, Key: "s"}, Label: "Workspace 1 (chat)", Family: wsFam1},
		"super:b": {Chord: Chord{Mods: []string{"super"}, Key: "b"}, Label: "Toggle monocle", Family: monFam},
	})

	base := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	tr.start(nil, false, base)

	pressSuper := func(row, col int, kc uint16, at time.Time) {
		tr.handleConsoleKey(consoleKeyEvent{Row: 0, Col: 1, Keycode: kcLGui, Pressed: true}, at)
		tapKey(tr, row, col, kc, at.Add(20*time.Millisecond), 30*time.Millisecond)
		tr.handleConsoleKey(consoleKeyEvent{Row: 0, Col: 1, Keycode: kcLGui, Pressed: false}, at.Add(70*time.Millisecond))
	}

	// The only misfire: Super+T, then Super+E in its family, across a focus event.
	pressSuper(1, 2, parseQMKString("KC_T"), base)
	tr.handleFocus(base.Add(150 * time.Millisecond))
	pressSuper(2, 2, parseQMKString("KC_E"), base.Add(600*time.Millisecond))

	// A plain key between binds clears the pending bind.
	tapKey(tr, 4, 2, parseQMKString("KC_A"), base.Add(900*time.Millisecond), 30*time.Millisecond)
	pressSuper(3, 2, parseQMKString("KC_S"), base.Add(1200*time.Millisecond))

	// Repeating the same bind is never a misfire.
	pressSuper(3, 0, parseQMKString("KC_B"), base.Add(5*time.Second))
	pressSuper(3, 0, parseQMKString("KC_B"), base.Add(5800*time.Millisecond))

	// Pointer motion between binds clears the pending bind.
	pressSuper(1, 2, parseQMKString("KC_T"), base.Add(8*time.Second))
	tr.handleMouseReport(mouseReportEvent{Motion: true}, base.Add(8300*time.Millisecond))
	pressSuper(2, 2, parseQMKString("KC_E"), base.Add(8700*time.Millisecond))

	// Binds more than 2s apart are never a misfire.
	pressSuper(1, 2, parseQMKString("KC_T"), base.Add(12*time.Second))
	pressSuper(2, 2, parseQMKString("KC_E"), base.Add(14500*time.Millisecond))

	st := tr.snapshot(base.Add(16 * time.Second))
	if st.Current.Totals.Misfires != 1 {
		t.Fatalf("totals.misfires = %d, want 1 (binds=%+v)", st.Current.Totals.Misfires, st.Current.Binds)
	}
	if got := st.Current.Layers["0"].Keys["1,2"].Misfires; got != 1 {
		t.Fatalf("cell (1,2) misfires = %d, want 1", got)
	}
	if got := st.Current.Layers["0"].Keys["3,0"].Misfires; got != 0 {
		t.Fatalf("cell (3,0) misfires = %d, want 0 (same bind repeat)", got)
	}
	if got := st.Current.Layers["0"].Keys["2,2"].Misfires; got != 0 {
		t.Fatalf("cell (2,2) misfires = %d, want 0", got)
	}
}

func TestFallbackErrorSurvivesConnect(t *testing.T) {
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	tr := newTracker()
	fallbackErr := "live keymap read failed (using svalboard.vil): busy"
	tr.setKeymap(testKeymap(), nil, fallbackErr)
	tr.start(nil, false, now)

	tr.setConnected(true, "", now.Add(10*time.Millisecond))
	st := tr.snapshot(now.Add(20 * time.Millisecond))
	if !st.Capture.Connected {
		t.Fatalf("expected connected=true")
	}
	if st.Capture.Error != fallbackErr {
		t.Fatalf("capture.error = %q, want %q preserved after connect", st.Capture.Error, fallbackErr)
	}

	tr.setConnected(false, "svalboard console disconnected", now.Add(30*time.Millisecond))
	st2 := tr.snapshot(now.Add(40 * time.Millisecond))
	if !strings.Contains(st2.Capture.Error, fallbackErr) || !strings.Contains(st2.Capture.Error, "svalboard console disconnected") {
		t.Fatalf("capture.error = %q, want both keymap and connection errors", st2.Capture.Error)
	}
	tr.setConnected(true, "", now.Add(50*time.Millisecond))
	st3 := tr.snapshot(now.Add(60 * time.Millisecond))
	if st3.Capture.Error != fallbackErr {
		t.Fatalf("capture.error after reconnect = %q, want %q", st3.Capture.Error, fallbackErr)
	}
}

func TestViaReadMatchingSkipsCrossedReplies(t *testing.T) {
	cmd := []byte{viaGetBuffer, 0x00, 0x38, 0x1c}
	otherCmd := make([]byte, viaPacketLen)
	otherCmd[0] = 0x02
	otherCmd[1] = 0x03

	crossedBuf := make([]byte, viaPacketLen)
	crossedBuf[0] = viaGetBuffer
	crossedBuf[1] = 0x00
	crossedBuf[2] = 0x1c // wrong offset
	crossedBuf[3] = 0x1c
	crossedBuf[4] = 0xAA

	matchBuf := make([]byte, viaPacketLen)
	copy(matchBuf[:4], cmd)
	matchBuf[4] = 0x55

	queue := [][]byte{otherCmd, crossedBuf, matchBuf}
	idx := 0
	got, err := viaReadMatching(func(int) ([]byte, error) {
		if idx >= len(queue) {
			return nil, errors.New("unexpected extra read")
		}
		p := queue[idx]
		idx++
		return p, nil
	}, cmd, 200*time.Millisecond)
	if err != nil {
		t.Fatalf("viaReadMatching err = %v", err)
	}
	if got[4] != 0x55 {
		t.Fatalf("returned payload[4] = 0x%02x, want 0x55 (skipped crossed replies)", got[4])
	}

	_, err = viaReadMatching(func(int) ([]byte, error) {
		time.Sleep(5 * time.Millisecond)
		return crossedBuf, nil
	}, cmd, 30*time.Millisecond)
	if err == nil {
		t.Fatalf("expected timeout when only mismatched 0x12 replies arrive")
	}
}

func TestStartStopSerialized(t *testing.T) {
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	inReadLive := make(chan struct{}, 4)
	releaseReadLive := make(chan struct{})
	var readCalls atomic.Int32
	var hidActive atomic.Bool

	svc := newStatsService(statsDeps{
		now:      func() time.Time { return now },
		discover: func() svalNodes { return svalNodes{vial: "fake"} },
		readLive: func(string) (*Keymap, error) {
			readCalls.Add(1)
			inReadLive <- struct{}{}
			<-releaseReadLive
			return testKeymap(), nil
		},
		loadBinds: func(string) map[string]hyprBind { return map[string]hyprBind{} },
		isLocked:  func() bool { return false },
		runHID: func(ctx context.Context, _ func(captureEvent)) {
			hidActive.Store(true)
			<-ctx.Done()
			hidActive.Store(false)
		},
		runHypr: func(ctx context.Context, _ func(hyprEvent)) { <-ctx.Done() },
	})
	defer svc.Close()

	startDone := make(chan Stats, 1)
	go func() { startDone <- svc.Start(nil) }()
	<-inReadLive

	// Stop arrives while Start blocks in refreshInputs, so Stop must wait.
	stopDone := make(chan Stats, 1)
	go func() { stopDone <- svc.Stop() }()
	time.Sleep(20 * time.Millisecond)
	close(releaseReadLive)

	<-startDone
	stopSt := <-stopDone
	if stopSt.Status != statusPaused {
		t.Fatalf("status after serialized Stop = %q, want paused", stopSt.Status)
	}
	if hidActive.Load() {
		t.Fatalf("HID capture still active after Stop")
	}
	if got := svc.Snapshot().Status; got != statusPaused {
		t.Fatalf("final status = %q, want paused", got)
	}
	if readCalls.Load() != 1 {
		t.Fatalf("readLive calls = %d, want 1", readCalls.Load())
	}
}

func TestMouseAndParsers(t *testing.T) {
	ev, ok := parseConsoleLine("KL: kc: 0x0221, col:  3, row:  1, pressed: 1, time: 12345, int: 0, count: 0")
	if !ok || ev.Key == nil || ev.Key.Keycode != 0x0221 || ev.Key.Row != 1 || ev.Key.Col != 3 || !ev.Key.Pressed {
		t.Fatalf("unexpected KL parse: %+v ok=%v", ev, ok)
	}
	off, ok := parseConsoleLine("process_record - mh_auto_buttons: off")
	if !ok || !off.MouseOff {
		t.Fatalf("expected MouseOff parse, got %+v ok=%v", off, ok)
	}

	pkt := make([]byte, 12)
	pkt[0] = mouseReportID
	pkt[1] = 0x01
	encbin.LittleEndian.PutUint16(pkt[4:6], uint16(0xFFFC)) // -4
	mr, ok := parseMouseReport(pkt)
	if !ok || mr.Buttons != 1 || !mr.Motion {
		t.Fatalf("unexpected mouse parse: %+v ok=%v", mr, ok)
	}

	tr := newTracker()
	tr.setKeymap(testKeymap(), nil, "")
	base := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	tr.start(nil, false, base)
	tr.handleMouseReport(mouseReportEvent{Motion: true}, base.Add(1*time.Second))
	tr.handleMouseReport(mouseReportEvent{Buttons: 1, Motion: true}, base.Add(1500*time.Millisecond))
	tr.handleMouseReport(mouseReportEvent{Buttons: 0}, base.Add(1600*time.Millisecond))
	tr.handleMouseOff(base.Add(2200 * time.Millisecond))

	st := tr.snapshot(base.Add(3 * time.Second))
	if st.Current.Mouse.Activations != 1 || st.Current.Mouse.Clicks != 1 || st.Current.Mouse.ActiveSec != 1.2 {
		t.Fatalf("mouse = %+v, want activations=1 clicks=1 activeSec=1.2", st.Current.Mouse)
	}
}

func TestResetArchivesAndPersists(t *testing.T) {
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "keys", "stats.json")
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	var hidOpens atomic.Int32

	deps := statsDeps{
		statePath: stateFile,
		now:       func() time.Time { return now },
		discover:  func() svalNodes { return svalNodes{vial: "fake"} },
		readLive:  func(string) (*Keymap, error) { return testKeymap(), nil },
		loadBinds: func(string) map[string]hyprBind { return map[string]hyprBind{} },
		isLocked:  func() bool { return false },
		runHID: func(ctx context.Context, emit func(captureEvent)) {
			hidOpens.Add(1)
			<-ctx.Done()
		},
		runHypr: func(ctx context.Context, emit func(hyprEvent)) {
			<-ctx.Done()
		},
	}

	svc := newStatsService(deps)
	label := "typing"
	st := svc.Start(&label)
	if st.Status != statusRecording || st.Current.Label != "typing" {
		t.Fatalf("after start: status=%q label=%q", st.Status, st.Current.Label)
	}

	svc.handleCaptureEvent(captureEvent{
		Key: &consoleKeyEvent{Row: 1, Col: 2, Keycode: parseQMKString("KC_T"), Pressed: true},
		At:  now.Add(10 * time.Second),
	})
	now = now.Add(65 * time.Second)
	st = svc.Reset(false)
	if st.Status != statusRecording {
		t.Fatalf("after reset: status=%q, want recording (unchanged)", st.Status)
	}
	if st.Current.Totals.Presses != 0 {
		t.Fatalf("after reset: current presses=%d, want 0", st.Current.Totals.Presses)
	}
	if len(st.History) != 1 || st.History[0].Label != "typing" || st.History[0].Totals.Presses != 1 || st.History[0].ElapsedSec != 65 || st.History[0].EndedAt == "" {
		t.Fatalf("unexpected archived history: %+v", st.History)
	}

	info, err := os.Stat(stateFile)
	if err != nil {
		t.Fatalf("stat state file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("state file perms = %o, want 0600", info.Mode().Perm())
	}

	svc.Close()

	svc2 := newStatsService(deps)
	defer svc2.Close()
	st2 := svc2.Snapshot()
	if st2.Status != statusPaused {
		t.Fatalf("restored status = %q, want paused", st2.Status)
	}
	if len(st2.History) != 1 || st2.History[0].Label != "typing" {
		t.Fatalf("restored history = %+v", st2.History)
	}

	st3 := svc2.Reset(true)
	if st3.Status != statusPaused || len(st3.History) != 0 {
		t.Fatalf("after reset all: status=%q history=%d", st3.Status, len(st3.History))
	}
}

func TestLockStopsHIDAndIgnoresInput(t *testing.T) {
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	var hidActive atomic.Bool
	hidStarted := make(chan struct{}, 4)
	hidStopped := make(chan struct{}, 4)

	deps := statsDeps{
		now:       func() time.Time { return now },
		discover:  func() svalNodes { return svalNodes{vial: "fake"} },
		readLive:  func(string) (*Keymap, error) { return testKeymap(), nil },
		loadBinds: func(string) map[string]hyprBind { return map[string]hyprBind{} },
		isLocked:  func() bool { return false },
		runHID: func(ctx context.Context, emit func(captureEvent)) {
			hidActive.Store(true)
			hidStarted <- struct{}{}
			<-ctx.Done()
			hidActive.Store(false)
			hidStopped <- struct{}{}
		},
		runHypr: func(ctx context.Context, emit func(hyprEvent)) {
			<-ctx.Done()
		},
	}

	svc := newStatsService(deps)
	defer svc.Close()

	svc.Start(nil)
	<-hidStarted

	locked := true
	svc.handleHyprEvent(hyprEvent{Locked: &locked, At: now.Add(5 * time.Second)})
	<-hidStopped
	if hidActive.Load() {
		t.Fatalf("HID still active while locked")
	}
	svc.handleCaptureEvent(captureEvent{
		Key: &consoleKeyEvent{Row: 1, Col: 2, Keycode: parseQMKString("KC_T"), Pressed: true},
		At:  now.Add(6 * time.Second),
	})
	if st := svc.Snapshot(); st.Status != statusLocked || st.Current.Totals.Presses != 0 {
		t.Fatalf("locked state = %+v", st)
	}

	unlocked := false
	svc.handleHyprEvent(hyprEvent{Locked: &unlocked, At: now.Add(10 * time.Second)})
	<-hidStarted
	if st := svc.Snapshot(); st.Status != statusRecording {
		t.Fatalf("after unlock status = %q, want recording", st.Status)
	}

	if st := svc.Stop(); st.Status != statusPaused {
		t.Fatalf("after stop status = %q, want paused", st.Status)
	}
	<-hidStopped
	if hidActive.Load() {
		t.Fatalf("HID still active after stop")
	}
}

func TestHTTPMembraneAndRoutes(t *testing.T) {
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	svc := newStatsService(statsDeps{
		now:       func() time.Time { return now },
		discover:  func() svalNodes { return svalNodes{vial: "fake"} },
		readLive:  func(string) (*Keymap, error) { return testKeymap(), nil },
		loadBinds: func(string) map[string]hyprBind { return map[string]hyprBind{} },
		isLocked:  func() bool { return false },
		runHID:    func(ctx context.Context, _ func(captureEvent)) { <-ctx.Done() },
		runHypr:   func(ctx context.Context, _ func(hyprEvent)) { <-ctx.Done() },
	})
	defer svc.Close()

	mux := http.NewServeMux()
	svc.registerRoutes(mux, "127.0.0.1:42070")

	badCases := []struct {
		name    string
		method  string
		path    string
		host    string
		headers map[string]string
	}{
		{"bad_host", "GET", "/api/stats", "evil.example:42070", nil},
		{"bad_port", "GET", "/api/stats", "127.0.0.1:9999", nil},
		{"foreign_origin", "POST", "/api/stats/reset", "127.0.0.1:42070", map[string]string{"Origin": "https://evil.example"}},
		{"cross_site", "POST", "/api/stats/start", "127.0.0.1:42070", map[string]string{"Sec-Fetch-Site": "cross-site"}},
	}
	for _, tc := range badCases {
		req := httptest.NewRequest(tc.method, "http://"+tc.host+tc.path, nil)
		req.Host = tc.host
		for k, v := range tc.headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: status=%d, want 403", tc.name, rec.Code)
		}
		if rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("%s: unexpected CORS header", tc.name)
		}
	}

	req := httptest.NewRequest("GET", "http://127.0.0.1:42070/api/stats", nil)
	req.Host = "127.0.0.1:42070"
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/stats status=%d, want 200", rec.Code)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", rec.Header().Get("Cache-Control"))
	}
	var st Stats
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal stats: %v", err)
	}
	if st.Status != statusIdle || st.Version == "" {
		t.Fatalf("unexpected initial stats: %+v", st)
	}

	req204 := httptest.NewRequest("GET", "http://127.0.0.1:42070/api/stats?v="+st.Version, nil)
	req204.Host = "127.0.0.1:42070"
	rec204 := httptest.NewRecorder()
	mux.ServeHTTP(rec204, req204)
	if rec204.Code != http.StatusNoContent {
		t.Fatalf("GET ?v= status=%d, want 204", rec204.Code)
	}

	big := `{"label":"` + strings.Repeat("a", 5000) + `"}`
	reqBig := httptest.NewRequest("POST", "http://127.0.0.1:42070/api/stats/start", strings.NewReader(big))
	reqBig.Host = "127.0.0.1:42070"
	recBig := httptest.NewRecorder()
	mux.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusBadRequest {
		t.Fatalf("oversized POST status=%d, want 400", recBig.Code)
	}
}

func TestSchemaMatchesApprovedFixtures(t *testing.T) {
	tr := newTracker()
	raw, err := json.Marshal(tr.snapshot(time.Unix(0, 0)))
	if err != nil {
		t.Fatalf("marshal empty: %v", err)
	}
	if bytes.Contains(raw, []byte("null")) {
		t.Fatalf("empty stats JSON contains null: %s", raw)
	}

	for _, path := range []string{"/tmp/opencode/keystats/stats.json", "/tmp/opencode/keystats/stats-empty.json"} {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var st Stats
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&st); err != nil {
			t.Fatalf("fixture %s failed strict decode: %v", path, err)
		}
	}
}

func TestVilKeymapParsesRealBoard(t *testing.T) {
	path := filepath.Join("..", "..", "..", "share", "keyboards", "svalboard.vil")
	km, err := loadVilKeymap(path)
	if err != nil {
		t.Fatalf("load svalboard.vil: %v", err)
	}
	if len(km.Layers) != 16 {
		t.Fatalf("layers = %d, want 16", len(km.Layers))
	}
	checks := []struct {
		l, r, c int
		want    uint16
	}{
		{0, 0, 3, 0x5221},  // MO(1)
		{0, 5, 0, 0x5222},  // MO(2)
		{0, 5, 1, 0x002A},  // KC_BSPACE
		{1, 1, 0, 0x5700},  // TD(0)
		{1, 1, 3, 0x0221},  // LSFT(KC_4)
		{1, 7, 1, 0x114E},  // RCTL(KC_PGDOWN)
		{2, 3, 1, 0x034E},  // C_S(KC_PGDOWN)
		{2, 4, 3, 0x053A},  // LCA(KC_F1)
		{14, 1, 2, 0x7E11}, // USER17
		{15, 0, 1, 0x00D1}, // KC_BTN1
		{15, 1, 4, 0x7E0D}, // USER13
		{15, 5, 3, 0x01E1}, // LCTL(KC_LSHIFT)
	}
	for _, ch := range checks {
		if got := km.Layers[ch.l][ch.r][ch.c]; got != ch.want {
			t.Fatalf("layer %d (%d,%d) = 0x%04x, want 0x%04x", ch.l, ch.r, ch.c, got, ch.want)
		}
	}
}
