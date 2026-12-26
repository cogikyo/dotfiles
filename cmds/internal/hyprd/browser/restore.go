package browser

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"strconv"
	"strings"
	"sync"
	"time"

	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
)

const firefoxWindowAppearTimeout = 6 * time.Second

// browserOpMu serializes Firefox window creation so Hyprland client diffing sees one window at a time.
var browserOpMu sync.Mutex

// RestoreOptions controls live Firefox snapshot restoration.
type RestoreOptions struct {
	Force     bool
	DryRun    bool
	Group     string
	Workspace int
}

func (b *Browser) executeRestore(args []string) (string, error) {
	var (
		opts       RestoreOptions
		positional []string
	)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--force":
			opts.Force = true
		case arg == "--dry-run":
			opts.DryRun = true
		case arg == "--group":
			if i+1 >= len(args) {
				return "", fmt.Errorf(browserRestoreUsage)
			}
			i++
			opts.Group = args[i]
		case strings.HasPrefix(arg, "--group="):
			opts.Group = strings.TrimPrefix(arg, "--group=")
		case arg == "--ws":
			if i+1 >= len(args) {
				return "", fmt.Errorf(browserRestoreUsage)
			}
			i++
			ws, err := strconv.Atoi(args[i])
			if err != nil || ws <= 0 {
				return "", fmt.Errorf("invalid workspace %q", args[i])
			}
			opts.Workspace = ws
		case strings.HasPrefix(arg, "--ws="):
			ws, err := strconv.Atoi(strings.TrimPrefix(arg, "--ws="))
			if err != nil || ws <= 0 {
				return "", fmt.Errorf("invalid workspace %q", strings.TrimPrefix(arg, "--ws="))
			}
			opts.Workspace = ws
		case strings.HasPrefix(arg, "-"):
			return "", fmt.Errorf(browserRestoreUsage)
		default:
			positional = append(positional, arg)
		}
	}
	if len(positional) != 1 {
		return "", fmt.Errorf(browserRestoreUsage)
	}

	return b.RestoreSnapshot(positional[0], opts)
}

// RestoreSnapshot opens, claims, resets, or group-restores a named Firefox snapshot live without restarting Firefox.
func (b *Browser) RestoreSnapshot(name string, opts RestoreOptions) (string, error) {
	snap, _, err := loadSnapshot(name)
	if err != nil {
		return "", err
	}
	targetWS := b.resolveTargetWorkspace(snap, opts.Workspace)

	if opts.Group != "" {
		return b.restoreSnapshotGroup(snap, opts.Group, targetWS, opts.DryRun)
	}

	res, _, err := b.ensureSnapshotWindow(snap, targetWS, opts.Force, opts.DryRun)
	return res, err
}

// EnsureSessionWindow ensures snapshot is open on workspace and returns its Hyprland window address.
func (b *Browser) EnsureSessionWindow(name string, workspace int) (string, error) {
	snap, _, err := loadSnapshot(name)
	if errors.Is(err, fs.ErrNotExist) {
		snap.Name, err = slugifySnapshotName(name)
	}
	if err != nil {
		return "", err
	}
	targetWS := cmp.Or(workspace, b.resolveTargetWorkspace(snap, 0))
	_, addr, err := b.ensureSnapshotWindow(snap, targetWS, false, false)
	return addr, err
}

func (b *Browser) restoreSnapshotGroup(snap Snapshot, groupName string, targetWS int, dryRun bool) (string, error) {
	group, groupID, ok := snap.FindGroup(groupName)
	if !ok {
		avail := snap.GroupNames()
		if len(avail) == 0 {
			return "", fmt.Errorf("snapshot %q has no tab groups", snap.Name)
		}
		return "", fmt.Errorf("snapshot %q has no group %q (available: %s)", snap.Name, groupName, strings.Join(avail, ", "))
	}
	if dryRun {
		return fmt.Sprintf("would restore group %q (%d tabs) in snapshot %q", group.Group, len(group.Tabs), snap.Name), nil
	}

	if _, err := b.ipcPing(); err != nil {
		return "", fmt.Errorf("live Firefox IPC unavailable for group restore: %w", err)
	}

	windowID := ""
	if _, winID, found := b.findLiveLayoutWindow(snap.Name, targetWS); found && winID != "" {
		windowID = winID
	} else if targetWS > 0 {
		if _, winID, found := b.findWorkspaceFirefoxIPCWindow(targetWS); found {
			windowID = winID
		}
	}

	resp, err := b.ipcRestoreGroup(windowID, snap.Name, groupID, group)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("restored group %q in %q (%d tabs)", resp.Group, snap.Name, resp.Tabs), nil
}

func (b *Browser) ensureSnapshotWindow(snap Snapshot, targetWS int, force, dryRun bool) (string, string, error) {
	tabCount, groupCount := snap.Stats()

	browserOpMu.Lock()
	defer browserOpMu.Unlock()

	existing, winID, found := b.findLiveLayoutWindow(snap.Name, targetWS)
	if found && !force {
		if dryRun {
			return fmt.Sprintf("snapshot %q already open (addr=%s ws=%s)", snap.Name, existing.Address, formatWS(existing.Workspace)), existing.Address, nil
		}
		if err := b.place(snap.Name, existing.Address, targetWS); err != nil {
			return "", existing.Address, err
		}
		b.recordBrowserLayout(snap.Name, existing.Address, winID, cmp.Or(targetWS, existing.Workspace.ID))
		if targetWS > 0 {
			return fmt.Sprintf("snapshot %q already open (ws%d)", snap.Name, targetWS), existing.Address, nil
		}
		return fmt.Sprintf("snapshot %q already open", snap.Name), existing.Address, nil
	}

	if found && force {
		if dryRun {
			return fmt.Sprintf("would reset snapshot %q in place (%d tabs, %d groups)", snap.Name, tabCount, groupCount), existing.Address, nil
		}
		if winID == "" {
			if matched, ok := b.matchHyprClientToIPC(existing); ok {
				winID = matched.WindowID
			}
		}
		if winID == "" {
			return "", "", fmt.Errorf("could not locate live Firefox window ID for %q (%s)", snap.Name, existing.Address)
		}
		resp, err := b.ipcApply(snap.Name, winID, false, snap.ToWindowState())
		if err != nil {
			return "", "", err
		}
		if err := b.place(snap.Name, existing.Address, targetWS); err != nil {
			return "", existing.Address, err
		}
		b.recordBrowserLayout(snap.Name, existing.Address, resp.WindowID, cmp.Or(targetWS, existing.Workspace.ID))
		return fmt.Sprintf("reset %q in place (%s)", snap.Name, formatSnapshotSummary(targetWS, tabCount, groupCount)), existing.Address, nil
	}

	if dryRun {
		return fmt.Sprintf("would open snapshot %q (%s)", snap.Name, formatSnapshotSummary(targetWS, tabCount, groupCount)), "", nil
	}

	if b.state != nil {
		b.state.SetSpawningBrowser(true)
		defer b.state.SetSpawningBrowser(false)
	}

	before := b.firefoxAddressSet()
	starting, err := b.ensureFirefoxIPC(targetWS)
	if err != nil {
		return "", "", err
	}

	resp, err := b.ipcApply(snap.Name, "", starting, snap.ToWindowState())
	if err != nil {
		return "", "", err
	}

	addr := ""
	if b.hypr != nil {
		win, err := b.waitForFirefoxWindow(before, resp.Title, !resp.Created, targetWS)
		if err != nil {
			return "", "", fmt.Errorf("locate restored Firefox window for %q: %w", snap.Name, err)
		}
		addr = win.Address
		if err := b.place(snap.Name, addr, targetWS); err != nil {
			return "", addr, err
		}
	}

	b.recordBrowserLayout(snap.Name, addr, resp.WindowID, targetWS)
	return fmt.Sprintf("restored %q (%s)", snap.Name, formatSnapshotSummary(targetWS, tabCount, groupCount)), addr, nil
}

// TrackedWindowAddress returns the live Hyprland address of the window owning snapshot, or "".
func (b *Browser) TrackedWindowAddress(name string) string {
	win, _, found := b.findLiveLayoutWindow(name, 0)
	if !found {
		return ""
	}
	return win.Address
}

func (b *Browser) findLiveLayoutWindow(name string, preferWS int) (hypr.Window, string, bool) {
	if name == "" || b.hypr == nil {
		return hypr.Window{}, "", false
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return hypr.Window{}, "", false
	}
	ffClients := firefoxClients(clients)
	if len(ffClients) == 0 {
		if b.state != nil {
			b.state.ClearBrowserLayout(name)
		}
		return hypr.Window{}, "", false
	}

	// 1. Check daemon-tracked Hyprland address first (survives any page title change).
	if b.state != nil {
		if tracked, ok := b.state.GetBrowserLayout(name); ok && tracked.Address != "" {
			for _, client := range ffClients {
				if client.Address == tracked.Address {
					winID := tracked.WindowID
					if ipcWins, err := b.ipcWindows(); err == nil {
						if !hasIPCWindowID(ipcWins, winID) {
							winID = ""
							if matched, ok := matchClientFromIPCList(client, ipcWins, b.trackedWindowIDs()); ok {
								winID = matched.WindowID
							}
						}
					}
					return client, winID, true
				}
			}
			b.state.ClearBrowserLayout(name)
		}
	}

	// 2. Ask live Firefox IPC for a window explicitly tagged with hyprd/layout == name.
	ipcWins, err := b.ipcWindows()
	if err != nil {
		return hypr.Window{}, "", false
	}
	for _, w := range ipcWins {
		if w.Layout != name {
			continue
		}
		if client, ok := b.matchIPCWindowToClient(w, ffClients, preferWS); ok {
			b.recordBrowserLayout(name, client.Address, w.WindowID, cmp.Or(preferWS, client.Workspace.ID))
			return client, w.WindowID, true
		}
	}
	return hypr.Window{}, "", false
}

func (b *Browser) findWorkspaceFirefoxIPCWindow(ws int) (hypr.Window, string, bool) {
	if b.hypr == nil || ws <= 0 {
		return hypr.Window{}, "", false
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return hypr.Window{}, "", false
	}
	target, ok := firefoxOpenTargetForWorkspace(clients, ws, b.threeBodyState(ws))
	if !ok {
		return hypr.Window{}, "", false
	}
	if b.state != nil {
		if _, tracked, found := b.state.BrowserLayoutByAddress(target.Window.Address); found && tracked.WindowID != "" {
			return target.Window, tracked.WindowID, true
		}
	}
	if matched, ok := b.matchHyprClientToIPC(target.Window); ok {
		return target.Window, matched.WindowID, true
	}
	return target.Window, "", false
}

func (b *Browser) matchHyprClientToIPC(client hypr.Window) (ipcWindow, bool) {
	ipcWins, err := b.ipcWindows()
	if err != nil {
		return ipcWindow{}, false
	}
	if b.state != nil {
		if _, tracked, ok := b.state.BrowserLayoutByAddress(client.Address); ok && tracked.WindowID != "" {
			for _, w := range ipcWins {
				if w.WindowID == tracked.WindowID {
					return w, true
				}
			}
		}
	}
	exclude := b.trackedWindowIDsForOtherAddresses(client.Address)
	if w, ok := matchClientFromIPCList(client, ipcWins, exclude); ok {
		return w, true
	}
	candidates := unexcludedIPCWindows(ipcWins, exclude)
	if len(candidates) == 1 {
		return candidates[0], true
	}
	return ipcWindow{}, false
}

func matchClientFromIPCList(client hypr.Window, ipcWins []ipcWindow, excludeIDs map[string]struct{}) (ipcWindow, bool) {
	rawTitle := strings.TrimSpace(client.Title)
	trimmed := trimFirefoxTitle(client.Title)
	candidates := unexcludedIPCWindows(ipcWins, excludeIDs)

	// Exact raw title match.
	var exact []ipcWindow
	for _, w := range candidates {
		if strings.TrimSpace(w.Title) == rawTitle && rawTitle != "" {
			exact = append(exact, w)
		}
	}
	if len(exact) == 1 {
		return exact[0], true
	}
	if len(exact) > 1 {
		if picked, ok := pickActiveOrFirst(exact, client.FocusHistoryID == 0); ok {
			return picked, true
		}
	}

	// Trimmed / prefix title match.
	var fuzzy []ipcWindow
	for _, w := range candidates {
		if titlesMatch(trimmed, trimFirefoxTitle(w.Title)) {
			fuzzy = append(fuzzy, w)
		}
	}
	if len(fuzzy) == 1 {
		return fuzzy[0], true
	}
	if len(fuzzy) > 1 {
		if picked, ok := pickActiveOrFirst(fuzzy, client.FocusHistoryID == 0); ok {
			return picked, true
		}
	}
	return ipcWindow{}, false
}

func unexcludedIPCWindows(ipcWins []ipcWindow, excludeIDs map[string]struct{}) []ipcWindow {
	var out []ipcWindow
	for _, w := range ipcWins {
		if _, excluded := excludeIDs[w.WindowID]; !excluded {
			out = append(out, w)
		}
	}
	return out
}

func (b *Browser) matchIPCWindowToClient(w ipcWindow, ffClients []hypr.Window, preferWS int) (hypr.Window, bool) {
	if b.state != nil {
		for _, tracked := range b.state.AllBrowserLayouts() {
			if tracked.WindowID != "" && tracked.WindowID == w.WindowID {
				for _, c := range ffClients {
					if c.Address == tracked.Address {
						return c, true
					}
				}
			}
		}
	}

	claimedAddrs := b.trackedAddressesExcludingLayout(w.Layout)
	var pool []hypr.Window
	for _, c := range ffClients {
		if _, claimed := claimedAddrs[c.Address]; !claimed {
			pool = append(pool, c)
		}
	}
	if len(pool) == 0 {
		pool = ffClients
	}

	rawTitle := strings.TrimSpace(w.Title)
	trimmed := trimFirefoxTitle(w.Title)

	var matches []hypr.Window
	for _, c := range pool {
		if rawTitle != "" && strings.TrimSpace(c.Title) == rawTitle {
			matches = append(matches, c)
		}
	}
	if len(matches) == 0 {
		for _, c := range pool {
			if titlesMatch(trimFirefoxTitle(c.Title), trimmed) {
				matches = append(matches, c)
			}
		}
	}
	if len(matches) == 1 {
		return matches[0], true
	}
	if len(matches) > 1 {
		if preferWS > 0 {
			for _, c := range matches {
				if c.Workspace.ID == preferWS {
					return c, true
				}
			}
		}
		return matches[0], true
	}
	if len(pool) == 1 {
		return pool[0], true
	}
	return hypr.Window{}, false
}

func pickActiveOrFirst(list []ipcWindow, preferActive bool) (ipcWindow, bool) {
	if len(list) == 0 {
		return ipcWindow{}, false
	}
	if preferActive {
		for _, w := range list {
			if w.Active {
				return w, true
			}
		}
	}
	return list[0], true
}

func (b *Browser) waitForFirefoxWindow(before map[string]struct{}, title string, reused bool, targetWS int) (hypr.Window, error) {
	deadline := time.Now().Add(firefoxWindowAppearTimeout)
	for time.Now().Before(deadline) {
		clients, err := b.hypr.Clients()
		if err == nil {
			ffClients := firefoxClients(clients)
			var created []hypr.Window
			for _, c := range ffClients {
				if _, existed := before[c.Address]; !existed {
					created = append(created, c)
				}
			}
			if len(created) == 1 {
				return created[0], nil
			}
			if len(created) > 1 {
				return pickBestCreatedWindow(created, title, targetWS), nil
			}
			if reused {
				if c, ok := b.untrackedClientTitled(ffClients, title); ok {
					return c, nil
				}
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return hypr.Window{}, fmt.Errorf("timed out waiting for Firefox window")
}

func (b *Browser) untrackedClientTitled(ffClients []hypr.Window, title string) (hypr.Window, bool) {
	claimed := b.trackedAddressesExcludingLayout("")
	var exact, fuzzy []hypr.Window
	for _, c := range ffClients {
		if _, ok := claimed[c.Address]; ok {
			continue
		}
		if title != "" && strings.TrimSpace(c.Title) == strings.TrimSpace(title) {
			exact = append(exact, c)
		} else if titlesMatch(trimFirefoxTitle(c.Title), trimFirefoxTitle(title)) {
			fuzzy = append(fuzzy, c)
		}
	}
	switch {
	case len(exact) == 1:
		return exact[0], true
	case len(exact) == 0 && len(fuzzy) == 1:
		return fuzzy[0], true
	}
	return hypr.Window{}, false
}

func pickBestCreatedWindow(candidates []hypr.Window, wantTitle string, targetWS int) hypr.Window {
	trimmed := trimFirefoxTitle(wantTitle)
	for _, c := range candidates {
		if wantTitle != "" && strings.TrimSpace(c.Title) == strings.TrimSpace(wantTitle) {
			return c
		}
	}
	for _, c := range candidates {
		if titlesMatch(trimFirefoxTitle(c.Title), trimmed) {
			return c
		}
	}
	if targetWS > 0 {
		for _, c := range candidates {
			if c.Workspace.ID == targetWS {
				return c
			}
		}
	}
	return candidates[0]
}

func (b *Browser) place(name, address string, workspace int) error {
	if b.hypr == nil || address == "" || workspace <= 0 {
		return nil
	}
	b.state.LockLayout()
	defer b.state.UnlockLayout()
	if b.state.GetThreeBody(workspace).Has(address) {
		return nil
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return err
	}
	window := windows.Find(clients, address)
	if window == nil {
		return fmt.Errorf("Firefox window %s disappeared", address)
	}
	if window.Workspace.ID != workspace {
		if err := b.move(window, workspace, clients); err != nil {
			return err
		}
		if clients, err = b.hypr.Clients(); err != nil {
			return err
		}
	}
	return windows.Adopt(b.hypr, b.state, clients, address, workspace, b.isShadow(name, workspace))
}

func (b *Browser) isShadow(name string, workspace int) bool {
	cfg := b.state.GetConfig()
	if cfg == nil || name == "" {
		return false
	}
	for _, s := range cfg.Sessions {
		if s.Workspace == workspace && s.Browser.Snapshot == name {
			_, _, shadow := s.Roles()
			return shadow == "browser"
		}
	}
	return false
}

func (b *Browser) move(window *hypr.Window, workspace int, clients []hypr.Window) error {
	for ws, tb := range b.state.AllThreeBody() {
		if ws == workspace || !tb.Has(window.Address) {
			continue
		}
		if parked := windows.Parked(tb, clients); parked != nil && parked.Address != window.Address {
			if err := windows.Unpark(b.hypr, parked.Address, ws); err != nil {
				return err
			}
		}
		b.state.ClearThreeBody(ws)
	}
	if window.Workspace.Name == windows.ShadowWorkspace {
		return windows.Unpark(b.hypr, window.Address, workspace)
	}
	return b.hypr.MoveWindowToWorkspace(window.Address, strconv.Itoa(workspace), false)
}

func (b *Browser) resolveTargetWorkspace(snap Snapshot, explicit int) int {
	if explicit > 0 {
		return explicit
	}
	if snap.Workspace > 0 {
		return snap.Workspace
	}
	return b.sessionWorkspaceForSnapshot(snap.Name)
}

func (b *Browser) sessionWorkspaceForSnapshot(name string) int {
	if b.state == nil || name == "" {
		return 0
	}
	cfg := b.state.GetConfig()
	if cfg == nil {
		return 0
	}
	bestWS := 0
	bestInit := false
	for _, s := range cfg.Sessions {
		if s.Browser.Snapshot != name {
			continue
		}
		if bestWS == 0 || (s.Init && !bestInit) || (s.Init == bestInit && s.Workspace < bestWS) {
			bestWS = s.Workspace
			bestInit = s.Init
		}
	}
	return bestWS
}

func (b *Browser) recordBrowserLayout(name, address, windowID string, workspace int) {
	if b.state == nil || name == "" || (address == "" && windowID == "") {
		return
	}
	b.state.SetBrowserLayout(name, state.BrowserLayoutWindow{
		Address:   address,
		WindowID:  windowID,
		Workspace: workspace,
	})
}

func (b *Browser) firefoxAddressSet() map[string]struct{} {
	out := map[string]struct{}{}
	if b.hypr == nil {
		return out
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return out
	}
	for _, c := range clients {
		if IsFirefoxWindow(c) {
			out[c.Address] = struct{}{}
		}
	}
	return out
}

func firefoxClients(clients []hypr.Window) []hypr.Window {
	var out []hypr.Window
	for _, c := range clients {
		if IsFirefoxWindow(c) {
			out = append(out, c)
		}
	}
	return out
}

func (b *Browser) trackedWindowIDs() map[string]struct{} {
	out := map[string]struct{}{}
	if b.state == nil {
		return out
	}
	for _, tracked := range b.state.AllBrowserLayouts() {
		if tracked.WindowID != "" {
			out[tracked.WindowID] = struct{}{}
		}
	}
	return out
}

func (b *Browser) trackedWindowIDsForOtherAddresses(addr string) map[string]struct{} {
	out := map[string]struct{}{}
	if b.state == nil {
		return out
	}
	for _, tracked := range b.state.AllBrowserLayouts() {
		if tracked.WindowID != "" && tracked.Address != addr {
			out[tracked.WindowID] = struct{}{}
		}
	}
	return out
}

func (b *Browser) trackedAddressesExcludingLayout(layout string) map[string]struct{} {
	out := map[string]struct{}{}
	if b.state == nil {
		return out
	}
	for name, tracked := range b.state.AllBrowserLayouts() {
		if name != layout && tracked.Address != "" {
			out[tracked.Address] = struct{}{}
		}
	}
	return out
}

func hasIPCWindowID(wins []ipcWindow, id string) bool {
	if id == "" {
		return false
	}
	for _, w := range wins {
		if w.WindowID == id {
			return true
		}
	}
	return false
}

func formatSnapshotSummary(ws, tabs, groups int) string {
	var parts []string
	if ws > 0 {
		parts = append(parts, fmt.Sprintf("ws%d", ws))
	}
	parts = append(parts, fmt.Sprintf("%d tabs", tabs))
	if groups > 0 {
		parts = append(parts, fmt.Sprintf("%d groups", groups))
	}
	return strings.Join(parts, ", ")
}

func formatWS(ws hypr.WsRef) string {
	if ws.ID > 0 {
		return fmt.Sprintf("ws%d", ws.ID)
	}
	if ws.Name != "" {
		return ws.Name
	}
	return "?"
}
