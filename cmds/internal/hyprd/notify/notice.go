package notify

import (
	"fmt"
	"slices"
	"time"
)

// Urgency is the freedesktop urgency level carried by the urgency hint.
type Urgency uint8

const (
	Low Urgency = iota
	Normal
	Critical
)

var urgencyNames = []string{"low", "normal", "critical"}

func (u Urgency) String() string {
	if int(u) < len(urgencyNames) {
		return urgencyNames[u]
	}
	return urgencyNames[Normal]
}

func (u Urgency) MarshalText() ([]byte, error) { return []byte(u.String()), nil }

func (u *Urgency) UnmarshalText(text []byte) error {
	i := slices.Index(urgencyNames, string(text))
	if i < 0 {
		return fmt.Errorf("unknown urgency %q", text)
	}
	*u = Urgency(i)
	return nil
}

// ParseUrgency maps a CLI urgency name to its level, defaulting to Normal.
func ParseUrgency(name string) Urgency {
	var u Urgency
	if u.UnmarshalText([]byte(name)) != nil {
		return Normal
	}
	return u
}

// Reason is the NotificationClosed reason code.
type Reason uint32

const (
	Expired   Reason = 1
	Dismissed Reason = 2
	Recalled  Reason = 3
	Undefined Reason = 4
)

// Stage is an open notice's toast presentation.
type Stage uint8

const (
	// Held notices arrived while paused; their toast has not started.
	Held Stage = iota
	// Showing notices toast until their deadline, or until dismissed when pinned.
	Showing
	// Resting notices count in the bell without toasting.
	Resting
)

// Action is a client-defined action, invoked by key over D-Bus.
type Action struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

// RouteKind names what hyprd itself does when a notice is activated.
type RouteKind string

const (
	RouteApp    RouteKind = "app"
	RoutePane   RouteKind = "pane"
	RouteHealth RouteKind = "health"
	RouteSetup  RouteKind = "setup"
)

// Route is hyprd's own activation for a notice; only the fields of its kind are set.
type Route struct {
	Kind RouteKind `json:"kind"`

	Workspace int    `json:"workspace,omitempty"`
	Class     string `json:"class,omitempty"`
	Title     string `json:"title,omitempty"`

	PID    int `json:"pid,omitempty"`
	Window int `json:"window,omitempty"`

	IDs []string `json:"ids,omitempty"`
}

// Notice is one notification, open or closed.
type Notice struct {
	ID uint32 `json:"id"`
	// Sender is the D-Bus unique name that sent it; empty for hyprd's own notices.
	Sender string `json:"sender,omitempty"`
	App    string `json:"app"`
	Entry  string `json:"entry,omitempty"`
	// Class is the window class of the sending app, found on arrival when no route applies; replay focuses it.
	Class   string  `json:"class,omitempty"`
	Summary string  `json:"summary"`
	Body    string  `json:"body,omitempty"`
	Icon    string  `json:"icon,omitempty"`
	Urgency Urgency `json:"urgency"`
	// Style names a hyprd.yaml notify style; empty derives one from Urgency.
	Style   string   `json:"style,omitempty"`
	Actions []Action `json:"actions,omitempty"`
	Route   *Route   `json:"route,omitempty"`
	// Tag is a stack tag, scoped to App: a newer notice with the same tag supersedes this one.
	Tag string `json:"tag,omitempty"`
	// Key coalesces hyprd's own notices: a newer notice with the same key replaces this one in place.
	Key       string `json:"key,omitempty"`
	Transient bool   `json:"transient,omitempty"`
	Resident  bool   `json:"resident,omitempty"`
	// Hold is the toast length; zero pins the toast until dismissed.
	Hold time.Duration `json:"hold"`
	Time time.Time     `json:"time"`

	Stage Stage     `json:"stage"`
	Until time.Time `json:"until,omitzero"`

	Reason Reason `json:"reason,omitempty"`
}

// Pinned reports whether the notice toasts until dismissed.
func (n *Notice) Pinned() bool { return n.Hold == 0 }

// Default returns the action a click invokes: the "default" key, else a sole action.
func (n *Notice) Default() (Action, bool) {
	if i := slices.IndexFunc(n.Actions, func(a Action) bool { return a.Key == "default" }); i >= 0 {
		return n.Actions[i], true
	}
	if len(n.Actions) == 1 {
		return n.Actions[0], true
	}
	return Action{}, false
}

// Replayable reports whether a closed notice can act again from history: it keeps a route or knows its app's window class.
func (n *Notice) Replayable() bool { return n.Route != nil || n.Class != "" }

// Actionable reports whether activating the notice does anything beyond closing it.
func (n *Notice) Actionable() bool {
	_, ok := n.Default()
	return ok || n.Route != nil
}

func (n *Notice) sameContent(o *Notice) bool {
	return n.App == o.App && n.Summary == o.Summary && n.Body == o.Body && n.Icon == o.Icon &&
		n.Urgency == o.Urgency && slices.Equal(n.Actions, o.Actions)
}
