// Package notify serves org.freedesktop.Notifications for hyprd.
// It stores every notice and feeds the eww bell pill and the lock screen.
package notify

import (
	"cmp"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
	"dotfiles/cmds/internal/hyprd/wm"

	"github.com/godbus/dbus/v5"
)

const (
	minHold = time.Second
	// maxKey drops actions with absurd keys; keys are echoed back verbatim, so they are never cut.
	maxKey = 1024
)

var (
	markupBreak = regexp.MustCompile(`(?i)<br\s*/?>`)
	markupTag   = regexp.MustCompile(`(?i)</?(b|i|u|s|a|img|span|p|tt|big|small|sub|sup)\b[^>]*>`)
)

// Notifier turns D-Bus calls and hyprd's own events into notices and runs their routes.
type Notifier struct {
	hypr   *hypr.Client
	state  *state.State
	config func() *config.HyprConfig
	store  *Store
	bus    atomic.Pointer[Bus]
	sounds chan sound
	dirty  chan struct{}

	// OnChange runs after every store change, outside its lock.
	OnChange func()
	// Run performs health and setup routes, which belong to the daemon.
	Run func(Route)
}

// New loads the notice store; Start runs it once OnChange and Run are set.
func New(h *hypr.Client, s *state.State, cfg func() *config.HyprConfig, lock func() bool) *Notifier {
	n := &Notifier{hypr: h, state: s, config: cfg, sounds: make(chan sound, 32), dirty: make(chan struct{}, 1)}
	n.store = OpenStore(storePath(), Gates{Share: s.GetScreenShare, Lock: lock}, n.changed)
	go playSounds(n.sounds)
	return n
}

func storePath() string {
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(base, "hyprd", "notify.json")
}

func (n *Notifier) changed() {
	select {
	case n.dirty <- struct{}{}:
	default:
	}
}

// publish runs OnChange off the D-Bus reply path, so a stalled subscriber cannot delay Notify replies.
func (n *Notifier) publish() {
	for range n.dirty {
		snap := n.store.Snapshot()
		keep := make(map[string]bool)
		for _, notice := range slices.Concat(snap.Open, snap.History) {
			keep[notice.Icon] = true
		}
		pruneImages(keep)
		if n.OnChange != nil {
			n.OnChange()
		}
	}
}

// Start publishes store changes and arms toast timers, then serves org.freedesktop.Notifications, queueing behind any current owner.
func (n *Notifier) Start() error {
	go n.publish()
	n.store.Arm()
	bus, err := startBus(n)
	if err != nil {
		n.store.Unbind()
		return err
	}
	n.bus.Store(bus)
	return nil
}

// Stop releases the bus name and writes the store with its toast deadlines intact.
func (n *Notifier) Stop() {
	n.store.Halt()
	if bus := n.bus.Load(); bus != nil {
		bus.close()
	}
	n.store.Unbind()
	n.store.save()
}

// Status reports bus ownership for `hyprd status`.
func (n *Notifier) Status() string {
	bus := n.bus.Load()
	switch {
	case bus == nil:
		return "notifications: off"
	case bus.owned.Load():
		return "notifications: owner"
	default:
		return "notifications: queued"
	}
}

// receive turns a D-Bus Notify call into a stored notice and returns its ID.
func (n *Notifier) receive(sender string, app string, replaces uint32, icon, summary, body string,
	actions []string, hints map[string]dbus.Variant, timeout int32,
) uint32 {
	cfg := &n.config().Notify
	notice := &Notice{
		Sender:    sender,
		App:       clip(app, 128),
		Entry:     clip(hintString(hints, "desktop-entry"), 128),
		Summary:   plain(summary, 256),
		Body:      plain(body, 1024),
		Urgency:   hintUrgency(hints),
		Transient: hintBool(hints, "transient"),
		Resident:  hintBool(hints, "resident"),
		Tag:       clip(cmp.Or(hintString(hints, "x-dunst-stack-tag"), hintString(hints, "x-canonical-private-synchronous")), 128),
	}
	app = strings.ToLower(notice.App)
	if hidden(cfg, app, notice.Summary) {
		return n.store.Reserve()
	}
	if slices.Contains(cfg.StackApps, app) && notice.Tag == "" {
		notice.Tag = "stack"
	}
	for i := 0; i+1 < len(actions) && len(notice.Actions) < 8; i += 2 {
		if key := actions[i]; key != "" && len(key) <= maxKey {
			notice.Actions = append(notice.Actions, Action{Key: key, Label: clip(actions[i+1], 64)})
		}
	}
	if target, ok := focusTarget(cfg, app, notice.Entry); ok {
		notice.Route = &Route{Kind: RouteApp, Workspace: target.Workspace, Class: target.Class, Title: target.Title}
	} else {
		notice.Class = n.windowClass(notice.Entry, app)
	}
	switch {
	case timeout == 0:
	case timeout < 0:
		notice.Hold = time.Duration(cfg.Urgency[notice.Urgency.String()].Toast) * time.Millisecond
	default:
		notice.Hold = time.Duration(timeout) * time.Millisecond
	}
	if notice.Hold > 0 {
		notice.Hold = max(notice.Hold, minHold)
	}
	notice.Icon = noticeIcon(hints, icon, notice.Entry, app)

	id, fresh := n.store.Notify(notice, replaces)
	if fresh && !hintBool(hints, "suppress-sound") {
		n.play(appSound(cfg, notice), 0)
	}
	return id
}

func noticeIcon(hints map[string]dbus.Variant, icon, entry, app string) string {
	for _, key := range []string{"image-data", "image_data"} {
		if v, ok := hints[key]; ok {
			if path := saveImage(v); path != "" {
				return path
			}
		}
	}
	for _, name := range []string{hintString(hints, "image-path"), hintString(hints, "image_path"), icon} {
		if path := resolveIcon(name); path != "" {
			return path
		}
	}
	if v, ok := hints["icon_data"]; ok {
		if path := saveImage(v); path != "" {
			return path
		}
	}
	return cmp.Or(resolveIcon(entry), resolveIcon(app))
}

func hidden(cfg *config.NotifyConfig, app, summary string) bool {
	summary = strings.ToLower(summary)
	return slices.ContainsFunc(cfg.Hidden[app], func(needle string) bool {
		return needle != "" && strings.Contains(summary, needle)
	})
}

// windowClass returns the class of the first open window whose class matches one of names, ignoring case.
func (n *Notifier) windowClass(names ...string) string {
	if n.hypr == nil {
		return ""
	}
	clients, err := n.hypr.Clients()
	if err != nil {
		logf("window class: %v", err)
		return ""
	}
	for _, name := range names {
		if i := slices.IndexFunc(clients, func(w hypr.Window) bool { return name != "" && strings.EqualFold(w.Class, name) }); i >= 0 {
			return clients[i].Class
		}
	}
	return ""
}

func focusTarget(cfg *config.NotifyConfig, app, entry string) (config.FocusTarget, bool) {
	for _, key := range []string{app, strings.ToLower(entry)} {
		if target, ok := cfg.ActionFocusApps[key]; ok && target.Class != "" {
			return target, true
		}
	}
	return config.FocusTarget{}, false
}

func appSound(cfg *config.NotifyConfig, notice *Notice) string {
	app := strings.ToLower(notice.App)
	if slices.Contains(cfg.SilentApps, app) {
		return ""
	}
	if app == "kitty" {
		content := strings.ToLower(notice.Summary + " " + notice.Body)
		if slices.ContainsFunc(cfg.KittySilentPatterns, func(needle string) bool {
			return needle != "" && strings.Contains(content, needle)
		}) {
			return ""
		}
	}
	if sound, ok := cfg.AppSounds[app]; ok {
		return sound
	}
	return cfg.Urgency[notice.Urgency.String()].Sound
}

func hintString(hints map[string]dbus.Variant, key string) string {
	s, _ := hints[key].Value().(string)
	return s
}

func hintBool(hints map[string]dbus.Variant, key string) bool {
	switch v := hints[key].Value().(type) {
	case bool:
		return v
	case int32:
		return v != 0
	case byte:
		return v != 0
	}
	return false
}

// hintUrgency reads the urgency byte, which some clients send as another integer type.
func hintUrgency(hints map[string]dbus.Variant) Urgency {
	var level int64 = int64(Normal)
	switch v := hints["urgency"].Value().(type) {
	case byte:
		level = int64(v)
	case int16:
		level = int64(v)
	case uint16:
		level = int64(v)
	case int32:
		level = int64(v)
	case uint32:
		level = int64(v)
	case int64:
		level = v
	case uint64:
		level = int64(v)
	}
	return Urgency(min(max(level, int64(Low)), int64(Critical)))
}

// plain reduces a body to plain text: hyprd advertises no body-markup, but some senders send it anyway.
func plain(s string, limit int) string {
	s = markupBreak.ReplaceAllString(s, "\n")
	s = markupTag.ReplaceAllString(s, "")
	return clip(s, limit)
}

func clip(s string, limit int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > limit {
		return string(r[:limit])
	}
	return s
}

// Send posts hyprd's own notice; it stays pinned until acted on, and repeats coalesce.
func (n *Notifier) Send(app, urgency, title, body string) {
	n.store.Post(&Notice{
		App:     cmp.Or(app, "hyprd"),
		Summary: clip(title, 256),
		Body:    clip(body, 1024),
		Urgency: ParseUrgency(urgency),
		Key:     "send:" + app + ":" + title,
	}, 0)
}

// Prompt posts a pinned notice whose action runs route; a newer prompt with the same key replaces it.
func (n *Notifier) Prompt(key, app string, urgency Urgency, title, body, label string, route Route) {
	n.store.Post(&Notice{
		App:     app,
		Summary: clip(title, 256),
		Body:    clip(body, 1024),
		Urgency: urgency,
		Actions: []Action{{Key: "default", Label: label}},
		Route:   &route,
		Key:     key,
	}, 0)
}

// Invoke fires a notice's default action and route, as a click on it does.
func (n *Notifier) Invoke(id uint32) bool {
	notice, ok := n.store.Invoke(id)
	if ok {
		n.state.LockLayout()
		n.run(notice)
		n.state.UnlockLayout()
	}
	return ok
}

// Replay reruns a closed notice's route, or focuses its app's window when it has none; the notice stays closed.
func (n *Notifier) Replay(id uint32) bool {
	notice, ok := n.store.Replay(id)
	if !ok {
		return false
	}
	if notice.Route == nil {
		notice.Route = &Route{Kind: RouteApp, Class: notice.Class}
	}
	n.state.LockLayout()
	n.run(notice)
	n.state.UnlockLayout()
	return true
}

// Activate acts on the toast while it is visible, else the newest pane notice; the caller holds the layout lock.
func (n *Notifier) Activate(visible bool) (string, bool) {
	notice, ok := n.store.Activate(visible)
	if !ok {
		return "", false
	}
	return "notification: " + cmp.Or(n.run(notice), "action"), true
}

// Close closes a notice as dismissed, as its close control does.
func (n *Notifier) Close(id uint32) bool { return n.store.Close(id, Dismissed) }

// Dismiss closes the toast; a pinned toast only collapses.
func (n *Notifier) Dismiss() bool { return n.store.Dismiss() }

// Clear closes every open notice as dismissed, pinned ones included.
func (n *Notifier) Clear() bool { return n.store.Clear() }

// Focus records the focused window class, closing the notices that route to it.
func (n *Notifier) Focus(class string) { n.store.Focus(class) }

// Sync rereads the share and lock pause gates.
func (n *Notifier) Sync() { n.store.Sync() }

// Quiet applies "on", "off", "toggle", or "status" and reports the result.
func (n *Notifier) Quiet(arg string) (string, error) {
	var update func(bool) bool
	switch arg {
	case "", "toggle":
		update = func(on bool) bool { return !on }
	case "on":
		update = func(bool) bool { return true }
	case "off":
		update = func(bool) bool { return false }
	case "status":
		update = func(on bool) bool { return on }
	default:
		return "", fmt.Errorf("usage: quiet [toggle|on|off|status]")
	}
	if n.store.SetQuiet(update) {
		return "quiet: on", nil
	}
	return "quiet: off", nil
}

// run performs a notice's route and names what it focused.
func (n *Notifier) run(notice Notice) string {
	r := notice.Route
	if r == nil {
		return ""
	}
	switch r.Kind {
	case RouteApp:
		focused, err := n.focusApp(r)
		if err != nil {
			logf("focus %s: %v", r.Class, err)
		}
		return focused
	case RoutePane:
		n.store.Ack(r.PID, r.Window)
		n.focusPane(r.PID, r.Window)
		return "focus pane"
	default:
		if n.Run != nil {
			n.Run(*r)
		}
		return string(r.Kind)
	}
}

// focusApp reports which window or workspace it focused, empty when the target is not on screen anywhere.
func (n *Notifier) focusApp(r *Route) (string, error) {
	clients, err := n.hypr.Clients()
	if err != nil {
		return "", err
	}
	owner := n.state.GetThreeBody(r.Workspace)
	var home, other *hypr.Window
	for i := range clients {
		client := &clients[i]
		switch {
		case !windows.MatchesTarget(client, r.Class, r.Title):
		case r.Workspace > 0 && (client.Workspace.ID == r.Workspace || owner.Has(client.Address)):
			home = client
		case other == nil:
			other = client
		}
	}
	if match := cmp.Or(home, other); match != nil {
		if err := wm.NewThreeBody(n.hypr, n.state).Show(match.Address, r.Workspace); err != nil {
			return "", err
		}
		return "focus " + r.Class, nil
	}
	if r.Workspace > 0 {
		if err := n.hypr.FocusWorkspace(r.Workspace); err != nil {
			return "", err
		}
		return "workspace " + strconv.Itoa(r.Workspace), nil
	}
	return "", nil
}

// logf writes one decision line to the journal, where `journalctl --user -u hyprd` can replay an incident.
func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "hyprd notify: "+format+"\n", args...)
}
