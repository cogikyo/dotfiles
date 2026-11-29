package notify

import (
	"fmt"
	"sync/atomic"

	"github.com/godbus/dbus/v5"
	"github.com/godbus/dbus/v5/introspect"
)

const (
	busName  = "org.freedesktop.Notifications"
	busPath  = dbus.ObjectPath("/org/freedesktop/Notifications")
	busIface = "org.freedesktop.Notifications"
)

// capabilities omits body-markup, so senders send plain text.
var capabilities = []string{
	"body", "actions", "persistence", "icon-static",
	"x-dunst-stack-tag", "x-canonical-private-synchronous",
}

// Bus is hyprd's session bus connection serving org.freedesktop.Notifications.
type Bus struct {
	conn  *dbus.Conn
	owned atomic.Bool
	done  chan struct{}
}

func startBus(n *Notifier) (*Bus, error) {
	conn, err := dbus.ConnectSessionBus(dbus.WithOutgoingInterceptor(func(msg *dbus.Message) {
		if msg.Type != dbus.TypeMethodReply || len(msg.Body) != 1 {
			return
		}
		if id, ok := msg.Body[0].(uint32); ok {
			n.store.Replied(id)
		}
	}))
	if err != nil {
		return nil, fmt.Errorf("session bus: %w", err)
	}
	var id string
	if err := conn.BusObject().Call("org.freedesktop.DBus.GetId", 0).Store(&id); err != nil {
		conn.Close()
		return nil, fmt.Errorf("bus id: %w", err)
	}
	b := &Bus{conn: conn, done: make(chan struct{})}
	wake := n.store.Bind(id)

	srv := server{n}
	node := &introspect.Node{Name: string(busPath), Interfaces: []introspect.Interface{
		introspect.IntrospectData,
		{
			Name:    busIface,
			Methods: introspect.Methods(srv),
			Signals: []introspect.Signal{
				{Name: "NotificationClosed", Args: []introspect.Arg{{Name: "id", Type: "u"}, {Name: "reason", Type: "u"}}},
				{Name: "ActionInvoked", Args: []introspect.Arg{{Name: "id", Type: "u"}, {Name: "action_key", Type: "s"}}},
			},
		},
	}}
	if err := conn.Export(srv, busPath, busIface); err != nil {
		conn.Close()
		return nil, err
	}
	if err := conn.Export(introspect.NewIntrospectable(node), busPath, "org.freedesktop.DBus.Introspectable"); err != nil {
		conn.Close()
		return nil, err
	}

	signals := make(chan *dbus.Signal, 16)
	conn.Signal(signals)
	go b.watch(signals)

	reply, err := conn.RequestName(busName, 0)
	if err != nil {
		b.close()
		return nil, fmt.Errorf("request %s: %w", busName, err)
	}
	go b.emit(n.store, wake)
	if reply == dbus.RequestNameReplyPrimaryOwner || reply == dbus.RequestNameReplyAlreadyOwner {
		b.owned.Store(true)
	} else {
		logf("queued for %s behind its current owner", busName)
	}
	return b, nil
}

// watch tracks name ownership; the bus sends NameAcquired and NameLost to this connection unasked.
func (b *Bus) watch(signals <-chan *dbus.Signal) {
	for sig := range signals {
		if len(sig.Body) == 0 || sig.Body[0] != busName {
			continue
		}
		switch sig.Name {
		case "org.freedesktop.DBus.NameAcquired":
			b.owned.Store(true)
			logf("acquired %s", busName)
		case "org.freedesktop.DBus.NameLost":
			b.owned.Store(false)
			logf("lost %s", busName)
		}
	}
}

// emit sends queued signals in store order, each unicast to the notice's sender.
func (b *Bus) emit(s *Store, wake <-chan struct{}) {
	for {
		select {
		case <-b.done:
			return
		case <-wake:
		}
		for _, sig := range s.drain() {
			msg := &dbus.Message{
				Type: dbus.TypeSignal,
				Headers: map[dbus.HeaderField]dbus.Variant{
					dbus.FieldPath:        dbus.MakeVariant(busPath),
					dbus.FieldInterface:   dbus.MakeVariant(busIface),
					dbus.FieldMember:      dbus.MakeVariant(sig.member),
					dbus.FieldDestination: dbus.MakeVariant(sig.dest),
					dbus.FieldSignature:   dbus.MakeVariant(dbus.SignatureOf(sig.args...)),
				},
				Body: sig.args,
			}
			b.conn.Send(msg, nil)
		}
	}
}

func (b *Bus) close() {
	close(b.done)
	b.conn.Close()
}

// server holds the exported org.freedesktop.Notifications methods; calls arrive on their own goroutines.
type server struct{ n *Notifier }

func (s server) GetCapabilities() ([]string, *dbus.Error) { return capabilities, nil }

func (s server) GetServerInformation() (string, string, string, string, *dbus.Error) {
	return "hyprd", "dotfiles", "1", "1.2", nil
}

func (s server) Notify(sender dbus.Sender, app string, replaces uint32, icon, summary, body string,
	actions []string, hints map[string]dbus.Variant, timeout int32,
) (uint32, *dbus.Error) {
	return s.n.receive(string(sender), app, replaces, icon, summary, body, actions, hints, timeout), nil
}

func (s server) CloseNotification(id uint32) *dbus.Error {
	s.n.store.Close(id, Recalled)
	return nil
}
