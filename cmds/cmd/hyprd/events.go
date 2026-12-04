package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"dotfiles/cmds/internal/daemon"
	"dotfiles/cmds/internal/hyprd/hypr"
	notifypkg "dotfiles/cmds/internal/hyprd/notify"
	"dotfiles/cmds/internal/hyprd/session"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
	"dotfiles/cmds/internal/hyprd/wm"
)

// EventLoop mirrors Hyprland's event stream into daemon state and notifies subscribers.
type EventLoop struct {
	hypr            *hypr.Client
	state           *state.State
	share           *session.Share
	notices         *notifypkg.Notifier
	subs            *daemon.SubscriptionManager
	accent          *Accent
	view            *View
	done            <-chan struct{}
	browserQAPlaced map[string]bool
	grokBotPlaced   map[string]bool
	settle          *time.Timer
}

const (
	displaySettle   = time.Second
	fallbackMonitor = "FALLBACK"
)

func NewEventLoop(hypr *hypr.Client, state *state.State, share *session.Share, notices *notifypkg.Notifier, subs *daemon.SubscriptionManager, accent *Accent, view *View, done <-chan struct{}) *EventLoop {
	return &EventLoop{
		hypr:            hypr,
		state:           state,
		share:           share,
		notices:         notices,
		subs:            subs,
		accent:          accent,
		view:            view,
		done:            done,
		browserQAPlaced: make(map[string]bool),
		grokBotPlaced:   make(map[string]bool),
	}
}

// Run dials Hyprland's event socket, seeds state, then dispatches events until shutdown.
func (e *EventLoop) Run() error {
	socketPath := e.hypr.EventSocketPath()

	conn, err := net.Dial("unix", socketPath)
	if err != nil {
		return fmt.Errorf("connect to event socket: %w", err)
	}
	defer conn.Close()

	fmt.Printf("hyprd: subscribed to hyprland events\n")

	if err := e.syncState(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: initial sync failed: %v\n", err)
	}
	if win, err := e.hypr.ActiveWindow(); err == nil && win != nil {
		e.notices.Focus(win.Class)
	}

	scanner := bufio.NewScanner(conn)
	for scanner.Scan() {
		select {
		case <-e.done:
			return nil
		default:
		}

		e.handleEvent(scanner.Text())
	}

	if err := scanner.Err(); err != nil {
		select {
		case <-e.done:
			return nil
		default:
			return fmt.Errorf("event read error: %w", err)
		}
	}

	return nil
}

func (e *EventLoop) syncState() error {
	data, err := e.hypr.Request("j/activeworkspace")
	if err != nil {
		return err
	}

	var ws struct {
		ID int `json:"id"`
	}
	if err := json.Unmarshal(data, &ws); err == nil {
		e.state.SetWorkspace(ws.ID)
	}

	if err := e.refreshClients(); err != nil {
		return err
	}
	e.notifyWorkspace()
	if _, _, err := e.share.SyncDisplay(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd display: %v\n", err)
	}
	e.resetAccent()
	e.state.LockLayout()
	e.reseedSplit()
	e.refit()
	e.state.UnlockLayout()

	return nil
}

func (e *EventLoop) refreshClients() error {
	clients, err := e.hypr.Clients()
	if err != nil {
		return err
	}

	wsSet := make(map[int]bool, len(clients))
	for _, c := range clients {
		if c.Workspace.ID > 0 {
			wsSet[c.Workspace.ID] = true
		}
	}

	e.state.SetOccupied(slices.Sorted(maps.Keys(wsSet)))
	e.syncBrowserQA(clients)
	e.syncGrokBot(clients)
	return nil
}

// handleEvent dispatches one Hyprland event-socket line: `event>>data`.
func (e *EventLoop) handleEvent(line string) {
	event, data, ok := strings.Cut(line, ">>")
	if !ok {
		return
	}
	if viewEvents[event] {
		defer e.view.Mark()
	}

	switch event {
	case "workspace", "workspacev2":
		wsStr := data
		if idx := strings.Index(data, ","); idx > 0 {
			wsStr = data[:idx]
		}
		if ws, err := strconv.Atoi(wsStr); err == nil {
			e.state.SetWorkspace(ws)
			e.notifyWorkspace()
			e.resetAccent()
			e.state.LockLayout()
			e.reseedSplit()
			e.refreshSplit()
			if event == "workspacev2" {
				e.refitWorkspace(ws)
			}
			e.state.UnlockLayout()
		}

	case "focusedmon":
		if idx := strings.LastIndex(data, ","); idx >= 0 {
			if ws, err := strconv.Atoi(data[idx+1:]); err == nil {
				e.state.SetWorkspace(ws)
				e.notifyWorkspace()
				e.resetAccent()
				e.state.LockLayout()
				e.reseedSplit()
				e.refreshSplit()
				e.state.UnlockLayout()
			}
		}

	case "activewindow", "activewindowv2":
		if class, _, _ := strings.Cut(data, ","); event == "activewindow" {
			e.notices.Focus(class)
		}
		e.applyAccent()
		e.state.LockLayout()
		e.refreshSplit()
		e.state.UnlockLayout()

	case "activespecial":
		if name, _, _ := strings.Cut(data, ","); name == windows.ShadowWorkspace || wm.IsMonoWorkspace(name) {
			e.state.LockLayout()
			e.closeSpecial(name)
			e.state.UnlockLayout()
		}

	case "configreloaded":
		if e.accent != nil {
			e.accent.Invalidate()
		}
		e.state.LockLayout()
		e.reseedSplit()
		e.refit()
		e.refitMonocle()
		e.state.UnlockLayout()
		e.syncDisplay()

	case "monitoraddedv2", "monitorremoved":
		e.syncDisplay()
		e.armSettle()

	case "monitorremovedv2":
		e.armSettle()

	case "createworkspace", "destroyworkspace":
		e.refreshClients()
		e.notifyWorkspace()

	case "destroyworkspacev2":
		id, _, _ := strings.Cut(data, ",")
		if ws, err := strconv.Atoi(id); err == nil {
			e.state.ClearSplitMark(ws)
		}

	case "openwindow":
		e.state.LockLayout()
		e.autoPark(data)
		e.refit()
		e.state.UnlockLayout()
		e.refreshClients()
		e.notifyWorkspace()

	case "movewindowv2":
		e.state.LockLayout()
		e.refit()
		e.state.UnlockLayout()
		e.refreshClients()
		e.notifyWorkspace()

	case "movewindow", "windowtitle", "windowtitlev2":
		e.refreshClients()
		e.notifyWorkspace()

	case "closewindow":
		addr := hexAddress(data)
		e.state.LockLayout()
		e.handleThreeBodyClose(addr) // must run before ClearWindowState wipes the entries
		e.handleMonocleClose(addr)
		e.state.ClearWindowState(addr)
		e.refit()
		e.state.UnlockLayout()
		e.refreshClients()
		e.notifyWorkspace()
		e.applyAccent()
	}
}

func (e *EventLoop) syncDisplay() {
	if err := e.share.Relayout(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd display: %v\n", err)
	}
	e.applyAccent()
}

func (e *EventLoop) applyAccent() {
	if e.accent == nil {
		return
	}
	if err := e.accent.Apply(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd accent: %v\n", err)
	}
}

// refreshSplit reapplies the active workspace's split preset when its mark is stale.
func (e *EventLoop) refreshSplit() {
	if err := wm.NewSplit(e.hypr, e.state).Refresh(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd split: %v\n", err)
	}
}

// reseedSplit points master.mfact at the active workspace's preset after startup, a focus change, or a config reload.
func (e *EventLoop) reseedSplit() {
	if err := wm.NewSplit(e.hypr, e.state).Reseed(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd split: %v\n", err)
	}
}

func (e *EventLoop) resetAccent() {
	if e.accent == nil {
		return
	}
	if err := e.accent.Reset(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd accent: %v\n", err)
	}
}

// closeSpecial closes a parking overlay and shows its focused window at home.
// A focus request can open the special workspace before this event is handled.
func (e *EventLoop) closeSpecial(name string) {
	active, err := e.hypr.ActiveWindow()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd %s: %v\n", name, err)
		return
	}
	monitors, err := e.hypr.Monitors()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd %s: %v\n", name, err)
		return
	}
	if slices.ContainsFunc(monitors, func(m hypr.Monitor) bool { return m.Focused && m.SpecialWS.Name == name }) {
		if err := e.hypr.ToggleSpecialWorkspace(strings.TrimPrefix(name, "special:")); err != nil {
			fmt.Fprintf(os.Stderr, "hyprd %s: close: %v\n", name, err)
		}
	}
	if active == nil || active.Workspace.Name != name {
		return
	}
	if name == windows.ShadowWorkspace {
		err = wm.NewThreeBody(e.hypr, e.state).Show(active.Address, 0)
	} else {
		_, err = wm.NewMonocle(e.hypr, e.state).Show(active.Address)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd %s: show %s: %v\n", name, active.Address, err)
	}
}

// handleThreeBodyClose dissolves a three-body triple when any member closes, pulling the shadow back if needed.
func (e *EventLoop) handleThreeBodyClose(addr string) {
	for ws, tb := range e.state.AllThreeBody() {
		if !tb.Has(addr) {
			continue
		}
		e.state.ClearThreeBody(ws)
		clients, err := e.hypr.Clients()
		if err != nil {
			fmt.Fprintf(os.Stderr, "hyprd three-body close: %v\n", err)
			return
		}
		if shadow := windows.Parked(tb, clients); shadow != nil && shadow.Address != addr {
			if err := windows.Unpark(e.hypr, shadow.Address, ws); err != nil {
				fmt.Fprintf(os.Stderr, "hyprd three-body close: unpark %s: %v\n", shadow.Address, err)
			}
		}
		return
	}
}

func (e *EventLoop) autoPark(data string) {
	addr, rest, _ := strings.Cut(data, ",")
	name, _, _ := strings.Cut(rest, ",")
	wsID, err := strconv.Atoi(name)
	if err != nil || wsID < 1 || wsID > 5 || e.state.Arranging(wsID) || e.state.SpawningBrowser() || e.state.GetMonocle(wsID) != nil {
		return
	}
	addr = hexAddress(addr)
	clients, err := e.hypr.Clients()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd auto-park: %v\n", err)
		return
	}
	i := slices.IndexFunc(clients, func(c hypr.Window) bool { return c.Address == addr })
	if i < 0 || clients[i].Floating || clients[i].Workspace.ID != wsID || windows.IsIgnored(clients[i].Class) || isIsolatedClient(clients[i].Pid) {
		return
	}
	if windows.Parked(e.state.GetThreeBody(wsID), clients) != nil {
		return
	}
	tiled := windows.Tiled(clients, wsID)
	slaves := windows.GetSlaves(tiled)
	j := windows.SlaveIndex(slaves, addr)
	if len(tiled) != 3 || len(slaves) != 2 || j < 0 {
		return
	}
	prev := slaves[1-j].Address
	if err := windows.Park(e.hypr, slaves[1-j], wsID); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd auto-park: park %s: %v\n", prev, err)
		return
	}
	if err := e.hypr.FocusWindow(addr); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd auto-park: focus %s: %v\n", addr, err)
	}
	e.state.SetThreeBody(wsID, &state.ThreeBodyState{Master: tiled[0].Address, Active: addr, Shadow: prev})
}

func (e *EventLoop) refit() {
	if err := windows.RefitAll(e.hypr, e.state); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd refit: %v\n", err)
	}
}

func (e *EventLoop) refitMonocle() {
	if err := wm.NewMonocle(e.hypr, e.state).Refit(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd refit: %v\n", err)
	}
}

// armSettle uses a heuristic delay; Hyprland has no settled event.
func (e *EventLoop) armSettle() {
	if e.settle == nil {
		e.settle = time.AfterFunc(displaySettle, e.settled)
		return
	}
	e.settle.Reset(displaySettle)
}

func (e *EventLoop) settled() {
	select {
	case <-e.done:
		return
	default:
	}
	monitors, err := e.hypr.Monitors()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd settle: %v\n", err)
		return
	}
	if len(monitors) == 0 || slices.ContainsFunc(monitors, func(m hypr.Monitor) bool { return m.Name == fallbackMonitor }) {
		return
	}
	e.state.LockLayout()
	e.refitMonocle()
	e.refit()
	if err := windows.Recenter(e.hypr, e.state); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd recenter: %v\n", err)
	}
	e.state.UnlockLayout()
}

func (e *EventLoop) refitWorkspace(ws int) {
	if err := windows.Refit(e.hypr, e.state, ws); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd refit: %v\n", err)
	}
}

func hexAddress(addr string) string {
	if strings.HasPrefix(addr, "0x") {
		return addr
	}
	return "0x" + addr
}

func (e *EventLoop) handleMonocleClose(addr string) {
	if err := wm.NewMonocle(e.hypr, e.state).Closed(addr); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd monocle: %v\n", err)
	}
}

func (e *EventLoop) notifyWorkspace() {
	if e.subs == nil {
		return
	}
	e.subs.Notify("workspace", workspacePayload(e.state, e.notices.Attention()))
}
