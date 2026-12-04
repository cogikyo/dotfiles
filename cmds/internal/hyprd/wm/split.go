package wm

import (
	"fmt"
	"slices"
	"strconv"

	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
)

// Split controls the master/slave mfact ratio via named presets from the display profile.
//
// Each workspace keeps its last-applied preset, or its configured start.
// master.mfact follows the active workspace's preset, so master nodes Hyprland creates there start at it.
type Split struct {
	hypr  *hypr.Client
	state *state.State
}

func NewSplit(h *hypr.Client, s *state.State) *Split {
	return &Split{hypr: h, state: s}
}

// Execute steps the active workspace's preset; "cycle" follows cycle.
// "wide" steps start, wide, then mobile if set; any other preset returns to start.
func (s *Split) Execute(flag string) (string, error) {
	win, err := s.hypr.ActiveWindow()
	if err != nil {
		return "", err
	}
	if win != nil && win.Floating {
		return "ignored: floating window", nil
	}
	ws, err := s.hypr.ActiveWorkspace()
	if err != nil {
		return "", err
	}

	current, _ := s.ratio(ws)
	start := s.start(ws)
	switch flag {
	case "cycle":
		return s.apply(ws, s.cycle(current, start))
	case "wide":
		next := start
		switch current {
		case start:
			next = "wide"
		case "wide":
			next = "mobile"
		}
		return s.apply(ws, next)
	case "default":
		return s.apply(ws, start)
	case "reapply", "-r":
		result, err := s.apply(ws, current)
		if err != nil {
			return "", err
		}
		windows.CenterCursor(s.hypr)
		return result, nil
	default:
		return "", fmt.Errorf("usage: split {cycle|wide|default|reapply}")
	}
}

// Reset applies the active workspace's starting preset.
func (s *Split) Reset() (string, error) {
	ws, err := s.hypr.ActiveWorkspace()
	if err != nil {
		return "", err
	}
	return s.apply(ws, s.start(ws))
}

// apply sets preset, or its start if unset, on ws, which must be the active workspace.
func (s *Split) apply(ws int, preset string) (string, error) {
	name, mfact := s.state.Profile().Split.Ratio(preset, s.state.GetConfig().Split.For(ws), s.state.GetScreenShare())
	if err := s.hypr.LayoutMsg(fmt.Sprintf("mfact exact %s", mfact)); err != nil {
		return "", fmt.Errorf("set mfact: %w", err)
	}
	s.state.SetSplitMark(ws, state.SplitMark{Preset: name, MFact: mfact})
	if err := s.seed(mfact); err != nil {
		return "", err
	}
	if err := windows.Refit(s.hypr, s.state, ws); err != nil {
		return "", fmt.Errorf("refit shadow: %w", err)
	}
	return fmt.Sprintf("split: %s (%s)", name, mfact), nil
}

// Reseed sets Hyprland's master.mfact to the active workspace's preset for the current share mode.
func (s *Split) Reseed() error {
	_, mfact := s.ratio(s.state.GetWorkspace())
	return s.seed(mfact)
}

// Refresh reapplies the active workspace's preset when its mark is stale.
//
// Monocle workspaces and floating or missing active windows are skipped and left stale.
func (s *Split) Refresh() error {
	ws := s.state.GetWorkspace()
	preset, mfact := s.ratio(ws)
	want := state.SplitMark{Preset: preset, MFact: mfact}
	if s.state.GetSplitMark(ws) == want || s.state.GetMonocle(ws) != nil {
		return nil
	}
	win, err := s.hypr.ActiveWindow()
	if err != nil {
		return err
	}
	if win == nil || win.Floating || win.Workspace.ID != ws {
		return nil
	}
	_, err = s.apply(ws, want.Preset)
	return err
}

// Preset returns the active workspace's preset name.
func (s *Split) Preset() string {
	name, _ := s.ratio(s.state.GetWorkspace())
	return name
}

// ratio returns ws's marked preset, falling back to its start, and its mfact.
func (s *Split) ratio(ws int) (name, mfact string) {
	return s.state.Profile().Split.Ratio(s.state.GetSplitMark(ws).Preset, s.state.GetConfig().Split.For(ws), s.state.GetScreenShare())
}

// start returns ws's configured start, or "even" when the profile leaves it unset.
func (s *Split) start(ws int) string {
	name, _ := s.state.Profile().Split.Ratio(s.state.GetConfig().Split.For(ws), "", s.state.GetScreenShare())
	return name
}

// cycle steps current through the set presets among narrow, even, and broad.
// The ring reverses when start is broad, and a preset off it returns start.
func (s *Split) cycle(current, start string) string {
	presets := s.state.Profile().Split.Presets(s.state.GetScreenShare())
	ring := slices.DeleteFunc([]string{"narrow", "even", "broad"}, func(name string) bool {
		return presets.Get(name) == ""
	})
	if start == "broad" {
		slices.Reverse(ring)
	}
	i := slices.Index(ring, current)
	if i < 0 {
		return start
	}
	return ring[(i+1)%len(ring)]
}

func (s *Split) seed(mfact string) error {
	f, err := strconv.ParseFloat(mfact, 64)
	if err != nil {
		return fmt.Errorf("split ratio %q: %w", mfact, err)
	}
	if err := s.hypr.SetMasterFactor(f); err != nil {
		return fmt.Errorf("seed mfact: %w", err)
	}
	return nil
}
