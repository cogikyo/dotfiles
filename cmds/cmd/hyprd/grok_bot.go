package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/wm"
)

const (
	grokBotClass       = "grok-bot"
	grokBotExeName     = "grok-bot"
	grokBotXMarker     = "--remote-debugging-port=9223"
	grokBotTrendMarker = "--remote-debugging-port=9222"
	grokBotXWorkspace  = "grok-bot-x"
	grokBotXEntry      = "grok-bot-x"
	grokBotTrendEntry  = "grok-bot"
	grokBotTrendWS     = 1

	grokBotUsage        = "usage: grok-bot [open|restart] [x|trend]"
	grokBotOpenTimeout  = 9 * time.Second
	grokBotStopTimeout  = 4 * time.Second
	grokBotFreshWindow  = 20 * time.Second
	grokBotPollInterval = 150 * time.Millisecond
)

func (e *EventLoop) syncGrokBot(clients []hypr.Window) {
	live := make(map[string]bool)
	for _, window := range clients {
		if window.Class != grokBotClass || !processHasArg(window.Pid, grokBotXMarker) {
			continue
		}
		live[window.Address] = true
		if err := placeIsolatedWindow(e.hypr, e.state, window, grokBotXWorkspace, !e.grokBotPlaced[window.Address]); err != nil {
			fmt.Fprintf(os.Stderr, "hyprd grok-bot: %v\n", err)
			continue
		}
		e.grokBotPlaced[window.Address] = true
	}
	for address := range e.grokBotPlaced {
		if !live[address] {
			delete(e.grokBotPlaced, address)
		}
	}
}

func parseGrokBotCommand(arg string) (action, pool string, err error) {
	fields := strings.Fields(arg)
	switch len(fields) {
	case 0:
		return "focus", "x", nil
	case 1:
		switch fields[0] {
		case "x", "trend":
			return "focus", fields[0], nil
		case "open", "restart":
			return fields[0], "x", nil
		}
	case 2:
		switch fields[0] {
		case "open":
			if fields[1] == "x" || fields[1] == "trend" {
				return "open", fields[1], nil
			}
		case "restart":
			if fields[1] == "x" {
				return "restart", "x", nil
			}
		}
	}
	return "", "", errors.New(grokBotUsage)
}

func (d *Daemon) handleGrokBot(arg string) string {
	action, pool, err := parseGrokBotCommand(arg)
	if err != nil {
		return "error: " + err.Error()
	}

	d.grokMu.Lock()
	defer d.grokMu.Unlock()

	var result string
	switch action {
	case "open":
		if pool == "trend" {
			_, opened, openErr := d.openGrokBotTrend()
			err = openErr
			if opened {
				result = fmt.Sprintf("opened ws:%d", grokBotTrendWS)
			} else {
				result = fmt.Sprintf("open ws:%d", grokBotTrendWS)
			}
		} else {
			result, err = d.openGrokBotX()
		}
	case "restart":
		result, err = d.restartGrokBotX()
	case "focus":
		if pool == "trend" {
			result, err = d.focusGrokBotTrend()
		} else {
			result, err = d.focusGrokBotX()
		}
	}
	if err != nil {
		return fmt.Sprintf("error: %v", err)
	}
	return result
}

func (d *Daemon) focusGrokBotX() (string, error) {
	if _, err := d.openGrokBotX(); err != nil {
		return "", err
	}
	if err := d.hypr.FocusNamedWorkspace(grokBotXWorkspace); err != nil {
		return "", err
	}
	return "focused name:" + grokBotXWorkspace, nil
}

func (d *Daemon) focusGrokBotTrend() (string, error) {
	win, _, err := d.openGrokBotTrend()
	if err != nil {
		return "", err
	}
	if err := wm.NewThreeBody(d.hypr, d.state).Show(win.Address, grokBotTrendWS); err != nil {
		return "", err
	}
	return fmt.Sprintf("focused ws:%d", grokBotTrendWS), nil
}

func (d *Daemon) openGrokBotX() (string, error) {
	clients, err := d.hypr.Clients()
	if err != nil {
		return "", err
	}
	if win := findGrokBotWindow(clients, grokBotXMarker); win != nil {
		if err := placeIsolatedWindow(d.hypr, d.state, *win, grokBotXWorkspace, win.Workspace.Name != grokBotXWorkspace); err != nil {
			return "", err
		}
		return "open name:" + grokBotXWorkspace, nil
	}
	if err := d.hypr.Exec("gtk-launch " + grokBotXEntry); err != nil {
		return "", fmt.Errorf("launch %s: %w", grokBotXEntry, err)
	}
	win, err := d.waitGrokBotWindow(grokBotXMarker, grokBotOpenTimeout)
	if err != nil {
		return "", fmt.Errorf("%s window did not open within %s", grokBotXEntry, grokBotOpenTimeout)
	}
	if err := placeIsolatedWindow(d.hypr, d.state, *win, grokBotXWorkspace, true); err != nil {
		return "", err
	}
	return "opened name:" + grokBotXWorkspace, nil
}

func (d *Daemon) openGrokBotTrend() (*hypr.Window, bool, error) {
	clients, err := d.hypr.Clients()
	if err != nil {
		return nil, false, err
	}
	if win := findGrokBotWindow(clients, grokBotTrendMarker); win != nil {
		return win, false, nil
	}
	if err := d.hypr.Exec("gtk-launch " + grokBotTrendEntry); err != nil {
		return nil, false, fmt.Errorf("launch %s: %w", grokBotTrendEntry, err)
	}
	win, err := d.waitGrokBotWindow(grokBotTrendMarker, grokBotOpenTimeout)
	if err != nil {
		return nil, false, fmt.Errorf("%s window did not open within %s", grokBotTrendEntry, grokBotOpenTimeout)
	}
	return win, true, nil
}

func (d *Daemon) restartGrokBotX() (string, error) {
	pids := grokBotMainPIDs(grokBotXMarker)
	for _, pid := range pids {
		if procFresh(pid, grokBotFreshWindow) {
			return d.openGrokBotX()
		}
	}
	for _, pid := range pids {
		_ = syscall.Kill(pid, syscall.SIGTERM)
	}
	if len(pids) > 0 {
		deadline := time.Now().Add(grokBotStopTimeout)
		for time.Now().Before(deadline) {
			alive := slices.ContainsFunc(pids, pidAlive)
			if !alive {
				break
			}
			time.Sleep(grokBotPollInterval)
		}
		for _, pid := range pids {
			if pidAlive(pid) {
				return "", fmt.Errorf("%s (pid %d) did not exit within %s", grokBotXEntry, pid, grokBotStopTimeout)
			}
		}
	}
	if _, err := d.openGrokBotX(); err != nil {
		return "", err
	}
	return "restarted name:" + grokBotXWorkspace, nil
}

func (d *Daemon) waitGrokBotWindow(marker string, timeout time.Duration) (*hypr.Window, error) {
	deadline := time.Now().Add(timeout)
	for {
		clients, err := d.hypr.Clients()
		if err == nil {
			if win := findGrokBotWindow(clients, marker); win != nil {
				return win, nil
			}
		}
		if !time.Now().Before(deadline) {
			return nil, errors.New("timed out")
		}
		time.Sleep(grokBotPollInterval)
	}
}

func findGrokBotWindow(clients []hypr.Window, marker string) *hypr.Window {
	for i := range clients {
		if clients[i].Class == grokBotClass && processHasArg(clients[i].Pid, marker) {
			return &clients[i]
		}
	}
	return nil
}

func grokBotMainPIDs(marker string) []int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var pids []int
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		exe, err := os.Readlink(filepath.Join("/proc", entry.Name(), "exe"))
		if err != nil || strings.TrimSuffix(filepath.Base(exe), " (deleted)") != grokBotExeName {
			continue
		}
		cmdline, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "cmdline"))
		if err != nil || !cmdlineHasArg(cmdline, marker) || cmdlineHasPrefix(cmdline, "--type=") {
			continue
		}
		pids = append(pids, pid)
	}
	return pids
}

func procFresh(pid int, window time.Duration) bool {
	info, err := os.Stat(filepath.Join("/proc", strconv.Itoa(pid)))
	if err != nil {
		return false
	}
	return time.Since(info.ModTime()) < window
}

func pidAlive(pid int) bool {
	if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
		return false
	}
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	if i := bytes.LastIndexByte(stat, ')'); i >= 0 && i+2 < len(stat) && stat[i+2] == 'Z' {
		return false
	}
	return true
}
