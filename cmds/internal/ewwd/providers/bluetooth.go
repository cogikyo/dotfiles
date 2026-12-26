package providers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	bluezService          = "org.bluez"
	bluezDeviceInterface  = "org.bluez.Device1"
	bluezBatteryInterface = "org.bluez.Battery1"
	bluezTransport        = "org.bluez.MediaTransport1"
	bluezOperationTimeout = 12 * time.Second
	bluezScanRetry        = 5 * time.Second
	noiseOperationTimeout = 4 * time.Second
	a2dpGrace             = 30 * time.Second
	a2dpHeals             = 2
	idleDisconnect        = 10 * time.Minute
)

var a2dpUUIDs = []string{
	"0000110a-0000-1000-8000-00805f9b34fb",
	"0000110b-0000-1000-8000-00805f9b34fb",
}

type BluetoothState struct {
	Status                string `json:"status"`
	Name                  string `json:"name"`
	BatteryPresent        bool   `json:"battery_present"`
	BatteryPercent        int    `json:"battery_percent"`
	BatteryCharging       *bool  `json:"battery_charging,omitempty"`
	NoiseControlPresent   bool   `json:"noise_control_present"`
	NoiseControl          string `json:"noise_control,omitempty"`
	NoisePending          bool   `json:"noise_pending"`
	NoiseDesired          string `json:"noise_desired,omitempty"`
	WearState             string `json:"wear_state,omitempty"`
	ConversationAwareness *bool  `json:"conversation_awareness,omitempty"`
	PersonalizedVolume    *bool  `json:"personalized_volume,omitempty"`
	HiResMic              *bool  `json:"hires_mic,omitempty"`
	MetadataDiagnostics   string `json:"metadata_diagnostics"`
}

type bluetoothRequest struct {
	args  []string
	reply chan error
}

type bluetoothScan struct {
	generation uint64
	revision   uint64
	path       dbus.ObjectPath
	state      BluetoothState
	a2dp       bool
	err        error
}

type bluetoothResult struct {
	generation uint64
	token      uint64
	err        error
}

type bluetoothOperation struct {
	token     uint64
	connect   bool
	reconnect bool
}

type noiseOperation struct {
	owner        string
	generation   string
	desired      string
	target       string
	token        uint64
	sentRevision uint64
	confirmed    bool
	inFlight     bool
}

type a2dpWatch struct {
	timer     *time.Timer
	C         <-chan time.Time
	connected bool
	seen      bool
	healing   bool
	heals     int
}

type idleWatch struct {
	timer   *time.Timer
	C       <-chan time.Time
	session string
}

type Bluetooth struct {
	state    StateSetter
	address  string
	requests chan bluetoothRequest
	stop     chan struct{}
	stopped  chan struct{}
	stopOnce sync.Once
	notify   func(data any)
	wear     func(address, state string)
	last     BluetoothState
	hasLast  bool
}

func NewBluetooth(state StateSetter, address string, wear func(address, state string)) Provider {
	return &Bluetooth{
		state:    state,
		address:  address,
		wear:     wear,
		requests: make(chan bluetoothRequest),
		stop:     make(chan struct{}),
		stopped:  make(chan struct{}),
	}
}

func (b *Bluetooth) Name() string { return "bluetooth" }

func (b *Bluetooth) Start(ctx context.Context, notify func(data any)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer close(b.stopped)
	b.notify = notify
	bluez := BluetoothState{Status: "unknown"}
	var metadata *librePodsState
	var noise *noiseOperation
	b.publish(mergeBluetoothState(bluez, b.address, metadata, noise))

	conn, err := dbus.ConnectSystemBus()
	if err != nil {
		return fmt.Errorf("connect system bus: %w", err)
	}
	defer conn.Close()

	ownerMatch := []dbus.MatchOption{
		dbus.WithMatchSender("org.freedesktop.DBus"),
		dbus.WithMatchInterface("org.freedesktop.DBus"),
		dbus.WithMatchMember("NameOwnerChanged"),
		dbus.WithMatchArg(0, bluezService),
	}
	if err := conn.AddMatchSignal(ownerMatch...); err != nil {
		return fmt.Errorf("watch BlueZ owner: %w", err)
	}
	defer conn.RemoveMatchSignal(ownerMatch...)

	signals := make(chan *dbus.Signal, 64)
	conn.Signal(signals)
	defer conn.RemoveSignal(signals)

	owner := bluezOwner(ctx, conn)
	var generation uint64
	var bluezRevision uint64
	var path dbus.ObjectPath
	var signalOwner string
	var scanPending bool
	var scanWanted bool
	var retryC <-chan time.Time
	var pending *bluetoothOperation
	var token uint64
	var deadline *time.Timer
	var deadlineC <-chan time.Time
	scans := make(chan bluetoothScan, 4)
	results := make(chan bluetoothResult, 4)
	librePodsUpdates := make(chan librePodsUpdate, 8)
	librePodsCommands := make(chan librePodsCommand, 4)
	librePodsResults := make(chan librePodsResult, 4)
	go watchLibrePods(ctx, librePodsUpdates, librePodsCommands, librePodsResults)
	var noiseToken uint64
	var metadataRevision uint64
	var noiseDeadline *time.Timer
	var noiseDeadlineC <-chan time.Time
	var audio a2dpWatch
	var idle idleWatch
	var wear string

	clearNoise := func() {
		noise = nil
		if noiseDeadline != nil {
			noiseDeadline.Stop()
		}
		noiseDeadlineC = nil
	}
	resetNoiseDeadline := func() {
		if noiseDeadline == nil {
			noiseDeadline = time.NewTimer(noiseOperationTimeout)
		} else {
			if !noiseDeadline.Stop() {
				select {
				case <-noiseDeadline.C:
				default:
				}
			}
			noiseDeadline.Reset(noiseOperationTimeout)
		}
		noiseDeadlineC = noiseDeadline.C
	}
	launchNoise := func() {
		if noise == nil || noise.inFlight {
			return
		}
		noiseToken++
		librePodsCommands <- noise.launch(noiseToken, metadataRevision)
	}
	publish := func() {
		snapshot := mergeBluetoothState(bluez, b.address, metadata, noise)
		b.publish(snapshot)
		idle.track(idleSession(snapshot, metadata))
		if !audio.connected {
			if wear != "" {
				wear = ""
				b.wear(b.address, "")
			}
			return
		}
		if snapshot.WearState != "" && snapshot.WearState != wear {
			wear = snapshot.WearState
			b.wear(b.address, wear)
		}
	}
	operate := func(action string) {
		connect := bluez.Status != "connected" || action == "reconnect"
		token++
		pending = &bluetoothOperation{
			token:     token,
			connect:   connect,
			reconnect: action == "reconnect" && bluez.Status == "connected",
		}
		if connect {
			snapshot := bluez
			snapshot.Status = "connecting"
			snapshot.BatteryPresent = false
			snapshot.BatteryPercent = 0
			bluez = snapshot
			clearNoise()
			publish()
		}
		if deadline == nil {
			deadline = time.NewTimer(bluezOperationTimeout)
		} else {
			deadline.Reset(bluezOperationTimeout)
		}
		deadlineC = deadline.C
		go runBluetoothOperation(ctx, conn, owner, path, generation, *pending, results)
	}

	removeOwnerMatches := func() {
		if signalOwner == "" {
			return
		}
		for _, match := range bluezSignalMatches(signalOwner) {
			_ = conn.RemoveMatchSignal(match...)
		}
		signalOwner = ""
	}
	defer removeOwnerMatches()

	startScan := func() {
		if owner == "" || scanPending {
			scanWanted = scanPending
			return
		}
		scanPending = true
		scanWanted = false
		go scanBluetooth(ctx, conn, owner, b.address, generation, bluezRevision, scans)
	}

	activateOwner := func(next string) {
		removeOwnerMatches()
		generation++
		owner = next
		path = ""
		pending = nil
		bluez = BluetoothState{Status: "unknown"}
		audio.track(false)
		clearNoise()
		if deadline != nil {
			deadline.Stop()
		}
		deadlineC = nil
		publish()
		if owner == "" {
			return
		}
		signalOwner = owner
		for _, match := range bluezSignalMatches(owner) {
			if err := conn.AddMatchSignal(match...); err != nil {
				fmt.Fprintf(os.Stderr, "ewwd: BlueZ signal match: %v\n", err)
				removeOwnerMatches()
				return
			}
		}
		startScan()
	}

	activateOwner(owner)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-b.stop:
			return nil
		case signal, ok := <-signals:
			if !ok {
				bluez = BluetoothState{Status: "unknown"}
				clearNoise()
				publish()
				return errors.New("system bus signal stream closed")
			}
			if signal.Name == "org.freedesktop.DBus.NameOwnerChanged" {
				if next, ok := changedBluezOwner(signal); ok {
					activateOwner(next)
				}
				continue
			}
			if signal.Sender == owner && a2dpTransportAdded(signal, path) {
				audio.saw()
			}
			filterPath := path
			if scanPending {
				filterPath = ""
			}
			if signal.Sender == owner && relevantBluezSignal(signal, filterPath) {
				bluezRevision++
				if trackedBluezDisconnected(signal, path) {
					audio.track(false)
					snapshot := disconnectedBluetoothState(bluez)
					if pending != nil && resolvedBluetoothOperation(*pending, snapshot) {
						pending = nil
						if deadline != nil {
							deadline.Stop()
						}
						deadlineC = nil
					}
					bluez = snapshot
					clearNoise()
					publish()
				}
				startScan()
			}
		case scan := <-scans:
			scanPending = false
			if currentBluetoothScan(scan, generation, bluezRevision) && scan.err == nil {
				path = scan.path
				audio.track(scan.state.Status == "connected")
				if scan.a2dp {
					audio.saw()
				}
				snapshot := scan.state
				if pending != nil {
					if pending.reconnect && snapshot.Status == "disconnected" {
						token++
						pending.token = token
						pending.reconnect = false
						go runBluetoothOperation(ctx, conn, owner, path, generation, *pending, results)
						snapshot.Status = "connecting"
						snapshot.BatteryPresent = false
						snapshot.BatteryPercent = 0
					} else if resolvedBluetoothOperation(*pending, snapshot) {
						pending = nil
						if deadline != nil {
							deadline.Stop()
						}
						deadlineC = nil
					} else if pending.connect {
						snapshot.Status = "connecting"
						snapshot.BatteryPresent = false
						snapshot.BatteryPercent = 0
					}
				}
				bluez = snapshot
				if bluez.Status != "connected" {
					clearNoise()
				}
				publish()
			} else if currentBluetoothScan(scan, generation, bluezRevision) {
				bluez = BluetoothState{Status: "unknown"}
				clearNoise()
				publish()
				retryC = time.After(bluezScanRetry)
			}
			if scanWanted {
				startScan()
			}
		case <-retryC:
			retryC = nil
			startScan()
		case result := <-results:
			if pending == nil || result.generation != generation || result.token != pending.token {
				continue
			}
			if result.err != nil {
				pending = nil
				if deadline != nil {
					deadline.Stop()
				}
				deadlineC = nil
				fmt.Fprintf(os.Stderr, "ewwd: Bluetooth operation: %v\n", result.err)
				startScan()
			}
		case <-deadlineC:
			pending = nil
			deadlineC = nil
			startScan()
		case <-audio.C:
			audio.C = nil
			if pending != nil || bluez.Status != "connected" {
				audio.arm()
				continue
			}
			if audio.heals >= a2dpHeals {
				fmt.Fprintf(os.Stderr, "ewwd: bluetooth: connected without A2DP after %d reconnects; giving up until the link drops\n", a2dpHeals)
				continue
			}
			audio.heals++
			audio.healing = true
			fmt.Fprintf(os.Stderr, "ewwd: bluetooth: connected without A2DP for %v; reconnecting (%d/%d)\n", a2dpGrace, audio.heals, a2dpHeals)
			operate("reconnect")
			audio.arm()
		case <-idle.C:
			if pending != nil {
				idle.arm()
				continue
			}
			fmt.Fprintf(os.Stderr, "ewwd: bluetooth: not worn for %v; disconnecting\n", idleDisconnect)
			// publish disarms idle unless connected, so toggle only disconnects here.
			operate("toggle")
			idle.arm()
		case update := <-librePodsUpdates:
			metadata = update.state
			metadataRevision++
			if noise != nil && noise.observe(bluez, b.address, metadata, metadataRevision) {
				clearNoise()
			}
			publish()
		case result := <-librePodsResults:
			if noise == nil || result.command.owner != noise.owner || result.command.generation != noise.generation || result.command.token != noise.token || result.command.target != noise.target {
				continue
			}
			clear, relaunch := noise.completed(result.err)
			if result.err != nil {
				fmt.Fprintf(os.Stderr, "ewwd: LibrePods noise control: %v\n", result.err)
			}
			if clear {
				clearNoise()
				publish()
				continue
			}
			if relaunch {
				launchNoise()
			}
		case <-noiseDeadlineC:
			clearNoise()
			publish()
		case req := <-b.requests:
			if len(req.args) > 0 && req.args[0] == "noise_cycle" {
				if len(req.args) != 2 || (req.args[1] != "up" && req.args[1] != "down") {
					req.reply <- errors.New("noise_cycle requires: up or down")
					continue
				}
				if !librePodsMatches(bluez, b.address, metadata) || !metadata.NoiseControlModesKnown || len(metadata.NoiseControlModes) == 0 {
					req.reply <- errors.New("LibrePods noise control is unavailable")
					continue
				}
				current := ""
				if metadata.NoiseControlKnown {
					current = metadata.NoiseControl
				}
				if noise != nil {
					current = noise.desired
				}
				desired := nextNoiseMode(metadata.NoiseControlModes, current, req.args[1])
				if desired == "" {
					req.reply <- errors.New("LibrePods noise-control modes are invalid")
					continue
				}
				if noise == nil {
					noise = &noiseOperation{owner: metadata.Owner, generation: metadata.Generation}
				}
				noise.desired = desired
				resetNoiseDeadline()
				publish()
				launchNoise()
				req.reply <- nil
				continue
			}
			if pending != nil {
				req.reply <- errors.New("Bluetooth connection operation already active")
				continue
			}
			if owner == "" || path == "" || bluez.Status == "unknown" {
				req.reply <- errors.New("tracked Bluetooth device is unavailable")
				continue
			}
			if len(req.args) != 1 || (req.args[0] != "toggle" && req.args[0] != "reconnect") {
				req.reply <- fmt.Errorf("unknown Bluetooth action: %s", strings.Join(req.args, " "))
				continue
			}

			operate(req.args[0])
			req.reply <- nil
		}
	}
}

func (b *Bluetooth) Stop() error {
	b.stopOnce.Do(func() { close(b.stop) })
	return nil
}

func (b *Bluetooth) publish(snapshot BluetoothState) {
	if b.hasLast && reflect.DeepEqual(snapshot, b.last) {
		return
	}
	b.last = snapshot
	b.hasLast = true
	b.state.Set("bluetooth", &snapshot)
	if b.notify != nil {
		b.notify(&snapshot)
	}
}

func (b *Bluetooth) HandleAction(args []string) (string, error) {
	if len(args) == 0 {
		return "", errors.New("Bluetooth action required: toggle, reconnect, or noise_cycle")
	}
	reply := make(chan error, 1)
	select {
	case b.requests <- bluetoothRequest{args: slices.Clone(args), reply: reply}:
	case <-b.stopped:
		return "", errors.New("Bluetooth provider is stopped")
	}
	select {
	case err := <-reply:
		if err != nil {
			return "", err
		}
		return "ok", nil
	case <-b.stopped:
		return "", errors.New("Bluetooth provider is stopped")
	}
}

func mergeBluetoothState(bluez BluetoothState, address string, metadata *librePodsState, pending *noiseOperation) BluetoothState {
	state := bluez
	if state.Status != "connected" {
		state.BatteryPresent = false
		state.BatteryPercent = 0
	}
	state.BatteryCharging = nil
	state.NoiseControlPresent = false
	state.NoiseControl = ""
	state.NoisePending = false
	state.NoiseDesired = ""
	state.WearState = ""
	state.ConversationAwareness = nil
	state.PersonalizedVolume = nil
	state.HiResMic = nil
	state.MetadataDiagnostics = ""
	if !librePodsMatches(bluez, address, metadata) {
		return state
	}

	if metadata.BatteryValid {
		state.BatteryPresent = true
		state.BatteryPercent = metadata.BatteryPercent
		state.BatteryCharging = new(metadata.BatteryCharging)
	}
	if metadata.NoiseControlKnown {
		state.NoiseControl = metadata.NoiseControl
	}
	state.NoiseControlPresent = state.NoiseControl != "" || (metadata.NoiseControlModesKnown && len(metadata.NoiseControlModes) > 0)
	if metadata.WearState != "unknown" {
		state.WearState = metadata.WearState
	}
	if metadata.ConversationAwarenessSupportedKnown && metadata.ConversationAwarenessSupported && metadata.ConversationAwarenessEnabledKnown {
		state.ConversationAwareness = new(metadata.ConversationAwarenessEnabled)
	}
	if metadata.PersonalizedVolumeSupportedKnown && metadata.PersonalizedVolumeSupported && metadata.PersonalizedVolumeEnabledKnown {
		state.PersonalizedVolume = new(metadata.PersonalizedVolumeEnabled)
	}
	if metadata.HiResMicSupportedKnown && metadata.HiResMicSupported && metadata.HiResMicEnabledKnown {
		state.HiResMic = new(metadata.HiResMicEnabled)
	}
	state.MetadataDiagnostics = librePodsDiagnostics(state)
	if pending != nil && pending.owner == metadata.Owner && pending.generation == metadata.Generation && metadata.NoiseControlModesKnown && slices.Contains(metadata.NoiseControlModes, pending.desired) {
		state.NoisePending = true
		state.NoiseDesired = pending.desired
	}
	return state
}

func librePodsMatches(bluez BluetoothState, address string, metadata *librePodsState) bool {
	return bluez.Status == "connected" && metadata != nil && metadata.Readiness == "ready" && strings.EqualFold(metadata.Address, address)
}

func librePodsDiagnostics(state BluetoothState) string {
	var lines []string
	if state.ConversationAwareness != nil {
		lines = append(lines, "Conversation awareness: "+enabledText(*state.ConversationAwareness))
	}
	if state.PersonalizedVolume != nil {
		lines = append(lines, "Personalized volume: "+enabledText(*state.PersonalizedVolume))
	}
	if state.HiResMic != nil {
		lines = append(lines, "High-resolution microphone: "+enabledText(*state.HiResMic))
	}
	return strings.Join(lines, "\n")
}

func enabledText(enabled bool) string {
	if enabled {
		return "enabled"
	}
	return "disabled"
}

func nextNoiseMode(modes []string, current, direction string) string {
	if len(modes) == 0 {
		return ""
	}
	index := slices.Index(modes, current)
	if index < 0 {
		return modes[0]
	}
	if direction == "down" {
		return modes[(index-1+len(modes))%len(modes)]
	}
	return modes[(index+1)%len(modes)]
}

func (n *noiseOperation) launch(token, revision uint64) librePodsCommand {
	n.token = token
	n.target = n.desired
	n.sentRevision = revision
	n.confirmed = false
	n.inFlight = true
	return librePodsCommand{
		owner:      n.owner,
		generation: n.generation,
		target:     n.target,
		token:      n.token,
	}
}

func (n *noiseOperation) observe(bluez BluetoothState, address string, metadata *librePodsState, revision uint64) bool {
	if metadata == nil || metadata.Owner != n.owner || metadata.Generation != n.generation || !librePodsMatches(bluez, address, metadata) || !metadata.NoiseControlKnown || !metadata.NoiseControlModesKnown || !slices.Contains(metadata.NoiseControlModes, n.desired) {
		return true
	}
	if revision > n.sentRevision && metadata.NoiseControl == n.desired {
		n.confirmed = true
	}
	return n.confirmed && !n.inFlight
}

func (n *noiseOperation) completed(err error) (clear, relaunch bool) {
	n.inFlight = false
	if err != nil {
		return true, false
	}
	if n.desired != n.target {
		return false, true
	}
	return n.confirmed, false
}

func (w *a2dpWatch) track(connected bool) {
	if connected == w.connected {
		return
	}
	w.connected = connected
	if connected {
		w.healing = false
		if !w.seen {
			w.arm()
		}
		return
	}
	w.disarm()
	w.seen = false
	if !w.healing {
		w.heals = 0
	}
}

func (w *a2dpWatch) saw() {
	w.seen = true
	w.heals = 0
	w.disarm()
}

func (w *a2dpWatch) arm() {
	if w.timer == nil {
		w.timer = time.NewTimer(a2dpGrace)
	} else {
		w.timer.Reset(a2dpGrace)
	}
	w.C = w.timer.C
}

func (w *a2dpWatch) disarm() {
	if w.timer != nil {
		w.timer.Stop()
	}
	w.C = nil
}

func idleSession(snapshot BluetoothState, metadata *librePodsState) string {
	if snapshot.WearState != "not_worn" {
		return ""
	}
	return metadata.Owner + "/" + metadata.Generation
}

func (w *idleWatch) track(session string) {
	if session == w.session {
		return
	}
	w.session = session
	if session == "" {
		w.disarm()
		return
	}
	w.arm()
}

func (w *idleWatch) arm() {
	if w.timer == nil {
		w.timer = time.NewTimer(idleDisconnect)
	} else {
		w.timer.Reset(idleDisconnect)
	}
	w.C = w.timer.C
}

func (w *idleWatch) disarm() {
	if w.timer != nil {
		w.timer.Stop()
	}
	w.C = nil
}

func bluezOwner(ctx context.Context, conn *dbus.Conn) string {
	callCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var owner string
	if err := conn.BusObject().CallWithContext(callCtx, "org.freedesktop.DBus.GetNameOwner", 0, bluezService).Store(&owner); err != nil {
		return ""
	}
	return owner
}

func bluezSignalMatches(owner string) [][]dbus.MatchOption {
	return [][]dbus.MatchOption{
		{
			dbus.WithMatchSender(owner),
			dbus.WithMatchInterface("org.freedesktop.DBus.Properties"),
			dbus.WithMatchMember("PropertiesChanged"),
		},
		{
			dbus.WithMatchSender(owner),
			dbus.WithMatchInterface("org.freedesktop.DBus.ObjectManager"),
			dbus.WithMatchMember("InterfacesAdded"),
		},
		{
			dbus.WithMatchSender(owner),
			dbus.WithMatchInterface("org.freedesktop.DBus.ObjectManager"),
			dbus.WithMatchMember("InterfacesRemoved"),
		},
	}
}

func changedBluezOwner(signal *dbus.Signal) (string, bool) {
	if len(signal.Body) != 3 {
		return "", false
	}
	name, nameOK := signal.Body[0].(string)
	next, nextOK := signal.Body[2].(string)
	return next, nameOK && nextOK && name == bluezService
}

func relevantBluezSignal(signal *dbus.Signal, trackedPath dbus.ObjectPath) bool {
	if len(signal.Body) < 2 {
		return false
	}
	if signal.Name == "org.freedesktop.DBus.Properties.PropertiesChanged" {
		iface, _ := signal.Body[0].(string)
		return (iface == bluezDeviceInterface || iface == bluezBatteryInterface) &&
			(trackedPath == "" || belongsToDevice(signal.Path, trackedPath))
	}

	path, ok := signal.Body[0].(dbus.ObjectPath)
	if !ok || (trackedPath != "" && !belongsToDevice(path, trackedPath)) {
		return false
	}
	switch signal.Name {
	case "org.freedesktop.DBus.ObjectManager.InterfacesAdded":
		interfaces, ok := signal.Body[1].(map[string]map[string]dbus.Variant)
		return ok && (interfaces[bluezDeviceInterface] != nil || interfaces[bluezBatteryInterface] != nil || interfaces[bluezTransport] != nil)
	case "org.freedesktop.DBus.ObjectManager.InterfacesRemoved":
		interfaces, ok := signal.Body[1].([]string)
		if !ok {
			return false
		}
		for _, iface := range interfaces {
			if iface == bluezDeviceInterface || iface == bluezBatteryInterface || iface == bluezTransport {
				return true
			}
		}
	}
	return false
}

func trackedBluezDisconnected(signal *dbus.Signal, trackedPath dbus.ObjectPath) bool {
	if trackedPath == "" || signal.Name != "org.freedesktop.DBus.Properties.PropertiesChanged" || signal.Path != trackedPath || len(signal.Body) != 3 {
		return false
	}
	iface, ifaceOK := signal.Body[0].(string)
	props, propsOK := signal.Body[1].(map[string]dbus.Variant)
	if !ifaceOK || !propsOK || iface != bluezDeviceInterface {
		return false
	}
	value, present := props["Connected"]
	connected, connectedOK := value.Value().(bool)
	return present && connectedOK && !connected
}

func a2dpTransportAdded(signal *dbus.Signal, devicePath dbus.ObjectPath) bool {
	if signal.Name != "org.freedesktop.DBus.ObjectManager.InterfacesAdded" || len(signal.Body) < 2 {
		return false
	}
	path, pathOK := signal.Body[0].(dbus.ObjectPath)
	interfaces, interfacesOK := signal.Body[1].(map[string]map[string]dbus.Variant)
	return pathOK && interfacesOK && belongsToDevice(path, devicePath) && a2dpTransport(interfaces)
}

func hasA2DPTransport(objects map[dbus.ObjectPath]map[string]map[string]dbus.Variant, devicePath dbus.ObjectPath) bool {
	for path, interfaces := range objects {
		if belongsToDevice(path, devicePath) && a2dpTransport(interfaces) {
			return true
		}
	}
	return false
}

func a2dpTransport(interfaces map[string]map[string]dbus.Variant) bool {
	transport := interfaces[bluezTransport]
	return transport != nil && slices.Contains(a2dpUUIDs, strings.ToLower(variantString(transport["UUID"])))
}

func disconnectedBluetoothState(state BluetoothState) BluetoothState {
	state.Status = "disconnected"
	state.BatteryPresent = false
	state.BatteryPercent = 0
	return state
}

func currentBluetoothScan(scan bluetoothScan, generation, revision uint64) bool {
	return scan.generation == generation && scan.revision == revision
}

func scanBluetooth(ctx context.Context, conn *dbus.Conn, owner, address string, generation, revision uint64, results chan<- bluetoothScan) {
	result := bluetoothScan{generation: generation, revision: revision}
	callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	managed := make(map[dbus.ObjectPath]map[string]map[string]dbus.Variant)
	result.err = conn.Object(owner, dbus.ObjectPath("/")).CallWithContext(callCtx, "org.freedesktop.DBus.ObjectManager.GetManagedObjects", 0).Store(&managed)
	if result.err == nil {
		result.path, result.state = bluetoothSnapshot(managed, address)
		result.a2dp = hasA2DPTransport(managed, result.path)
	}
	select {
	case results <- result:
	case <-ctx.Done():
	}
}

func bluetoothSnapshot(objects map[dbus.ObjectPath]map[string]map[string]dbus.Variant, address string) (dbus.ObjectPath, BluetoothState) {
	state := BluetoothState{Status: "disconnected"}
	var devicePath dbus.ObjectPath
	for path, interfaces := range objects {
		device := interfaces[bluezDeviceInterface]
		if device == nil || !strings.EqualFold(variantString(device["Address"]), address) {
			continue
		}
		devicePath = path
		state.Name = variantString(device["Name"])
		if state.Name == "" {
			state.Name = variantString(device["Alias"])
		}
		if connected, ok := device["Connected"].Value().(bool); ok && connected {
			state.Status = "connected"
		}
		break
	}
	if state.Status != "connected" {
		return devicePath, state
	}
	for path, interfaces := range objects {
		battery := interfaces[bluezBatteryInterface]
		if battery == nil || !belongsToDevice(path, devicePath) {
			continue
		}
		if percent, ok := battery["Percentage"].Value().(byte); ok {
			state.BatteryPresent = true
			state.BatteryPercent = int(percent)
			break
		}
	}
	return devicePath, state
}

func variantString(value dbus.Variant) string {
	text, _ := value.Value().(string)
	return text
}

func belongsToDevice(path, devicePath dbus.ObjectPath) bool {
	if devicePath == "" {
		return false
	}
	return path == devicePath || strings.HasPrefix(string(path), string(devicePath)+"/")
}

func resolvedBluetoothOperation(operation bluetoothOperation, snapshot BluetoothState) bool {
	if operation.reconnect {
		return false
	}
	return (operation.connect && snapshot.Status == "connected") || (!operation.connect && snapshot.Status == "disconnected")
}

func runBluetoothOperation(ctx context.Context, conn *dbus.Conn, owner string, path dbus.ObjectPath, generation uint64, operation bluetoothOperation, results chan<- bluetoothResult) {
	result := bluetoothResult{generation: generation, token: operation.token}
	operationCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	device := conn.Object(owner, path)

	if operation.reconnect {
		result.err = device.CallWithContext(operationCtx, bluezDeviceInterface+".Disconnect", 0).Err
	} else if operation.connect {
		result.err = device.CallWithContext(operationCtx, bluezDeviceInterface+".Connect", 0).Err
	} else {
		result.err = device.CallWithContext(operationCtx, bluezDeviceInterface+".Disconnect", 0).Err
	}

	select {
	case results <- result:
	case <-ctx.Done():
	}
}
