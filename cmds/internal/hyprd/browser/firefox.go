package browser

import (
	"fmt"
	"strings"

	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
)

const (
	firefoxBinary = "firefox-developer-edition"
	firefoxNewtab = "http://localhost:42069"
)

var (
	firefoxTitleSuffixes = []string{
		" — Firefox Developer Edition",
		" — Mozilla Firefox",
	}
	// trivialBrowserURLs mark single-tab blank or new-tab windows, which `browser windows` hides without --all.
	trivialBrowserURLs = map[string]struct{}{
		"":                        {},
		"about:blank":             {},
		"about:home":              {},
		"about:newtab":            {},
		"http://localhost:42069":  {},
		"http://localhost:42069/": {},
	}
)

type firefoxOpenTarget struct {
	Window             hypr.Window
	WorkspaceID        int
	NeedsThreeBodySwap bool
}

func (b *Browser) browserCommandParts() []string {
	return []string{firefoxBinary}
}

func (b *Browser) activeFirefoxWindow() *hypr.Window {
	if b.hypr == nil {
		return nil
	}
	active, err := b.hypr.ActiveWindow()
	if err != nil || active == nil {
		return nil
	}
	if !IsFirefoxWindow(*active) {
		return nil
	}
	return active
}

func (b *Browser) focusedWorkspaceFirefoxOpenTarget() (firefoxOpenTarget, bool) {
	if b.hypr == nil {
		return firefoxOpenTarget{}, false
	}
	workspaceID, err := b.currentWorkspaceID()
	if err != nil {
		return firefoxOpenTarget{}, false
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return firefoxOpenTarget{}, false
	}
	return firefoxOpenTargetForWorkspace(clients, workspaceID, b.threeBodyState(workspaceID))
}

// currentWorkspaceID returns the workspace that should own an external browser open.
func (b *Browser) currentWorkspaceID() (int, error) {
	if b.hypr == nil {
		return 0, fmt.Errorf("no hyprland client")
	}
	active, err := b.hypr.ActiveWindow()
	if err == nil && active != nil && active.Workspace.ID > 0 {
		return active.Workspace.ID, nil
	}
	monitor, err := b.hypr.FocusedMonitor()
	if err != nil {
		return 0, err
	}
	if monitor == nil {
		return 0, fmt.Errorf("no focused monitor")
	}
	return monitor.ActiveWS.ID, nil
}

func (b *Browser) threeBodyState(workspaceID int) *state.ThreeBodyState {
	if b.state == nil {
		return nil
	}
	return b.state.GetThreeBody(workspaceID)
}

// firefoxOpenTargetForWorkspace chooses the Firefox instance owned by workspaceID.
//
// Three-body state wins over stray visible Firefox windows.
// Shadow, active, and master addresses define workspace ownership.
// It never falls back to a Firefox window from another workspace.
func firefoxOpenTargetForWorkspace(clients []hypr.Window, workspaceID int, threeBody *state.ThreeBodyState) (firefoxOpenTarget, bool) {
	if target, ok := threeBodyFirefoxOpenTarget(clients, workspaceID, threeBody); ok {
		return target, true
	}
	if best, ok := visibleWorkspaceFirefoxWindow(clients, workspaceID); ok {
		return firefoxOpenTargetFromWindow(best, workspaceID, false)
	}
	return firefoxOpenTarget{}, false
}

func threeBodyFirefoxOpenTarget(clients []hypr.Window, workspaceID int, threeBody *state.ThreeBodyState) (firefoxOpenTarget, bool) {
	if threeBody == nil || threeBody.Shadow == "" {
		return firefoxOpenTarget{}, false
	}
	for _, address := range []string{threeBody.Active, threeBody.Master} {
		if address == "" {
			continue
		}
		for _, client := range clients {
			if client.Address == address && client.Workspace.ID == workspaceID && IsFirefoxWindow(client) {
				return firefoxOpenTargetFromWindow(client, workspaceID, false)
			}
		}
	}
	if parked := windows.Parked(threeBody, clients); parked != nil && IsFirefoxWindow(*parked) {
		return firefoxOpenTargetFromWindow(*parked, workspaceID, true)
	}
	return firefoxOpenTarget{}, false
}

func visibleWorkspaceFirefoxWindow(clients []hypr.Window, workspaceID int) (hypr.Window, bool) {
	best := hypr.Window{FocusHistoryID: int(^uint(0) >> 1)}
	for _, client := range clients {
		if client.Workspace.ID != workspaceID || !IsFirefoxWindow(client) {
			continue
		}
		if client.FocusHistoryID < best.FocusHistoryID {
			best = client
		}
	}
	return best, best.Address != ""
}

func firefoxOpenTargetFromWindow(window hypr.Window, workspaceID int, needsThreeBodySwap bool) (firefoxOpenTarget, bool) {
	return firefoxOpenTarget{Window: window, WorkspaceID: workspaceID, NeedsThreeBodySwap: needsThreeBodySwap}, true
}

func IsFirefoxWindow(window hypr.Window) bool {
	return strings.Contains(strings.ToLower(window.Class), "firefox") || strings.Contains(strings.ToLower(window.InitialClass), "firefox")
}

func (b *Browser) focusFirefoxOpenTarget(target firefoxOpenTarget) error {
	if b.hypr == nil {
		return nil
	}
	if target.NeedsThreeBodySwap {
		return b.swapThreeBodyShadowIntoView(target.WorkspaceID, target.Window.Address)
	}
	return b.hypr.FocusWindow(target.Window.Address)
}

func (b *Browser) focusWorkspaceFirefox(wsID int) error {
	b.state.LockLayout()
	defer b.state.UnlockLayout()
	clients, err := b.hypr.Clients()
	if err != nil {
		return err
	}
	target, ok := firefoxOpenTargetForWorkspace(clients, wsID, b.threeBodyState(wsID))
	if !ok {
		return nil
	}
	return b.focusFirefoxOpenTarget(target)
}

func (b *Browser) swapThreeBodyShadowIntoView(workspaceID int, shadowAddress string) error {
	tiled, err := windows.GetTiledWindows(b.hypr, workspaceID)
	if err != nil {
		return err
	}
	slaves := windows.GetSlaves(tiled)
	if len(slaves) == 0 {
		return fmt.Errorf("no visible three-body slave on workspace %d", workspaceID)
	}
	activeAddress := slaves[0].Address
	if err := windows.SwapSlot(b.hypr, shadowAddress, activeAddress, workspaceID); err != nil {
		return fmt.Errorf("swap shadow window into workspace %d: %w", workspaceID, err)
	}
	if b.state != nil && len(tiled) > 0 {
		b.state.SetThreeBody(workspaceID, &state.ThreeBodyState{Master: tiled[0].Address, Active: shadowAddress, Shadow: activeAddress})
	}
	return nil
}

func trimFirefoxTitle(title string) string {
	title = strings.TrimSpace(title)
	for _, suffix := range firefoxTitleSuffixes {
		title = strings.TrimSuffix(title, suffix)
	}
	return strings.TrimSpace(title)
}

func titlesMatch(a, b string) bool {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasPrefix(a, b) || strings.HasPrefix(b, a)
}
