package notify

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	historyCap = 30
	openCap    = 100
	// pendingLimit bounds how long signals wait for their notice's Notify reply.
	pendingLimit = 2 * time.Second
	// replyGrace covers the gap between godbus handing a reply to the interceptor and writing it.
	replyGrace = 10 * time.Millisecond
)

// Gates reports the pause inputs that hyprd owns outside the store.
type Gates struct {
	Share func() bool
	Lock  func() bool
}

type signal struct {
	id     uint32
	dest   string
	member string
	args   []any
}

type pane struct{ pid, window int }

// Store owns every notice: open ones count in the bell, closed ones keep a short history.
//
// Mutations queue D-Bus signals in order under mu; one bus goroutine drains them.
// A signal waits until its notice's Notify reply reaches the connection, so a client hears of an ID only after receiving it.
type Store struct {
	path    string
	gates   Gates
	changed func()

	mu      sync.Mutex
	bus     string
	next    uint32
	open    []*Notice
	history []*Notice
	quiet   bool
	active  string
	seq     uint64
	acks    map[pane]uint64
	timers  map[uint32]*time.Timer
	loaded  []uint32
	queue   []signal
	pending map[uint32]time.Time
	retry   *time.Timer
	wake    chan struct{}
	mute    bool
	armed   bool
	ver     uint64

	saveMu sync.Mutex
	saved  uint64
}

type storeFile struct {
	Bus     string    `json:"bus"`
	Next    uint32    `json:"next"`
	Quiet   bool      `json:"quiet"`
	Open    []*Notice `json:"open"`
	History []*Notice `json:"history"`
}

// Snapshot is a consistent copy of the store for rendering; both lists are newest first.
type Snapshot struct {
	Open    []Notice
	History []Notice
	Toast   uint32
	Quiet   bool
	Paused  bool
}

// OpenStore loads path if present; changed runs outside the lock after every change.
func OpenStore(path string, gates Gates, changed func()) *Store {
	s := &Store{
		path:    path,
		gates:   gates,
		changed: changed,
		acks:    make(map[pane]uint64),
		timers:  make(map[uint32]*time.Timer),
		pending: make(map[uint32]time.Time),
		wake:    make(chan struct{}, 1),
	}
	if stale, err := filepath.Glob(filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".*")); err == nil {
		for _, tmp := range stale {
			_ = os.Remove(tmp)
		}
	}
	s.load()
	return s
}

func (s *Store) load() {
	data, err := os.ReadFile(s.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			logf("state: %v", err)
		}
		return
	}
	var f storeFile
	if err := json.Unmarshal(data, &f); err != nil {
		logf("state %s: %v", s.path, err)
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.bus, s.next, s.quiet = f.Bus, f.Next, f.Quiet
	seen := make(map[uint32]bool)
	keep := func(n *Notice) bool {
		if n == nil || n.ID == 0 || seen[n.ID] {
			return false
		}
		seen[n.ID] = true
		s.next = max(s.next, n.ID)
		if n.Icon != "" {
			if _, err := os.Stat(n.Icon); err != nil {
				n.Icon = ""
			}
		}
		return true
	}
	for _, n := range f.Open {
		if keep(n) {
			s.open = append(s.open, n)
			s.loaded = append(s.loaded, n.ID)
		}
	}
	for _, n := range f.History {
		if keep(n) {
			s.history = append(s.history, n)
		}
	}
}

// Bind starts signal delivery for the session bus with id bus; signals queued since load go out first.
//
// Notices loaded from another bus have senders that no longer exist, so they close unsignalled.
func (s *Store) Bind(bus string) <-chan struct{} {
	s.mu.Lock()
	if s.bus != "" && s.bus != bus {
		for _, id := range s.loaded {
			if n := s.findLocked(id); n != nil {
				s.closeLocked(n, Undefined, false)
			}
		}
		s.queue = nil
	}
	s.bus = bus
	s.loaded = nil
	s.resumeLocked()
	s.mu.Unlock()
	s.poke()
	s.commit()
	return s.wake
}

// Unbind stops signal delivery; queued and later signals are dropped.
func (s *Store) Unbind() {
	s.mu.Lock()
	s.mute, s.queue = true, nil
	s.mu.Unlock()
}

// Arm starts the toast timers, from saved deadlines and any set since load; until then deadlines only record.
func (s *Store) Arm() {
	s.mu.Lock()
	s.armed = true
	for _, n := range s.open {
		if !n.Until.IsZero() {
			s.armLocked(n)
		}
	}
	s.mu.Unlock()
}

// Halt stops every toast timer before a final save, so a restart rearms them from the saved deadlines.
func (s *Store) Halt() {
	s.mu.Lock()
	s.armed = false
	for id := range s.timers {
		s.stopLocked(id)
	}
	s.mu.Unlock()
}

func (s *Store) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Replied releases the signals held for id once its Notify reply, now leaving godbus, has had replyGrace to reach the socket.
func (s *Store) Replied(id uint32) {
	time.AfterFunc(replyGrace, func() {
		s.mu.Lock()
		delete(s.pending, id)
		queued := len(s.queue) > 0
		s.mu.Unlock()
		if queued {
			s.poke()
		}
	})
}

// drain takes the queued signals whose IDs have been replied to, keeping the rest in order.
func (s *Store) drain() []signal {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out, held []signal
	now := time.Now()
	for _, sig := range s.queue {
		since, ok := s.pending[sig.id]
		switch {
		case !ok:
			out = append(out, sig)
		case now.Sub(since) >= pendingLimit:
			delete(s.pending, sig.id)
			out = append(out, sig)
		default:
			held = append(held, sig)
		}
	}
	s.queue = held
	if len(held) > 0 && s.retry == nil {
		s.retry = time.AfterFunc(pendingLimit, func() {
			s.mu.Lock()
			s.retry = nil
			s.mu.Unlock()
			s.poke()
		})
	}
	return out
}

// Notify stores a client notice, replacing replaces only when it is the same sender's open notice.
//
// A replacement with unchanged content keeps its toast and reports not fresh, so it plays no sound.
func (s *Store) Notify(n *Notice, replaces uint32) (uint32, bool) {
	s.mu.Lock()
	id, fresh := s.insertLocked(n, true, func(o *Notice) bool {
		return replaces != 0 && o.ID == replaces && o.Sender == n.Sender
	})
	for pid, since := range s.pending {
		if time.Since(since) >= pendingLimit {
			delete(s.pending, pid)
		}
	}
	s.pending[id] = time.Now()
	s.mu.Unlock()
	if fresh {
		s.commit()
	}
	return id, fresh
}

// Post stores a hyprd notice, replacing the open notice with the same Key; a repost always toasts again.
//
// Pane notices stamped at or before that pane's last viewed ack are dropped.
func (s *Store) Post(n *Notice, birth uint64) (uint32, bool) {
	s.mu.Lock()
	if r := n.Route; r != nil && r.Kind == RoutePane && birth != 0 && birth <= s.acks[pane{r.PID, r.Window}] {
		s.mu.Unlock()
		return 0, false
	}
	id, fresh := s.insertLocked(n, false, func(o *Notice) bool { return n.Key != "" && o.Key == n.Key })
	s.mu.Unlock()
	if fresh {
		s.commit()
	}
	return id, fresh
}

func (s *Store) insertLocked(n *Notice, dedupe bool, replaces func(*Notice) bool) (uint32, bool) {
	if r := n.Route; r != nil && r.Kind == RouteApp && strings.EqualFold(r.Class, s.active) {
		n.Transient = true
	}
	if i := slices.IndexFunc(s.open, replaces); i >= 0 {
		old := s.open[i]
		if dedupe && old.sameContent(n) {
			return old.ID, false
		}
		n.ID = old.ID
		s.stopLocked(old.ID)
		s.open = slices.Delete(s.open, i, i+1)
	} else {
		n.ID = s.nextIDLocked()
	}
	if n.Tag != "" {
		for _, o := range slices.Clone(s.open) {
			if o.Tag == n.Tag && strings.EqualFold(o.App, n.App) {
				s.closeLocked(o, Expired, true)
			}
		}
	}
	n.Time = time.Now()
	s.open = append(s.open, n)
	s.toastLocked(n, s.pausedLocked())
	if len(s.open) > openCap {
		s.closeLocked(s.open[0], Undefined, false)
	}
	return n.ID, true
}

// Reserve returns a fresh ID for a notice that is never stored, saving it so a restart never reuses it.
func (s *Store) Reserve() uint32 {
	s.mu.Lock()
	id := s.nextIDLocked()
	s.mu.Unlock()
	s.save()
	return id
}

func (s *Store) nextIDLocked() uint32 {
	s.next++
	if s.next == 0 {
		s.next = 1
	}
	return s.next
}

// toastLocked starts n's toast, or holds it when paused; transient notices expire either way.
func (s *Store) toastLocked(n *Notice, paused bool) {
	s.stopLocked(n.ID)
	n.Until = time.Time{}
	n.Stage = Showing
	if paused {
		n.Stage = Held
	}
	if n.Hold > 0 && (n.Stage == Showing || n.Transient) {
		n.Until = time.Now().Add(n.Hold)
		s.armLocked(n)
	}
}

func (s *Store) armLocked(n *Notice) {
	s.stopLocked(n.ID)
	if !s.armed {
		return
	}
	id, until := n.ID, n.Until
	s.timers[id] = time.AfterFunc(time.Until(until), func() { s.expire(id, until) })
}

func (s *Store) restLocked(n *Notice) {
	s.stopLocked(n.ID)
	n.Stage, n.Until = Resting, time.Time{}
}

func (s *Store) stopLocked(id uint32) {
	if t, ok := s.timers[id]; ok {
		t.Stop()
		delete(s.timers, id)
	}
}

func (s *Store) expire(id uint32, until time.Time) {
	s.mu.Lock()
	n := s.findLocked(id)
	if n == nil || !n.Until.Equal(until) {
		s.mu.Unlock()
		return
	}
	delete(s.timers, id)
	n.Until = time.Time{}
	if n.Transient {
		s.closeLocked(n, Expired, false)
	} else if n.Stage == Showing {
		n.Stage = Resting
	}
	s.mu.Unlock()
	s.commit()
}

func (s *Store) findLocked(id uint32) *Notice {
	if i := slices.IndexFunc(s.open, func(n *Notice) bool { return n.ID == id }); i >= 0 {
		return s.open[i]
	}
	return nil
}

// closeLocked moves n to history unless it is transient or superseded, and signals its sender.
//
// History keeps the route and class for replay; client actions die with the ID.
func (s *Store) closeLocked(n *Notice, reason Reason, superseded bool) {
	s.open = slices.DeleteFunc(s.open, func(o *Notice) bool { return o == n })
	s.stopLocked(n.ID)
	s.signalLocked(n, "NotificationClosed", n.ID, uint32(reason))
	if n.Transient || superseded {
		return
	}
	n.Reason, n.Stage, n.Until = reason, Resting, time.Time{}
	n.Actions = nil
	s.history = append(s.history, n)
	if over := len(s.history) - historyCap; over > 0 {
		s.history = slices.Delete(s.history, 0, over)
	}
}

func (s *Store) signalLocked(n *Notice, member string, args ...any) {
	if n.Sender == "" || s.mute {
		return
	}
	s.queue = append(s.queue, signal{id: n.ID, dest: n.Sender, member: member, args: args})
	s.poke()
}

func (s *Store) pausedLocked() bool {
	return s.quiet || s.gates.Share() || s.gates.Lock()
}

// currentLocked returns the notice the pill is toasting, nil while paused.
func (s *Store) currentLocked() *Notice {
	if s.pausedLocked() {
		return nil
	}
	for _, n := range slices.Backward(s.open) {
		if n.Stage == Showing {
			return n
		}
	}
	return nil
}

// Close closes an open notice, reporting whether it was open.
func (s *Store) Close(id uint32, reason Reason) bool {
	s.mu.Lock()
	n := s.findLocked(id)
	if n != nil {
		s.closeLocked(n, reason, false)
	}
	s.mu.Unlock()
	if n != nil {
		s.commit()
	}
	return n != nil
}

// Invoke fires an open notice's default action and closes it unless resident, returning its pre-close copy.
func (s *Store) Invoke(id uint32) (Notice, bool) {
	s.mu.Lock()
	n := s.findLocked(id)
	var out Notice
	if n != nil {
		out = s.invokeLocked(n)
	}
	s.mu.Unlock()
	if n != nil {
		s.commit()
	}
	return out, n != nil
}

func (s *Store) invokeLocked(n *Notice) Notice {
	out := *n
	if a, ok := n.Default(); ok {
		s.signalLocked(n, "ActionInvoked", n.ID, a.Key)
	}
	if n.Resident {
		s.restLocked(n)
	} else {
		s.closeLocked(n, Dismissed, false)
	}
	return out
}

// Replay returns a copy of a replayable closed notice; history and the open count stay as they are.
func (s *Store) Replay(id uint32) (Notice, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := slices.IndexFunc(s.history, func(n *Notice) bool { return n.ID == id })
	if i < 0 || !s.history[i].Replayable() {
		return Notice{}, false
	}
	return *s.history[i], true
}

// Activate invokes the actionable toast when the toast is visible, else the newest open pane notice.
func (s *Store) Activate(visible bool) (Notice, bool) {
	s.mu.Lock()
	var n *Notice
	if visible {
		n = s.currentLocked()
	}
	if n == nil || !n.Actionable() {
		n = nil
		for _, o := range slices.Backward(s.open) {
			if o.Route != nil && o.Route.Kind == RoutePane {
				n = o
				break
			}
		}
	}
	var out Notice
	if n != nil {
		out = s.invokeLocked(n)
	}
	s.mu.Unlock()
	if n != nil {
		s.commit()
	}
	return out, n != nil
}

// Dismiss closes the toast, or only collapses it when pinned.
func (s *Store) Dismiss() bool {
	s.mu.Lock()
	n := s.currentLocked()
	switch {
	case n == nil:
	case n.Pinned():
		s.restLocked(n)
	default:
		s.closeLocked(n, Dismissed, false)
	}
	s.mu.Unlock()
	if n != nil {
		s.commit()
	}
	return n != nil
}

// Clear closes every open notice as dismissed, pinned ones included, reporting whether any were open.
func (s *Store) Clear() bool {
	s.mu.Lock()
	cleared := len(s.open) > 0
	for _, n := range slices.Clone(s.open) {
		s.closeLocked(n, Dismissed, false)
	}
	s.mu.Unlock()
	if cleared {
		s.commit()
	}
	return cleared
}

// Focus records the focused window class and closes the notices that route to it.
func (s *Store) Focus(class string) {
	s.mu.Lock()
	s.active = class
	closed := s.closeMatchingLocked(func(r *Route) bool {
		return r.Kind == RouteApp && class != "" && strings.EqualFold(r.Class, class)
	})
	s.mu.Unlock()
	if closed {
		s.commit()
	}
}

// Stamp orders a pane notice against later viewed acks for the same pane.
func (s *Store) Stamp() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	return s.seq
}

// Ack closes a pane's notices and drops any of its notices stamped before now.
func (s *Store) Ack(pid, window int) {
	s.mu.Lock()
	s.seq++
	s.acks[pane{pid, window}] = s.seq
	closed := s.closeMatchingLocked(func(r *Route) bool {
		return r.Kind == RoutePane && r.PID == pid && r.Window == window
	})
	s.mu.Unlock()
	if closed {
		s.commit()
	}
}

func (s *Store) closeMatchingLocked(match func(*Route) bool) bool {
	closed := false
	for _, n := range slices.Clone(s.open) {
		if n.Route != nil && match(n.Route) {
			s.closeLocked(n, Dismissed, false)
			closed = true
		}
	}
	return closed
}

// SetQuiet applies update to quiet atomically and returns the result; quiet pauses toasts and sounds by hand.
func (s *Store) SetQuiet(update func(on bool) bool) bool {
	s.mu.Lock()
	on := update(s.quiet)
	changed := s.quiet != on
	s.quiet = on
	s.resumeLocked()
	s.mu.Unlock()
	if changed {
		s.commit()
	}
	return on
}

// Quiet reports whether quiet is on.
func (s *Store) Quiet() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.quiet
}

// Sync rereads the pause gates after share or lock changes them.
func (s *Store) Sync() {
	s.mu.Lock()
	s.resumeLocked()
	s.mu.Unlock()
	s.commit()
}

// resumeLocked toasts the newest held notice once unpaused; the count shows the rest.
func (s *Store) resumeLocked() {
	if s.pausedLocked() {
		return
	}
	newest := true
	for _, n := range slices.Backward(s.open) {
		switch {
		case n.Stage != Held:
		case newest:
			s.toastLocked(n, false)
			newest = false
		default:
			n.Stage = Resting
		}
	}
}

// Snapshot copies the store for rendering.
func (s *Store) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := Snapshot{Quiet: s.quiet, Paused: s.pausedLocked()}
	for _, n := range slices.Backward(s.open) {
		snap.Open = append(snap.Open, *n)
	}
	for _, n := range slices.Backward(s.history) {
		snap.History = append(snap.History, *n)
	}
	if n := s.currentLocked(); n != nil {
		snap.Toast = n.ID
	}
	return snap
}

func (s *Store) commit() {
	s.save()
	if s.changed != nil {
		s.changed()
	}
}

// save writes the newest snapshot by temp-and-rename; a slower writer never overwrites a newer one.
func (s *Store) save() {
	s.mu.Lock()
	s.ver++
	ver := s.ver
	data, err := json.Marshal(storeFile{Bus: s.bus, Next: s.next, Quiet: s.quiet, Open: s.open, History: s.history})
	s.mu.Unlock()
	if err != nil {
		logf("state: %v", err)
		return
	}

	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	if ver < s.saved {
		return
	}
	if err := writeFile(s.path, data); err != nil {
		logf("state: %v", err)
		return
	}
	s.saved = ver
}

func writeFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	_, err = tmp.Write(data)
	err = errors.Join(err, tmp.Close())
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
	}
	return err
}
