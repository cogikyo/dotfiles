// Package browser provides Firefox workspace routing plus live session snapshot and restore primitives for hyprd.
//
// Window inspection, creation, in-place resets, and single-group restores go through the firefox.cfg bridge at `$XDG_RUNTIME_DIR/hyprd-firefox.sock`.
// All windows share one Firefox profile, and restores never restart Firefox.
package browser

import (
	"cmp"
	"dotfiles/cmds/internal/hyprd/detach"
	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
)

const (
	browserUsage         = "usage: browser {launch|open|slot|windows|snapshot|show|list|restore}"
	browserLaunchUsage   = "usage: browser launch"
	browserOpenUsage     = "usage: browser open <url>"
	browserSlotUsage     = "usage: browser slot <snapshot> <1..8> <url>"
	browserWindowsUsage  = "usage: browser windows [--all]"
	browserSnapshotUsage = "usage: browser snapshot [--all | <name> [active|ws<N>|largest|index]]"
	browserShowUsage     = "usage: browser show <name>"
	browserListUsage     = "usage: browser list"
	browserRestoreUsage  = "usage: browser restore <name> [--force] [--group <name>] [--ws <n>] [--dry-run]"
)

type Monocle interface {
	IsParked(wsID int, address string) (bool, error)
	Show(address string) (string, error)
}

// Browser exposes Firefox session commands backed by Hyprland, hyprd state, and firefox.cfg IPC.
type Browser struct {
	hypr       *hypr.Client
	state      *state.State
	socketPath string // optional override for tests
	Monocle    Monocle
}

// NewBrowser returns a Browser wired to the given Hyprland and state backends (either may be nil).
func NewBrowser(h *hypr.Client, s *state.State) *Browser {
	return &Browser{hypr: h, state: s}
}

// Execute dispatches a browser subcommand (e.g. "snapshot leadpier", "restore leadpier --force").
func (b *Browser) Execute(args string) (string, error) {
	parts := strings.Fields(args)
	if len(parts) == 0 {
		return "", fmt.Errorf(browserUsage)
	}

	switch parts[0] {
	case "launch":
		return b.executeLaunch(parts[1:])
	case "open":
		return b.executeOpen(parts[1:])
	case "slot":
		return b.executeSlot(parts[1:])
	case "windows":
		return b.executeWindows(parts[1:])
	case "snapshot":
		return b.executeSnapshot(parts[1:])
	case "show":
		return b.executeShow(parts[1:])
	case "list":
		return executeList(parts[1:])
	case "restore":
		return b.executeRestore(parts[1:])
	default:
		return "", fmt.Errorf(browserUsage)
	}
}

// executeOpen routes a URL to the Firefox instance owned by the current workspace.
//
// The active window chooses the workspace when possible; the focused monitor is only a fallback.
// Three-body state owns browser selection and swaps a parked shadow Firefox into view before opening.
// When firefox.cfg IPC is active, tabs open directly inside the matched windowId without remoting races.
func (b *Browser) executeOpen(args []string) (string, error) {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return "", fmt.Errorf(browserOpenUsage)
	}
	url := args[0]

	b.state.LockLayout()
	target, ok := b.focusedWorkspaceFirefoxOpenTarget()
	var err error
	if ok {
		err = b.focusFirefoxOpenTarget(target)
	}
	b.state.UnlockLayout()
	if err != nil {
		return "", err
	}

	if ok {
		if matched, matchedOK := b.matchHyprClientToIPC(target.Window); matchedOK && matched.WindowID != "" {
			if err := b.ipcOpenTab(matched.WindowID, url); err == nil {
				return "opened browser URL", nil
			}
		}
		time.Sleep(250 * time.Millisecond)
		cmd := append(b.browserCommandParts(), "--new-tab", url)
		if err := detach.Start(exec.Command(cmd[0], cmd[1:]...)); err != nil {
			return "", err
		}
		return "opened browser URL", nil
	}

	wsID, _ := b.currentWorkspaceID()
	if _, err := b.ipcPing(); err == nil {
		if _, err := b.openBlankLiveWindow(url, wsID); err == nil {
			return "opened browser URL", nil
		}
	}

	cmd := append(b.browserCommandParts(), "--new-window", url)
	if err := detach.Start(exec.Command(cmd[0], cmd[1:]...)); err != nil {
		return "", err
	}
	return "opened browser URL", nil
}

func (b *Browser) executeSlot(args []string) (string, error) {
	if len(args) != 3 {
		return "", errors.New(browserSlotUsage)
	}
	name, raw := args[0], args[2]
	n, err := strconv.Atoi(args[1])
	if err != nil || n < 1 || n > 8 {
		return "", errors.New(browserSlotUsage)
	}
	if u, err := url.Parse(raw); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("browser slot needs an http or https URL, got %q", raw)
	}
	if b.hypr == nil || b.state == nil {
		return "", errors.New("browser slot requires running hyprd daemon")
	}

	b.state.LockLayout()
	defer b.state.UnlockLayout()
	windowID, show, err := b.slotTarget(name)
	if err != nil {
		return "", err
	}
	loaded, err := b.ipcSlot(windowID, name, n, raw)
	if err != nil {
		return "", fmt.Errorf("%s tab %d: %w", name, n, err)
	}
	if err := show(); err != nil {
		return "", err
	}
	if !loaded {
		return fmt.Sprintf("%s tab %d already shows the URL", name, n), nil
	}
	return fmt.Sprintf("loaded URL in %s tab %d", name, n), nil
}

func (b *Browser) slotTarget(name string) (string, func() error, error) {
	ws, err := b.currentWorkspaceID()
	if err != nil {
		return "", nil, err
	}
	if session, ok := b.state.ActiveSession(ws); !ok || session.Browser.Snapshot != name {
		return "", nil, fmt.Errorf("workspace %d's session does not use browser snapshot %q", ws, name)
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return "", nil, err
	}
	target, found := firefoxOpenTargetForWorkspace(clients, ws, b.threeBodyState(ws))
	mismatch := fmt.Errorf("workspace %d's Firefox is not the tracked %q window; restore or snapshot it first", ws, name)
	tracked, ok := b.state.GetBrowserLayout(name)
	ms := b.state.GetMonocle(ws)
	switch {
	case !ok || tracked.WindowID == "" || tracked.Address == "":
		return "", nil, mismatch
	case found && target.Window.Address == tracked.Address:
		return tracked.WindowID, func() error { return b.focusFirefoxOpenTarget(target) }, nil
	case ms != nil && ms.Parked(tracked.Address):
		return b.monocleSlot(ws, tracked, clients, mismatch)
	case !found:
		return "", nil, fmt.Errorf("workspace %d has no Firefox window", ws)
	}
	return "", nil, mismatch
}

func (b *Browser) monocleSlot(ws int, tracked state.BrowserLayoutWindow, clients []hypr.Window, mismatch error) (string, func() error, error) {
	if b.Monocle == nil {
		return "", nil, fmt.Errorf("workspace %d's Firefox is parked by monocle, which browser slot cannot show here", ws)
	}
	parked, err := b.Monocle.IsParked(ws, tracked.Address)
	if err != nil {
		return "", nil, err
	}
	if w := windows.Find(clients, tracked.Address); w == nil || !IsFirefoxWindow(*w) || !parked {
		return "", nil, mismatch
	}
	return tracked.WindowID, func() error {
		shown, err := b.Monocle.Show(tracked.Address)
		if err == nil && shown == "" {
			err = fmt.Errorf("monocle did not show Firefox window %s", tracked.Address)
		}
		return err
	}, nil
}

// executeLaunch opens a workspace browser for three-body (Alt+R).
//
// It restores the active session's snapshot when that snapshot exists, and fails if the restore fails.
// Otherwise it opens a new-tab window through the bridge, or with `--new-window` when the bridge is unreachable.
func (b *Browser) executeLaunch(args []string) (string, error) {
	if len(args) != 0 {
		return "", errors.New(browserLaunchUsage)
	}

	wsID, _ := b.currentWorkspaceID()
	if wsID > 0 && b.state != nil {
		if session, ok := b.state.ActiveSession(wsID); ok && session.Browser.Snapshot != "" && snapshotExists(session.Browser.Snapshot) {
			res, err := b.RestoreSnapshot(session.Browser.Snapshot, RestoreOptions{Workspace: wsID})
			if err != nil {
				return "", err
			}
			return res, b.focusWorkspaceFirefox(wsID)
		}
	}

	if _, err := b.ipcPing(); err == nil {
		if _, err := b.openBlankLiveWindow(firefoxNewtab+"/", wsID); err == nil {
			return "launched browser", nil
		}
	}

	profile, err := discoverFirefoxProfile()
	if err != nil {
		return "", err
	}
	cmd := append(b.browserCommandParts(), "--profile", profile.Root, "--new-window", firefoxNewtab)
	if b.hypr != nil {
		if err := b.hypr.Exec(shellQuoteCommand(cmd)); err != nil {
			return "", err
		}
	} else {
		if err := detach.Start(exec.Command(cmd[0], cmd[1:]...)); err != nil {
			return "", err
		}
	}
	return "launched browser", nil
}

func (b *Browser) openBlankLiveWindow(url string, targetWS int) (string, error) {
	browserOpMu.Lock()
	defer browserOpMu.Unlock()

	if b.state != nil {
		b.state.SetSpawningBrowser(true)
		defer b.state.SetSpawningBrowser(false)
	}
	before := b.firefoxAddressSet()
	resp, err := b.ipcOpenBlank(url)
	if err != nil {
		return "", err
	}
	if b.hypr == nil {
		return "", nil
	}
	win, err := b.waitForFirefoxWindow(before, resp.Title, false, targetWS)
	if err != nil {
		return "", err
	}
	return win.Address, b.place("", win.Address, targetWS)
}

func (b *Browser) executeWindows(args []string) (string, error) {
	all := false
	for _, arg := range args {
		if arg == "--all" {
			all = true
		} else {
			return "", fmt.Errorf(browserWindowsUsage)
		}
	}

	ipcWins, err := b.ipcWindows()
	if err != nil {
		return "", err
	}
	return b.formatLiveWindows(ipcWins, all), nil
}

func (b *Browser) formatLiveWindows(ipcWins []ipcWindow, all bool) string {
	var ffClients []hypr.Window
	if b.hypr != nil {
		if clients, err := b.hypr.Clients(); err == nil {
			ffClients = firefoxClients(clients)
		}
	}

	lines := []string{fmt.Sprintf("source: live IPC (%s)", b.ipcSocketPath())}
	for i, w := range ipcWins {
		snap := SnapshotFromIPCTabs(w.Layout, 0, w.Selected, w.Tabs)
		tabCount, groupCount := snap.Stats()
		if !all && !ipcWindowIsInteresting(w) {
			continue
		}
		mark := " "
		if w.Active {
			mark = "*"
		}
		var tags []string
		if client, ok := b.matchIPCWindowToClient(w, ffClients, 0); ok {
			tags = append(tags, "ws="+formatWS(client.Workspace))
		}
		if w.Layout != "" {
			tags = append(tags, "layout="+w.Layout)
		}
		if groupCount > 0 {
			tags = append(tags, fmt.Sprintf("groups=%s", strings.Join(snap.GroupNames(), ",")))
		}
		tagSuffix := ""
		if len(tags) > 0 {
			tagSuffix = " " + strings.Join(tags, " ")
		}
		lines = append(lines, fmt.Sprintf(
			"%s %02d id=%s tabs=%d title=%q%s",
			mark, i+1, w.WindowID, tabCount, trimFirefoxTitle(w.Title), tagSuffix,
		))
	}
	return strings.Join(lines, "\n")
}

func (b *Browser) executeSnapshot(args []string) (string, error) {
	if len(args) == 1 && args[0] == "--all" {
		return b.snapshotAllWorkspaces()
	}

	var positional []string
	for _, arg := range args {
		if strings.HasPrefix(arg, "--") {
			return "", fmt.Errorf(browserSnapshotUsage)
		}
		positional = append(positional, arg)
	}
	if len(positional) < 1 || len(positional) > 2 {
		return "", fmt.Errorf(browserSnapshotUsage)
	}

	name := positional[0]
	selector := "active"
	if len(positional) == 2 {
		selector = positional[1]
	}

	ipcWins, err := b.ipcWindows()
	if err != nil {
		return "", err
	}
	return b.snapshotFromIPC(name, selector, ipcWins)
}

func (b *Browser) snapshotAllWorkspaces() (string, error) {
	if b.state == nil || b.hypr == nil {
		return "", fmt.Errorf("snapshot --all requires running hyprd daemon")
	}
	cfg := b.state.GetConfig()
	if cfg == nil {
		return "", fmt.Errorf("no hyprd config loaded")
	}

	type wsTarget struct {
		ws       int
		snapshot string
	}
	byWS := map[int]wsTarget{}
	for _, s := range cfg.Sessions {
		if s.Browser.Snapshot == "" {
			continue
		}
		active := b.state.GetActiveSession(s.Workspace)
		if active == s.Name {
			byWS[s.Workspace] = wsTarget{ws: s.Workspace, snapshot: s.Browser.Snapshot}
		} else if s.Init {
			if _, exists := byWS[s.Workspace]; !exists {
				byWS[s.Workspace] = wsTarget{ws: s.Workspace, snapshot: s.Browser.Snapshot}
			}
		}
	}
	if len(byWS) == 0 {
		return "", fmt.Errorf("no sessions with configured browser snapshots")
	}

	workspaces := make([]int, 0, len(byWS))
	for ws := range byWS {
		workspaces = append(workspaces, ws)
	}
	slices.Sort(workspaces)

	clients, err := b.hypr.Clients()
	if err != nil {
		return "", err
	}
	ipcWins, err := b.ipcWindows()
	if err != nil {
		return "", err
	}

	var (
		lines   []string
		saved   int
		usedID  = map[string]struct{}{}
		tagErrs []error
	)
	for _, ws := range workspaces {
		target := byWS[ws]
		w, client, err := b.snapshotTarget(target.snapshot, ws, clients, ipcWins, usedID)
		if err != nil {
			lines = append(lines, fmt.Sprintf("ws%d %s: skipped (%v)", ws, target.snapshot, err))
			continue
		}
		usedID[w.WindowID] = struct{}{}
		snap := FilterCapturedSnapshot(SnapshotFromIPCTabs(target.snapshot, ws, w.Selected, w.Tabs))
		if _, err := writeSnapshotFile(snap); err != nil {
			return "", err
		}
		b.recordBrowserLayout(snap.Name, client.Address, w.WindowID, ws)
		tabs, groups := snap.Stats()
		line := fmt.Sprintf("ws%d %s: saved (%s)", ws, snap.Name, formatSnapshotSummary(0, tabs, groups))
		if err := b.ipcTag(w.WindowID, snap.Name); err != nil {
			err = fmt.Errorf("ws%d %s: tag Firefox window %s: %w", ws, snap.Name, w.WindowID, err)
			tagErrs = append(tagErrs, err)
			line += "; tag failed: " + err.Error()
		}
		lines = append(lines, line)
		saved++
	}
	if saved == 0 {
		return strings.Join(lines, "\n"), fmt.Errorf("no workspace Firefox windows were snapshotted")
	}
	return strings.Join(lines, "\n"), errors.Join(tagErrs...)
}

func (b *Browser) snapshotTarget(name string, ws int, clients []hypr.Window, ipcWins []ipcWindow, used map[string]struct{}) (ipcWindow, hypr.Window, error) {
	if client, winID, found := b.findLiveLayoutWindow(name, ws); found && b.clientOwnerWorkspace(client) == ws {
		if _, taken := used[winID]; !taken {
			for _, w := range ipcWins {
				if w.WindowID == winID {
					return w, client, nil
				}
			}
		}
	}
	target, ok := firefoxOpenTargetForWorkspace(clients, ws, b.threeBodyState(ws))
	if !ok {
		return ipcWindow{}, hypr.Window{}, errors.New("no Firefox window")
	}
	w, ok := b.resolveClientIPCWindowForSnapshot(target.Window, ipcWins, used)
	if !ok {
		return ipcWindow{}, hypr.Window{}, errors.New("could not match Firefox window")
	}
	return w, target.Window, nil
}

func (b *Browser) snapshotFromIPC(name, selector string, ipcWins []ipcWindow) (string, error) {
	if len(ipcWins) == 0 {
		return "", fmt.Errorf("no open Firefox windows")
	}

	slug, err := slugifySnapshotName(name)
	if err != nil {
		return "", err
	}
	var (
		picked     ipcWindow
		pickedAddr string
		workspace  int
	)

	switch {
	case selector == "" || selector == "active":
		w, client, ws, ok := b.pickActiveOrWorkspaceIPCWindow(ipcWins)
		if !ok {
			return "", errors.New("no Firefox window is focused or on the current workspace; pass ws<N> to pick one")
		}
		picked, pickedAddr, workspace = w, client.Address, ws

	case strings.HasPrefix(strings.ToLower(selector), "ws"):
		wsNum, err := strconv.Atoi(selector[2:])
		if err != nil || wsNum <= 0 {
			return "", fmt.Errorf("invalid workspace selector %q", selector)
		}
		if b.hypr == nil {
			return "", fmt.Errorf("workspace selector %q requires running hyprd daemon", selector)
		}
		clients, err := b.hypr.Clients()
		if err != nil {
			return "", err
		}
		w, client, err := b.snapshotTarget(slug, wsNum, clients, ipcWins, nil)
		if err != nil {
			return "", fmt.Errorf("%w on workspace %d", err, wsNum)
		}
		picked = w
		pickedAddr = client.Address
		workspace = wsNum

	case selector == "largest":
		picked = pickBestIPCWindow(ipcWins)
		if b.hypr != nil {
			if clients, err := b.hypr.Clients(); err == nil {
				if c, ok := b.matchIPCWindowToClient(picked, firefoxClients(clients), 0); ok {
					pickedAddr = c.Address
					workspace = b.clientOwnerWorkspace(c)
				}
			}
		}

	default:
		idx, err := strconv.Atoi(selector)
		if err != nil {
			return "", fmt.Errorf("unknown window selector %q", selector)
		}
		if idx < 1 || idx > len(ipcWins) {
			return "", fmt.Errorf("window index %d is out of range (1..%d)", idx, len(ipcWins))
		}
		picked = ipcWins[idx-1]
		if b.hypr != nil {
			if clients, err := b.hypr.Clients(); err == nil {
				if c, ok := b.matchIPCWindowToClient(picked, firefoxClients(clients), 0); ok {
					pickedAddr = c.Address
					workspace = b.clientOwnerWorkspace(c)
				}
			}
		}
	}

	if workspace <= 0 {
		workspace = b.sessionWorkspaceForSnapshot(slug)
	}
	snap := FilterCapturedSnapshot(SnapshotFromIPCTabs(slug, workspace, picked.Selected, picked.Tabs))
	dir, err := writeSnapshotFile(snap)
	if err != nil {
		return "", err
	}
	b.recordBrowserLayout(slug, pickedAddr, picked.WindowID, workspace)
	path := filepath.Join(dir, "snapshot.yaml")
	if err := b.ipcTag(picked.WindowID, slug); err != nil {
		return "", fmt.Errorf("saved %q -> %s but could not tag Firefox window %s: %w", slug, path, picked.WindowID, err)
	}
	tabs, groups := snap.Stats()
	return fmt.Sprintf("saved %q -> %s (%s)", slug, path, formatSnapshotSummary(workspace, tabs, groups)), nil
}

func (b *Browser) pickActiveOrWorkspaceIPCWindow(ipcWins []ipcWindow) (ipcWindow, hypr.Window, int, bool) {
	if b.hypr == nil {
		for _, w := range ipcWins {
			if w.Active {
				return w, hypr.Window{}, 0, true
			}
		}
		return ipcWindow{}, hypr.Window{}, 0, false
	}
	if active := b.activeFirefoxWindow(); active != nil {
		if w, ok := b.resolveClientIPCWindowForSnapshot(*active, ipcWins, nil); ok {
			return w, *active, b.clientOwnerWorkspace(*active), true
		}
	}
	if wsID, err := b.currentWorkspaceID(); err == nil && wsID > 0 {
		if client, ok := b.workspaceFirefoxClient(wsID); ok {
			if w, ok := b.resolveClientIPCWindowForSnapshot(client, ipcWins, nil); ok {
				return w, client, wsID, true
			}
		}
	}
	return ipcWindow{}, hypr.Window{}, 0, false
}

func (b *Browser) workspaceFirefoxClient(wsID int) (hypr.Window, bool) {
	if b.hypr == nil || wsID <= 0 {
		return hypr.Window{}, false
	}
	clients, err := b.hypr.Clients()
	if err != nil {
		return hypr.Window{}, false
	}
	target, ok := firefoxOpenTargetForWorkspace(clients, wsID, b.threeBodyState(wsID))
	if !ok {
		return hypr.Window{}, false
	}
	return target.Window, true
}

func (b *Browser) clientOwnerWorkspace(c hypr.Window) int {
	if c.Workspace.ID > 0 {
		return c.Workspace.ID
	}
	if b.state != nil {
		for ws, tb := range b.state.AllThreeBody() {
			if tb.Has(c.Address) {
				return ws
			}
		}
	}
	return 0
}

func (b *Browser) resolveClientIPCWindowForSnapshot(client hypr.Window, ipcWins []ipcWindow, used map[string]struct{}) (ipcWindow, bool) {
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
	for id := range used {
		exclude[id] = struct{}{}
	}
	return matchClientFromIPCList(client, ipcWins, exclude)
}

func ipcWindowIsInteresting(w ipcWindow) bool {
	if len(w.Tabs) > 1 {
		return true
	}
	for _, t := range w.Tabs {
		if t.Pinned || t.GroupID != "" {
			return true
		}
		if _, trivial := trivialBrowserURLs[t.URL]; !trivial {
			return true
		}
	}
	return false
}

func pickBestIPCWindow(wins []ipcWindow) ipcWindow {
	best := wins[0]
	bestTabs, bestGroups := SnapshotFromIPCTabs("", 0, best.Selected, best.Tabs).Stats()
	for _, cand := range wins[1:] {
		candTabs, candGroups := SnapshotFromIPCTabs("", 0, cand.Selected, cand.Tabs).Stats()
		if candGroups > bestGroups || (candGroups == bestGroups && candTabs > bestTabs) {
			best, bestTabs, bestGroups = cand, candTabs, candGroups
		}
	}
	return best
}

func (b *Browser) executeShow(args []string) (string, error) {
	if len(args) != 1 {
		return "", fmt.Errorf(browserShowUsage)
	}
	dir, err := resolveSnapshotDir(args[0])
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(filepath.Join(dir, "snapshot.yaml"))
	if err != nil {
		return "", err
	}
	return strings.TrimRight(string(data), "\n"), nil
}

func executeList(args []string) (string, error) {
	if len(args) != 0 {
		return "", errors.New(browserListUsage)
	}
	root, err := snapshotRoot()
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(root)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	var snaps []Snapshot
	for _, entry := range entries {
		if !entry.IsDir() || !fileExists(filepath.Join(root, entry.Name(), "snapshot.yaml")) {
			continue
		}
		snap, _, err := loadSnapshot(entry.Name())
		if err != nil {
			return "", err
		}
		snaps = append(snaps, snap)
	}
	if len(snaps) == 0 {
		return "no snapshots in " + root, nil
	}
	slices.SortFunc(snaps, func(a, b Snapshot) int {
		if a.Workspace != b.Workspace {
			if a.Workspace == 0 || b.Workspace == 0 {
				return cmp.Compare(b.Workspace, a.Workspace)
			}
			return cmp.Compare(a.Workspace, b.Workspace)
		}
		return cmp.Compare(a.Name, b.Name)
	})

	var out strings.Builder
	for i, snap := range snaps {
		if i > 0 {
			out.WriteString("\n")
		}
		ws := "ws -"
		if snap.Workspace > 0 {
			ws = fmt.Sprintf("ws%d", snap.Workspace)
		}
		fmt.Fprintf(&out, "%s  %s\n", snap.Name, ws)
		tw := tabwriter.NewWriter(&out, 0, 0, 2, ' ', 0)
		loose := 0
		for _, p := range snap.Pinned {
			if strings.TrimSpace(p.URL) != "" {
				loose++
			}
		}
		for _, item := range snap.Tabs {
			if !item.IsGroup() {
				if strings.TrimSpace(item.URL) != "" {
					loose++
				}
				continue
			}
			n := 0
			for _, t := range item.Tabs {
				if strings.TrimSpace(t.URL) != "" {
					n++
				}
			}
			if n == 0 {
				continue
			}
			mark := ""
			if item.Collapsed {
				mark = "collapsed"
			}
			fmt.Fprintf(tw, "  %s\t%s\t%s\t%s\n", item.Group, cmp.Or(item.Color, "blue"), tabCount(n), mark)
		}
		_ = tw.Flush()
		if loose > 0 {
			fmt.Fprintf(&out, "  %s loose\n", tabCount(loose))
		}
	}
	lines := strings.Split(strings.TrimRight(out.String(), "\n"), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimRight(line, " ")
	}
	return strings.Join(lines, "\n"), nil
}

func tabCount(n int) string {
	if n == 1 {
		return "1 tab"
	}
	return fmt.Sprintf("%d tabs", n)
}

func shellQuoteCommand(parts []string) string {
	quoted := make([]string, len(parts))
	for i, part := range parts {
		quoted[i] = strconv.Quote(part)
	}
	return strings.Join(quoted, " ")
}
