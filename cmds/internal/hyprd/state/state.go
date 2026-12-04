// Package state stores hyprd runtime state behind a single mutex.
package state

import (
	"encoding/json"
	"maps"
	"slices"
	"sync"
	"time"

	"dotfiles/cmds/internal/config"
)

// State holds all hyprd runtime fields, guarded by a single RWMutex.
//
// Exported fields are JSON-serialized for subscriber event streams; always use accessor methods.
type State struct {
	mu     sync.RWMutex
	layout sync.Mutex

	Workspace          int                            `json:"workspace"`
	OccupiedWorkspaces []int                          `json:"occupied_workspaces"`
	Hidden             map[string]*HiddenState        `json:"hidden,omitempty"`
	DisplacedMasters   map[int]string                 `json:"displaced_masters,omitempty"`
	ThreeBody          map[int]*ThreeBodyState        `json:"three_body,omitempty"`
	ProjectPaths       map[int]string                 `json:"project_paths,omitempty"`
	Monocle            map[int]*MonocleState          `json:"monocle,omitempty"`
	SplitMarks         map[int]SplitMark              `json:"split_marks,omitempty"`
	ActiveSessions     map[int]string                 `json:"active_sessions,omitempty"`
	ScreenShare        bool                           `json:"screen_share"`
	BrowserQA          []BrowserQAWindow              `json:"browser_qa"`
	BrowserLayouts     map[string]BrowserLayoutWindow `json:"browser_layouts,omitempty"`
	pendingLaunches    map[string]time.Time           `json:"-"`
	arranging          map[int]bool                   `json:"-"`
	spawningBrowser    int                            `json:"-"`
	arrival            string                         `json:"-"`
	arrivalWS          int                            `json:"-"`
	display            Display
	config             *config.HyprConfig
}

func NewState(cfg *config.HyprConfig) *State {
	return &State{
		Workspace:          1,
		OccupiedWorkspaces: []int{},
		Hidden:             make(map[string]*HiddenState),
		DisplacedMasters:   make(map[int]string),
		ThreeBody:          make(map[int]*ThreeBodyState),
		ProjectPaths:       make(map[int]string),
		Monocle:            make(map[int]*MonocleState),
		SplitMarks:         make(map[int]SplitMark),
		ActiveSessions:     make(map[int]string),
		BrowserQA:          []BrowserQAWindow{},
		BrowserLayouts:     make(map[string]BrowserLayoutWindow),
		pendingLaunches:    make(map[string]time.Time),
		arranging:          make(map[int]bool),
		config:             cfg,
	}
}

// JSON returns the full state snapshot as JSON for subscriber event streams.
func (s *State) JSON() ([]byte, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return json.Marshal(s)
}

func (s *State) SetWorkspace(ws int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Workspace = ws
	if ws != s.arrivalWS {
		s.arrival = ""
	}
}

func (s *State) GetWorkspace() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Workspace
}

func (s *State) SetOccupied(workspaces []int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.OccupiedWorkspaces = workspaces
}

func (s *State) GetOccupied() []int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.Clone(s.OccupiedWorkspaces)
}

// SplitMark records the split preset and mfact last applied to a workspace.
type SplitMark struct {
	Preset string `json:"preset"`
	MFact  string `json:"mfact"`
}

func (s *State) SetSplitMark(ws int, mark SplitMark) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.SplitMarks[ws] = mark
}

func (s *State) GetSplitMark(ws int) SplitMark {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.SplitMarks[ws]
}

func (s *State) ClearSplitMark(ws int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.SplitMarks, ws)
}

func (s *State) SetScreenShare(active bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ScreenShare = active
}

func (s *State) GetScreenShare() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ScreenShare
}

// Display is the widest monitor and the profile resolved for it.
type Display struct {
	Monitor     string
	Description string
	PPI         float64
	Profile     config.DisplayProfile
}

func (s *State) SetDisplay(d Display) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.display = d
}

func (s *State) GetDisplay() Display {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.display
}

// Profile returns the active display profile, or the fallback before any monitor has been resolved.
func (s *State) Profile() config.DisplayProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.profile()
}

func (s *State) profile() config.DisplayProfile {
	if s.display.Monitor == "" {
		return s.config.Displays.Fallback()
	}
	return s.display.Profile
}

func (s *State) OuterGaps() config.OuterGaps {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.ScreenShare {
		return s.profile().GapsOut.Share
	}
	return s.profile().GapsOut.Normal
}

// BrowserQAWindow identifies one marked browser window and its dedicated workspace.
type BrowserQAWindow struct {
	Address   string `json:"address"`
	Title     string `json:"title"`
	Slot      int    `json:"slot"`
	Workspace string `json:"workspace"`
}

func (s *State) SetBrowserQA(windows []BrowserQAWindow) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.BrowserQA = append([]BrowserQAWindow{}, windows...)
}

func (s *State) GetBrowserQA() []BrowserQAWindow {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]BrowserQAWindow{}, s.BrowserQA...)
}

func (s *State) GetConfig() *config.HyprConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.config
}

// Restore loads previously serialized state while preserving the current config.
func (s *State) Restore(data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	var snap State
	if err := json.Unmarshal(data, &snap); err != nil {
		return err
	}

	s.Workspace = snap.Workspace
	s.OccupiedWorkspaces = snap.OccupiedWorkspaces
	s.ScreenShare = snap.ScreenShare
	s.BrowserQA = append([]BrowserQAWindow{}, snap.BrowserQA...)

	if snap.Hidden != nil {
		s.Hidden = snap.Hidden
	}
	if snap.DisplacedMasters != nil {
		s.DisplacedMasters = snap.DisplacedMasters
	}
	if snap.ThreeBody != nil {
		s.ThreeBody = snap.ThreeBody
	}
	if snap.ProjectPaths != nil {
		s.ProjectPaths = snap.ProjectPaths
	}
	if snap.Monocle != nil {
		maps.DeleteFunc(snap.Monocle, func(_ int, ms *MonocleState) bool { return ms == nil || !ms.Valid() })
		s.Monocle = snap.Monocle
	}
	if snap.SplitMarks != nil {
		s.SplitMarks = snap.SplitMarks
	}
	if snap.ActiveSessions != nil {
		s.ActiveSessions = snap.ActiveSessions
	}
	if snap.BrowserLayouts != nil {
		s.BrowserLayouts = snap.BrowserLayouts
	}
	if s.pendingLaunches == nil {
		s.pendingLaunches = make(map[string]time.Time)
	}

	return nil
}

// ReloadConfig swaps in a new HyprConfig during hot-reload.
func (s *State) ReloadConfig(cfg *config.HyprConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.config = cfg
}

// LockLayout serializes whole layout read-modify-write transitions; it is not reentrant.
func (s *State) LockLayout() { s.layout.Lock() }

// UnlockLayout releases the layout lock taken by LockLayout.
func (s *State) UnlockLayout() { s.layout.Unlock() }
