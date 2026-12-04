package state

import "maps"

// BrowserLayoutWindow is the live window tracked for a browser snapshot: a Hyprland address and a Firefox window ID.
type BrowserLayoutWindow struct {
	Address   string `json:"address"`
	WindowID  string `json:"window_id,omitempty"`
	Workspace int    `json:"workspace,omitempty"`
}

// GetBrowserLayout returns the tracked live window for a browser snapshot name.
func (s *State) GetBrowserLayout(name string) (BrowserLayoutWindow, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	win, ok := s.BrowserLayouts[name]
	return win, ok
}

// SetBrowserLayout associates a snapshot name with a live Hyprland address and Firefox window ID.
// Any other snapshot pointing at the same address or Firefox window ID is cleared.
func (s *State) SetBrowserLayout(name string, win BrowserLayoutWindow) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.BrowserLayouts == nil {
		s.BrowserLayouts = make(map[string]BrowserLayoutWindow)
	}
	for k, existing := range s.BrowserLayouts {
		if k == name {
			continue
		}
		if (win.Address != "" && existing.Address == win.Address) ||
			(win.WindowID != "" && existing.WindowID == win.WindowID) {
			delete(s.BrowserLayouts, k)
		}
	}
	s.BrowserLayouts[name] = win
}

// ClearBrowserLayout removes the tracked window for name.
func (s *State) ClearBrowserLayout(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.BrowserLayouts, name)
}

// AllBrowserLayouts returns a copy of every tracked browser layout window.
func (s *State) AllBrowserLayouts() map[string]BrowserLayoutWindow {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return maps.Clone(s.BrowserLayouts)
}

// BrowserLayoutByAddress finds the tracked browser layout owning addr, if any.
func (s *State) BrowserLayoutByAddress(addr string) (string, BrowserLayoutWindow, bool) {
	if addr == "" {
		return "", BrowserLayoutWindow{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for name, win := range s.BrowserLayouts {
		if win.Address == addr {
			return name, win, true
		}
	}
	return "", BrowserLayoutWindow{}, false
}

// SetSpawningBrowser increments or decrements the guard suppressing auto-park during Firefox window placement.
func (s *State) SetSpawningBrowser(on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if on {
		s.spawningBrowser++
		return
	}
	if s.spawningBrowser > 0 {
		s.spawningBrowser--
	}
}

// SpawningBrowser reports whether hyprd is currently creating and placing a browser window.
func (s *State) SpawningBrowser() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.spawningBrowser > 0
}
