// Package hypr wraps Hyprland IPC socket communication for hyprd commands.
//
// It exposes a thin typed client over Hyprland's command and event sockets.
package hypr

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"
)

const requestTimeout = 3 * time.Second

// Client communicates with Hyprland via its Unix sockets.
type Client struct {
	socketPath string
}

// NewClient resolves the command socket from HYPRLAND_INSTANCE_SIGNATURE.
func NewClient() (*Client, error) {
	sig := os.Getenv("HYPRLAND_INSTANCE_SIGNATURE")
	if sig == "" {
		return nil, fmt.Errorf("HYPRLAND_INSTANCE_SIGNATURE not set — is Hyprland running?")
	}

	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if runtimeDir == "" {
		runtimeDir = fmt.Sprintf("/run/user/%d", os.Getuid())
	}

	socketPath := filepath.Join(runtimeDir, "hypr", sig, ".socket.sock")
	if _, err := os.Stat(socketPath); err != nil {
		return nil, fmt.Errorf("socket not found: %s", socketPath)
	}

	return &Client{socketPath: socketPath}, nil
}

// EventSocketPath returns the path to the event-streaming socket.
func (c *Client) EventSocketPath() string {
	return filepath.Join(filepath.Dir(c.socketPath), ".socket2.sock")
}

// Request sends a command and returns the raw response, read until Hyprland closes the connection.
// An empty response is an error.
// Dialing has a three-second timeout, followed by a separate three-second deadline for writing and reading.
func (c *Client) Request(command string) ([]byte, error) {
	conn, err := net.DialTimeout("unix", c.socketPath, requestTimeout)
	if err != nil {
		return nil, fmt.Errorf("dial hyprland: %w", err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(requestTimeout)); err != nil {
		return nil, fmt.Errorf("set request deadline: %w", err)
	}

	if _, err := conn.Write([]byte(command)); err != nil {
		return nil, fmt.Errorf("write command: %w", err)
	}

	resp, err := io.ReadAll(conn)
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}
	if len(resp) == 0 {
		return nil, fmt.Errorf("read response: %w", io.EOF)
	}

	return resp, nil
}

// Window mirrors the JSON from `hyprctl -j clients`.
type Window struct {
	Address        string `json:"address"`
	At             [2]int `json:"at"`
	Size           [2]int `json:"size"`
	Workspace      WsRef  `json:"workspace"`
	Monitor        int    `json:"monitor"`
	Floating       bool   `json:"floating"`
	Pinned         bool   `json:"pinned"`
	Class          string `json:"class"`
	InitialClass   string `json:"initialClass"`
	Title          string `json:"title"`
	InitialTitle   string `json:"initialTitle"`
	Pid            int    `json:"pid"`
	Mapped         bool   `json:"mapped"`
	FocusHistoryID int    `json:"focusHistoryID"`
	Fullscreen     int    `json:"fullscreen"`
}

// Covering reports true fullscreen, which draws over top-layer surfaces such as eww; a maximized window does not.
func (w *Window) Covering() bool { return w.Fullscreen&2 != 0 }

// WsRef is a workspace id/name pair embedded in other Hyprland types.
type WsRef struct {
	ID   int    `json:"id"`
	Name string `json:"name"`
}

func (c *Client) ActiveWorkspace() (int, error) {
	data, err := c.Request("j/activeworkspace")
	if err != nil {
		return 0, err
	}

	var ws struct {
		ID int `json:"id"`
	}
	if err := json.Unmarshal(data, &ws); err != nil {
		return 0, fmt.Errorf("parse workspace: %w", err)
	}
	return ws.ID, nil
}

// Locked reports the compositor's session-lock state and rejects a response without the locked field.
func (c *Client) Locked() (bool, error) {
	data, err := c.Request("j/locked")
	if err != nil {
		return false, err
	}

	var s struct {
		Locked *bool `json:"locked"`
	}
	if err := json.Unmarshal(data, &s); err != nil {
		return false, fmt.Errorf("parse locked: %w", err)
	}
	if s.Locked == nil {
		return false, fmt.Errorf("parse locked: missing locked field in %q", data)
	}
	return *s.Locked, nil
}

// Clients returns all windows from `hyprctl -j clients`.
func (c *Client) Clients() ([]Window, error) {
	data, err := c.Request("j/clients")
	if err != nil {
		return nil, err
	}

	var windows []Window
	if err := json.Unmarshal(data, &windows); err != nil {
		return nil, fmt.Errorf("parse clients: %w", err)
	}
	return windows, nil
}

func (c *Client) WorkspaceForPID(pid int) int {
	ws, _ := c.LookupWorkspace(pid)
	return ws
}

func (c *Client) LookupWorkspace(pid int) (int, error) {
	clients, err := c.Clients()
	if err != nil {
		return 0, err
	}
	for _, w := range clients {
		if w.Pid == pid {
			return w.Workspace.ID, nil
		}
	}
	return 0, nil
}

// ActiveWindow returns the focused window, or nil when Hyprland has no active window.
func (c *Client) ActiveWindow() (*Window, error) {
	data, err := c.Request("j/activewindow")
	if err != nil {
		return nil, err
	}

	var w Window
	if err := json.Unmarshal(data, &w); err != nil {
		return nil, fmt.Errorf("parse activewindow: %w", err)
	}

	if w.Address == "" {
		return nil, nil
	}
	return &w, nil
}

// Monitor mirrors the JSON from `hyprctl -j monitors`.
type Monitor struct {
	ID            int     `json:"id"`
	Name          string  `json:"name"`
	Description   string  `json:"description"`
	Width         int     `json:"width"`
	Height        int     `json:"height"`
	PhysicalWidth int     `json:"physicalWidth"`
	Scale         float64 `json:"scale"`
	Transform     int     `json:"transform"`
	MirrorOf      string  `json:"mirrorOf"`
	X             int     `json:"x"`
	Y             int     `json:"y"`
	Focused       bool    `json:"focused"`
	ActiveWS      WsRef   `json:"activeWorkspace"`
	SpecialWS     WsRef   `json:"specialWorkspace"`
	Reserved      [4]int  `json:"reserved"`
}

// maxPPI is denser than any monitor; EDIDs that encode only an aspect ratio, as TVs often do, compute above it.
const maxPPI = 400

// PPI returns the mode's horizontal pixel density, or 0 when the EDID has no usable physical size.
func (m Monitor) PPI() float64 {
	if m.PhysicalWidth <= 0 {
		return 0
	}
	ppi := float64(m.Width) / (float64(m.PhysicalWidth) / 25.4)
	if ppi > maxPPI {
		return 0
	}
	return ppi
}

func (m Monitor) LogicalSize() (w, h float64) {
	w, h = float64(m.Width), float64(m.Height)
	if m.Transform%2 == 1 {
		w, h = h, w
	}
	return w / m.Scale, h / m.Scale
}

func (m Monitor) Area() (w, h float64) {
	w, h = m.LogicalSize()
	return w - float64(m.Reserved[0]+m.Reserved[2]), h - float64(m.Reserved[1]+m.Reserved[3])
}

// Monitors returns all monitors from `hyprctl -j monitors`.
func (c *Client) Monitors() ([]Monitor, error) {
	data, err := c.Request("j/monitors")
	if err != nil {
		return nil, err
	}

	var monitors []Monitor
	if err := json.Unmarshal(data, &monitors); err != nil {
		return nil, fmt.Errorf("parse monitors: %w", err)
	}
	return monitors, nil
}

// FocusedMonitor returns the focused monitor, falling back to monitors[0].
func (c *Client) FocusedMonitor() (*Monitor, error) {
	monitors, err := c.Monitors()
	if err != nil {
		return nil, err
	}

	for _, m := range monitors {
		if m.Focused {
			return &m, nil
		}
	}

	if len(monitors) > 0 {
		return &monitors[0], nil
	}
	return nil, nil
}
