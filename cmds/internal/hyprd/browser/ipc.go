package browser

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"dotfiles/cmds/internal/hyprd/detach"
)

const (
	ipcSocketName      = "hyprd-firefox.sock"
	ipcQuickTimeout    = 3 * time.Second
	ipcApplyTimeout    = 15 * time.Second
	ipcLaunchTimeout   = 15 * time.Second
	ipcStartupGrace    = 3 * time.Second
	ipcBlankStartupURL = "about:blank"
	layoutExtDataKey   = "hyprd/layout"
)

type ipcBaseResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type ipcPingResponse struct {
	ipcBaseResponse
	PID     int  `json:"pid"`
	Ready   bool `json:"ready"`
	Windows int  `json:"windows"`
}

type ipcTab struct {
	URL        string `json:"url"`
	Title      string `json:"title"`
	Pinned     bool   `json:"pinned"`
	Hidden     bool   `json:"hidden"`
	GroupID    string `json:"groupId"`
	Group      string `json:"group"`
	GroupColor string `json:"groupColor"`
	Collapsed  bool   `json:"collapsed"`
}

type ipcWindow struct {
	WindowID string   `json:"windowId"`
	Layout   string   `json:"layout"`
	Title    string   `json:"title"`
	Active   bool     `json:"active"`
	Selected int      `json:"selected"`
	Tabs     []ipcTab `json:"tabs"`
}

type ipcWindowsResponse struct {
	ipcBaseResponse
	Windows []ipcWindow `json:"windows"`
}

type ipcApplyResponse struct {
	ipcBaseResponse
	WindowID string `json:"windowId"`
	Layout   string `json:"layout"`
	Title    string `json:"title"`
	Created  bool   `json:"created"`
}

type ipcRestoreGroupResponse struct {
	ipcBaseResponse
	WindowID string `json:"windowId"`
	Group    string `json:"group"`
	Tabs     int    `json:"tabs"`
}

type ipcTagResponse struct {
	ipcBaseResponse
	WindowID string `json:"windowId"`
	Layout   string `json:"layout"`
}

type ipcOpenTabResponse struct {
	ipcBaseResponse
	WindowID string `json:"windowId"`
}

type ipcSlotResponse struct {
	ipcBaseResponse
	Loaded bool `json:"loaded"`
}

type ipcOpenBlankResponse struct {
	ipcBaseResponse
	WindowID string `json:"windowId"`
	Title    string `json:"title"`
	Created  bool   `json:"created"`
}

func (b *Browser) ipcSocketPath() string {
	if b != nil && b.socketPath != "" {
		return b.socketPath
	}
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		return filepath.Join(dir, ipcSocketName)
	}
	return filepath.Join("/tmp", ipcSocketName)
}

func (b *Browser) ipcCall(req any, resp any, timeout time.Duration) error {
	path := b.ipcSocketPath()
	conn, err := net.DialTimeout("unix", path, min(timeout, 2*time.Second))
	if err != nil {
		return fmt.Errorf("firefox bridge is not running: %w", err)
	}
	defer conn.Close()

	_ = conn.SetDeadline(time.Now().Add(timeout))
	data, err := json.Marshal(req)
	if err != nil {
		return fmt.Errorf("encode firefox ipc request: %w", err)
	}
	data = append(data, '\n')
	if _, err := conn.Write(data); err != nil {
		return fmt.Errorf("write firefox ipc request: %w", err)
	}

	reader := bufio.NewReader(conn)
	line, err := reader.ReadBytes('\n')
	if err != nil && len(line) == 0 {
		return fmt.Errorf("read firefox ipc response: %w", err)
	}
	if err := json.Unmarshal(line, resp); err != nil {
		return fmt.Errorf("decode firefox ipc response: %w", err)
	}
	return nil
}

func (b *Browser) ipcPing() (ipcPingResponse, error) {
	var resp ipcPingResponse
	if err := b.ipcCall(map[string]any{"op": "ping"}, &resp, ipcQuickTimeout); err != nil {
		return resp, err
	}
	if !resp.OK {
		return resp, errors.New(resp.Error)
	}
	return resp, nil
}

func (b *Browser) ipcWindows() ([]ipcWindow, error) {
	var resp ipcWindowsResponse
	if err := b.ipcCall(map[string]any{"op": "windows"}, &resp, ipcQuickTimeout); err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, errors.New(resp.Error)
	}
	return resp.Windows, nil
}

func (b *Browser) ipcTag(windowID, layout string) error {
	var resp ipcTagResponse
	err := b.ipcCall(map[string]any{
		"op":       "tag",
		"windowId": windowID,
		"layout":   layout,
	}, &resp, ipcQuickTimeout)
	if err != nil {
		return err
	}
	if !resp.OK {
		return errors.New(resp.Error)
	}
	return nil
}

func (b *Browser) ipcApply(layout, windowID string, reuseBlank bool, winState map[string]any) (ipcApplyResponse, error) {
	var resp ipcApplyResponse
	err := b.ipcCall(map[string]any{
		"op":         "apply",
		"layout":     layout,
		"windowId":   windowID,
		"reuseBlank": reuseBlank,
		"window":     winState,
	}, &resp, ipcApplyTimeout)
	if err != nil {
		return resp, err
	}
	if !resp.OK {
		return resp, errors.New(resp.Error)
	}
	return resp, nil
}

func (b *Browser) ipcRestoreGroup(windowID, layout, groupID string, group SnapshotItem) (ipcRestoreGroupResponse, error) {
	tabs := make([]map[string]string, 0, len(group.Tabs))
	for _, tab := range group.Tabs {
		if strings.TrimSpace(tab.URL) == "" {
			continue
		}
		tabs = append(tabs, map[string]string{
			"url":   tab.URL,
			"title": tab.Title,
		})
	}
	var resp ipcRestoreGroupResponse
	err := b.ipcCall(map[string]any{
		"op":       "restore-group",
		"windowId": windowID,
		"layout":   layout,
		"group": map[string]any{
			"id":        groupID,
			"name":      group.Group,
			"color":     group.Color,
			"collapsed": group.Collapsed,
			"tabs":      tabs,
		},
	}, &resp, ipcApplyTimeout)
	if err != nil {
		return resp, err
	}
	if !resp.OK {
		return resp, errors.New(resp.Error)
	}
	return resp, nil
}

func (b *Browser) ipcOpenTab(windowID, url string) error {
	var resp ipcOpenTabResponse
	err := b.ipcCall(map[string]any{
		"op":       "open-tab",
		"windowId": windowID,
		"url":      url,
	}, &resp, ipcQuickTimeout)
	if err != nil {
		return err
	}
	if !resp.OK {
		return errors.New(resp.Error)
	}
	return nil
}

func (b *Browser) ipcSlot(windowID, layout string, tab int, url string) (bool, error) {
	var resp ipcSlotResponse
	err := b.ipcCall(map[string]any{
		"op":       "slot",
		"windowId": windowID,
		"layout":   layout,
		"tab":      tab,
		"url":      url,
	}, &resp, ipcQuickTimeout)
	if err != nil {
		return false, err
	}
	if !resp.OK {
		return false, errors.New(resp.Error)
	}
	return resp.Loaded, nil
}

func (b *Browser) ipcOpenBlank(url string) (ipcOpenBlankResponse, error) {
	var resp ipcOpenBlankResponse
	err := b.ipcCall(map[string]any{
		"op":  "open-blank",
		"url": url,
	}, &resp, ipcApplyTimeout)
	if err != nil {
		return resp, err
	}
	if !resp.OK {
		return resp, errors.New(resp.Error)
	}
	return resp, nil
}

// ensureFirefoxIPC verifies the live firefox.cfg IPC bridge is ready, launching Firefox if hyprd's profile is not running.
func (b *Browser) ensureFirefoxIPC(targetWorkspace int) (starting bool, err error) {
	if ping, err := b.ipcPing(); err == nil {
		if ping.Ready {
			return false, nil
		}
		return true, b.waitForIPCReady(ipcLaunchTimeout, false)
	}

	profile, err := discoverFirefoxProfile()
	if err != nil {
		return false, err
	}
	if profile.running() {
		// Give an already-starting Firefox a short grace window to bring up its IPC socket.
		if err := b.waitForIPCReady(ipcStartupGrace, false); err == nil {
			return true, nil
		}
		return false, fmt.Errorf("firefox is running without hyprd IPC (%s); install firefox.cfg (dctl setup system) and restart Firefox", b.ipcSocketPath())
	}

	if err := b.launchBlankFirefox(profile, targetWorkspace); err != nil {
		return false, err
	}
	if err := b.waitForIPCReady(ipcLaunchTimeout, true); err != nil {
		return false, fmt.Errorf("firefox started without hyprd IPC (%s): %w", b.ipcSocketPath(), err)
	}
	return true, nil
}

func (b *Browser) waitForIPCReady(timeout time.Duration, requireWindow bool) error {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		ping, err := b.ipcPing()
		if err == nil {
			if ping.Ready && (!requireWindow || ping.Windows > 0) {
				return nil
			}
			lastErr = fmt.Errorf("waiting for Firefox session readiness (ready=%t windows=%d)", ping.Ready, ping.Windows)
		} else {
			lastErr = err
		}
		time.Sleep(100 * time.Millisecond)
	}
	if lastErr == nil {
		lastErr = errors.New("timed out waiting for Firefox IPC")
	}
	return lastErr
}

func (b *Browser) launchBlankFirefox(profile firefoxProfile, targetWorkspace int) error {
	cmd := append(slices.Clone(b.browserCommandParts()), "--profile", profile.Root, ipcBlankStartupURL)
	if b.hypr != nil {
		if targetWorkspace > 0 {
			return b.hypr.ExecOnWorkspace(shellQuoteCommand(cmd), targetWorkspace, true)
		}
		return b.hypr.Exec(shellQuoteCommand(cmd))
	}
	return detach.Start(exec.Command(cmd[0], cmd[1:]...))
}
