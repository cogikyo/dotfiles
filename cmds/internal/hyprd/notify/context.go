package notify

import (
	"context"
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/hyprd/kitty"
	"dotfiles/cmds/internal/hyprd/wm"
)

var opencodeTitles = map[string]string{
	"start":      "Working",
	"complete":   "Jobs done",
	"lane":       "Lane done",
	"idle":       "Waiting for input",
	"permission": "Permission needed",
	"question":   "Question asked",
	"error":      "Session error",
}

// Request is a hook event that the CLI or the OpenCode plugin sends over the hyprd socket.
type Request struct {
	Source               string `json:"source"`
	Event                string `json:"event"`
	App                  string `json:"app,omitempty"`
	Command              string `json:"command,omitempty"`
	Message              string `json:"message,omitempty"`
	LastAssistantMessage string `json:"last_assistant_message,omitempty"`
	KittyPID             int    `json:"kitty_pid,omitempty"`
	KittyWindowID        int    `json:"kitty_window_id,omitempty"`
}

type kittyContext struct {
	PID         int
	WindowID    int
	TabID       string
	WorkspaceID int
	App         string
}

// Hook handles a hook event; a viewed ack applies at once so it orders against notices still resolving.
func (n *Notifier) Hook(req Request) error {
	switch {
	case req.Source == "opencode" && req.Event == "viewed":
		if req.KittyPID > 0 && req.KittyWindowID > 0 {
			n.store.Ack(req.KittyPID, req.KittyWindowID)
		}
	case req.Source == "opencode":
		if _, ok := opencodeTitles[req.Event]; !ok {
			return errors.New("unknown opencode event: " + req.Event)
		}
		birth := n.store.Stamp()
		go n.opencode(req, birth)
	case req.Source == "kitty":
		command := strings.TrimSpace(req.Command)
		if command == "" || strings.HasPrefix(command, "opencode") {
			return nil
		}
		n.store.Post(&Notice{
			App:       "kitty",
			Summary:   "\uf253 Finished",
			Body:      clip(command, 1024),
			Urgency:   Normal,
			Hold:      5 * time.Second,
			Transient: true,
		}, 0)
	default:
		return errors.New("unknown notify source: " + req.Source)
	}
	return nil
}

func (n *Notifier) opencode(req Request, birth uint64) {
	ctx := n.resolveContext(req)
	if ctx.PID <= 0 || ctx.WindowID <= 0 || ctx.App == "" || strings.EqualFold(ctx.App, "opencode") {
		return
	}
	message := req.Message
	if req.Event == "complete" {
		message = req.LastAssistantMessage
	}
	cfg := &n.config().Notify
	event := cfg.AgentEvents[req.Event]
	notice := &Notice{
		App:     ctx.App,
		Entry:   "opencode",
		Summary: preferredSummary(message, opencodeTitles[req.Event], 80),
		Icon:    workspaceIcon(ctx.WorkspaceID),
		Urgency: Normal,
		Style:   event.Style,
		Route:   &Route{Kind: RoutePane, PID: ctx.PID, Window: ctx.WindowID},
		Key:     "pane:" + strconv.Itoa(ctx.PID) + ":" + strconv.Itoa(ctx.WindowID) + ":" + req.Event,
		Hold:    time.Duration(event.Timeout) * time.Millisecond,
	}
	notice.Transient = notice.Hold > 0
	if _, fresh := n.store.Post(notice, birth); fresh {
		n.play(event.Sound, event.Volume)
	}
}

func (n *Notifier) resolveContext(req Request) *kittyContext {
	ctx := &kittyContext{PID: req.KittyPID, WindowID: req.KittyWindowID, App: strings.TrimSpace(req.App)}
	if ctx.PID > 0 {
		ctx.WorkspaceID = n.hypr.WorkspaceForPID(ctx.PID)
	}
	if ctx.PID > 0 && ctx.WindowID > 0 {
		ctx.TabID, ctx.App = tabContext(ctx.PID, ctx.WindowID)
	}
	if ctx.WorkspaceID == 0 {
		if ws, err := n.hypr.ActiveWorkspace(); err == nil {
			ctx.WorkspaceID = ws
		}
	}
	return ctx
}

func tabContext(pid, windowID int) (string, string) {
	windows, err := kitty.NewClient(pid).FullState(context.Background())
	if err != nil {
		return "", ""
	}
	for _, win := range windows {
		for _, tab := range win.Tabs {
			for _, pane := range tab.Windows {
				if pane.ID == windowID {
					return pane.Env["KITTY_TAB_ID"], tabIcon(tab.Title)
				}
			}
		}
	}
	return "", ""
}

func (n *Notifier) focusPane(pid, window int) {
	tabID, _ := tabContext(pid, window)
	if err := wm.NewThreeBody(n.hypr, n.state).ShowPane(context.Background(), pid, window, tabID); err != nil {
		logf("focus pane pid=%d window=%d: %v", pid, window, err)
	}
}

// workspaceIcon returns the workspace's symbolic icon, which the pill recolors to the notice's accent.
func workspaceIcon(ws int) string {
	name := workspaceIcons[ws]
	if name == "" {
		return ""
	}
	return resolveIcon(filepath.Join(config.ExpandPath(iconsDir), "ws-"+name+"-symbolic.svg"))
}

func preferredSummary(primary, fallback string, max int) string {
	text := sanitizeLine(primary)
	if isSDKSummaryMarker(text) {
		text = ""
	}
	if text == "" {
		text = sanitizeLine(fallback)
	}
	return clip(text, max)
}

func isSDKSummaryMarker(text string) bool {
	switch strings.ToLower(strings.TrimSpace(text)) {
	case "tool-calls", "stop", "length", "content-filter", "pause", "other", "unknown":
		return true
	default:
		return false
	}
}

// sanitizeLine returns the first non-blank line with markdown noise stripped.
func sanitizeLine(input string) string {
	for line := range strings.SplitSeq(input, "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimLeft(line, "#")
		line = strings.TrimSpace(line)
		line = strings.ReplaceAll(line, "**", "")
		line = strings.ReplaceAll(line, "`", "")
		if line != "" {
			return line
		}
	}
	return ""
}
