package notify

import (
	"cmp"
	"slices"
	"strings"
)

// View is the `hyprd subscribe notifications` payload: the whole state, resent on every change.
type View struct {
	Count   int     `json:"count"`
	Quiet   bool    `json:"quiet"`
	Paused  bool    `json:"paused"`
	Toast   Item    `json:"toast"`
	Open    []Item  `json:"open"`
	History []Item  `json:"history"`
	Lock    []Tally `json:"lock"`
}

// Item renders one notice on one line per field; Toast has ID 0 when nothing is toasting.
type Item struct {
	ID      uint32 `json:"id"`
	App     string `json:"app"`
	Summary string `json:"summary"`
	Body    string `json:"body"`
	Icon    string `json:"icon"`
	Urgency string `json:"urgency"`
	Color   string `json:"color"`
	Time    string `json:"time"`
	Pinned  bool   `json:"pinned"`
	Action  string `json:"action"`
	Replay  bool   `json:"replay"`
}

// Tally counts one app's open notices for the lock screen.
type Tally struct {
	App   string `json:"app"`
	Count int    `json:"count"`
}

// View renders the store for subscribers.
func (n *Notifier) View() View {
	snap := n.store.Snapshot()
	v := View{
		Count:   len(snap.Open),
		Quiet:   snap.Quiet,
		Paused:  snap.Paused,
		Open:    make([]Item, 0, len(snap.Open)),
		History: make([]Item, 0, len(snap.History)),
		Lock:    []Tally{},
		Toast:   Item{Icon: resolveIcon("dialog-information")},
	}
	for _, notice := range snap.Open {
		item := n.item(&notice)
		v.Open = append(v.Open, item)
		if notice.ID == snap.Toast {
			v.Toast = item
		}
		app := notice.App
		if notice.Entry == "opencode" {
			app = "opencode"
		}
		if i := slices.IndexFunc(v.Lock, func(t Tally) bool { return t.App == app }); i >= 0 {
			v.Lock[i].Count++
		} else {
			v.Lock = append(v.Lock, Tally{App: app, Count: 1})
		}
	}
	for _, notice := range snap.History {
		v.History = append(v.History, n.item(&notice))
	}
	slices.SortStableFunc(v.Lock, func(a, b Tally) int {
		return cmp.Or(cmp.Compare(b.Count, a.Count), strings.Compare(a.App, b.App))
	})
	return v
}

func (n *Notifier) item(notice *Notice) Item {
	cfg := &n.config().Notify
	style := cmp.Or(notice.Style, cfg.Urgency[notice.Urgency.String()].Style)
	summary := strings.Join(strings.Fields(notice.Summary), " ")
	body := strings.Join(strings.Fields(notice.Body), " ")
	if summary == "" {
		summary, body = body, ""
	}
	action, _ := notice.Default()
	return Item{
		ID:      notice.ID,
		App:     notice.App,
		Summary: summary,
		Body:    body,
		Icon:    cmp.Or(notice.Icon, resolveIcon("dialog-information")),
		Urgency: notice.Urgency.String(),
		Color:   cfg.Styles[style].Foreground,
		Time:    notice.Time.Format("15:04"),
		Pinned:  notice.Pinned(),
		Action:  action.Label,
		Replay:  notice.Replayable(),
	}
}

// Attention lists the lowercased classes that open notices route focus to, which the workspace pills mark.
func (n *Notifier) Attention() []string {
	classes := []string{}
	for _, notice := range n.store.Snapshot().Open {
		if r := notice.Route; r != nil && r.Kind == RouteApp {
			classes = append(classes, strings.ToLower(r.Class))
		}
	}
	slices.Sort(classes)
	return slices.Compact(classes)
}
