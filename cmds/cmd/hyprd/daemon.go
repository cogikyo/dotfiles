package main

import (
	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/daemon"
	"dotfiles/cmds/internal/gobuild"
	"dotfiles/cmds/internal/hyprd/browser"
	"dotfiles/cmds/internal/hyprd/health"
	"dotfiles/cmds/internal/hyprd/hypr"
	"dotfiles/cmds/internal/hyprd/ime"
	"dotfiles/cmds/internal/hyprd/kitty"
	notifypkg "dotfiles/cmds/internal/hyprd/notify"
	opencodepkg "dotfiles/cmds/internal/hyprd/opencode"
	"dotfiles/cmds/internal/hyprd/session"
	"dotfiles/cmds/internal/hyprd/state"
	"dotfiles/cmds/internal/hyprd/windows"
	"dotfiles/cmds/internal/hyprd/wm"
	"dotfiles/cmds/internal/machine"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/fsnotify/fsnotify"
	"golang.org/x/sys/unix"
)

// SocketPath is the daemon command socket used by the CLI front-end.
const SocketPath = "/tmp/hyprd.sock"

// stateFile is the one-shot handoff used by `hyprd rebuild` before execing the new binary.
const stateFile = "/tmp/hyprd-state.json"

// Daemon owns the Hyprland IPC client, shared state, command server, and hot-reloadable config.
//
// Config is atomic so the watcher can swap it without locking command handlers.
type Daemon struct {
	hypr      *hypr.Client
	state     *state.State
	server    *daemon.Server
	socket    *os.File
	config    atomic.Pointer[config.HyprConfig]
	lockCtl   *session.Lock
	shareCtl  *session.Share
	pickerCtl *session.Picker
	accentCtl *Accent
	opencode  *opencodepkg.Controller
	notices   *notifypkg.Notifier
	views     *kitty.Tracker
	view      *View
	health    *health.Monitor
	grokMu    sync.Mutex
	restartCh chan struct{}
}

// New connects to Hyprland's IPC socket and prepares the daemon.
func New(socket *os.File) (*Daemon, error) {
	cfg := config.LoadHypr()

	hyprClient, err := hypr.NewClient()
	if err != nil {
		return nil, fmt.Errorf("connect to hyprland: %w", err)
	}

	stateStore := state.NewState(&cfg)
	lockCtl := session.NewLock(hyprClient, stateStore)
	d := &Daemon{
		hypr:      hyprClient,
		state:     stateStore,
		socket:    socket,
		lockCtl:   lockCtl,
		pickerCtl: session.NewPicker(hyprClient, stateStore, lockCtl),
		accentCtl: NewAccent(hyprClient, stateStore),
		restartCh: make(chan struct{}, 1),
	}
	d.config.Store(&cfg)
	d.server = daemon.NewServer(SocketPath, d.handleCommand)
	if err := d.server.Bind(socket); err != nil {
		return nil, err
	}
	d.notices = notifypkg.New(hyprClient, stateStore, d.config.Load, lockCtl.Blackout)
	d.notices.OnChange = d.publishNotices
	d.notices.Run = d.runRoute
	d.lockCtl.SetNotices(d.notices)
	if err := d.lockCtl.Adopt(); err != nil {
		return nil, fmt.Errorf("adopt lock: %w", err)
	}
	d.views = kitty.NewTracker(hyprClient)
	d.opencode = opencodepkg.New(d.views, func(title, body string) {
		d.notices.Send("hyprd", "normal", title, body)
	})
	d.shareCtl = session.NewShare(hyprClient, stateStore, lockCtl, d.notices)
	if d.health, err = health.New(d.healthOpened); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd health: %v\n", err)
	}

	d.server.OnSubscribe = d.sendInitialState
	d.view = NewView(d.views, d.server.Subs)

	return d, nil
}

// Run starts the server, event loop, and config watcher, then blocks until SIGINT/SIGTERM.
func (d *Daemon) Run() error {
	clients, err := d.hypr.Clients()
	if err != nil {
		return fmt.Errorf("hyprland query failed: %w", err)
	}
	fmt.Printf("hyprd: connected to hyprland (%d clients)\n", len(clients))

	if err := d.server.Start(); err != nil {
		return err
	}
	fmt.Printf("hyprd: listening on %s\n", SocketPath)
	if err := d.notices.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: notifications: %v\n", err)
	}

	events := NewEventLoop(d.hypr, d.state, d.shareCtl, d.notices, d.server.Subs, d.accentCtl, d.view, d.server.Done())
	go func() {
		if err := events.Run(); err != nil {
			fmt.Fprintf(os.Stderr, "hyprd: event loop error: %v\n", err)
		}
	}()

	go d.watchConfig(d.server.Done())
	go d.view.Run(d.server.Done())
	d.view.Mark()
	go session.WatchPower(d.server.Done(), d.state, d.lockCtl)
	go ime.Run(d.server.Done())
	stopHealth := d.startHealth()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case sig := <-sigCh:
		fmt.Printf("\nhyprd: received %s, shutting down\n", sig)
		stopHealth()
		d.notices.Stop()
		d.server.Shutdown()
		return nil
	case <-d.restartCh:
		fmt.Println("hyprd: restarting...")
		d.server.Drain(2 * time.Second)
		stopHealth()
		d.notices.Stop()
		return d.execSelf()
	}
}

// sendInitialState seeds a new subscriber with current values so eww widgets don't flicker.
func (d *Daemon) sendInitialState(sub *daemon.Subscriber, topics []string) {
	if sub.WantsTopic("workspace") {
		sub.SendEvent("workspace", workspacePayload(d.state, d.notices.Attention()))
	}

	if sub.WantsTopic("notifications") {
		sub.SendEvent("notifications", d.notices.View())
	}

	if sub.WantsTopic("split") {
		sub.SendEvent("split", wm.NewSplit(d.hypr, d.state).Preset())
	}

	if sub.WantsTopic("view") {
		sub.SendEvent("view", d.view.Payload())
	}
}

// handleCommand routes one line from the daemon socket: `<verb> [raw args]`.
func (d *Daemon) handleCommand(command string) string {
	cmd, arg, _ := strings.Cut(command, " ")
	arg = strings.TrimSpace(arg)

	switch cmd {
	case "split", "hide", "float", "swap", "cycle", "ws", "focus", "edit", "three-body", "shadow":
		d.state.LockLayout()
		defer d.state.UnlockLayout()
	}

	switch cmd {
	case "status":
		return "running"
	case "ping":
		return "pong"
	case "state":
		data, err := d.state.JSON()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return string(data)
	case "bg":
		bg := session.NewBG(&d.config.Load().Background)
		result, err := bg.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "split":
		split := wm.NewSplit(d.hypr, d.state)
		result, err := split.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "hide":
		hide := wm.NewHide(d.hypr, d.state)
		result, err := hide.Execute()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "float":
		monoResult, monoErr := wm.NewMonocle(d.hypr, d.state).DeactivateIfActive()
		if monoErr != nil {
			return fmt.Sprintf("error: %v", monoErr)
		}
		if monoResult != "" {
			d.notifyWorkspace()
			return monoResult
		}
		float := wm.NewFloat(d.hypr, d.state)
		result, err := float.Execute()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "swap":
		monoResult, monoErr := wm.NewMonocle(d.hypr, d.state).Swap()
		if monoErr != nil {
			return fmt.Sprintf("error: %v", monoErr)
		}
		if monoResult != "" {
			d.notifyWorkspace()
			return monoResult
		}
		tb := wm.NewThreeBody(d.hypr, d.state)
		tbResult, tbErr := tb.SwapMaster()
		if tbErr != nil {
			return fmt.Sprintf("error: %v", tbErr)
		}
		if tbResult != "" {
			return tbResult
		}
		swap := wm.NewSwap(d.hypr, d.state)
		result, err := swap.Execute()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "cycle":
		step := 0
		switch arg {
		case "left":
			step = -1
		case "right":
			step = 1
		default:
			return "error: cycle direction must be left or right"
		}
		result, err := wm.NewMonocle(d.hypr, d.state).Cycle(step)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		if result != "" {
			d.notifyWorkspace()
			return result
		}
		if err := d.hypr.FocusDirection(arg); err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return "focus " + arg
	case "ws":
		if arg == "" {
			return "error: workspace target required"
		}
		ws := wm.NewWS(d.hypr, d.state, d.notices.Attention())
		result, err := ws.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "focus":
		class, title, _ := strings.Cut(arg, " ")
		title = strings.TrimSpace(title)
		focus := wm.NewFocus(d.hypr, d.state)
		result, err := focus.Execute(class, title)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "edit":
		if strings.TrimSpace(arg) == "" {
			return "error: file path required"
		}
		editor := kitty.NewEditor(d.hypr, d.state)
		result, err := editor.Edit(strings.TrimSpace(arg))
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "tab":
		tab := wm.NewTab(d.hypr)
		result, err := tab.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "tabs":
		tabs := kitty.NewManager(d.hypr, d.state)
		result, err := tabs.Execute(strings.TrimSpace(arg))
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "query":
		topic := arg
		if topic == "" {
			topic = "all"
		}
		result, err := d.query(topic)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "monocle":
		d.state.LockLayout()
		result, err := wm.NewMonocle(d.hypr, d.state).Execute()
		d.state.UnlockLayout()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		d.notifyWorkspace()
		return result
	case "three-body":
		return d.handleThreeBody(arg)
	case "shadow":
		return d.handleShadow(arg)
	case "browser-qa":
		return d.handleBrowserQA(arg)
	case "grok-bot":
		return d.handleGrokBot(arg)
	case "init":
		init := d.newInit()
		result, err := init.Execute()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "lock":
		result, err := d.lockCtl.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "share":
		result, err := d.shareCtl.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "picker":
		result, err := d.pickerCtl.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "layout":
		layout := session.NewLayout(d.hypr, d.state)
		result, err := layout.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "browser":
		return d.handleBrowser(arg)
	case "project":
		return d.handleProject(arg)
	case "notify":
		return d.notices.Handle(arg)
	case "quiet":
		result, err := d.notices.Quiet(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "accent":
		result, err := d.accentCtl.Execute(arg)
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "opencode":
		return d.opencode.Handle(arg)
	case "open":
		return d.handleOpen(arg)
	case "workspaces":
		return d.handleWorkspaces(arg)
	case "view":
		d.view.Mark()
		return "ok"
	case "health":
		return d.handleHealth(arg)
	case "rebuild":
		return d.handleRebuild()
	default:
		return fmt.Sprintf("unknown command: %s", cmd)
	}
}

func (d *Daemon) handleShadow(arg string) string {
	shadowWS := windows.ShadowWorkspace

	switch strings.TrimSpace(arg) {
	case "":
		monoResult, err := wm.NewMonocle(d.hypr, d.state).Shadow()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		if monoResult != "" {
			d.notifyWorkspace()
			return monoResult
		}
		result, err := wm.NewThreeBody(d.hypr, d.state).Toggle()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return result
	case "list":
		clients, err := d.hypr.Clients()
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		var stranded []map[string]string
		for _, c := range clients {
			if c.Workspace.Name == shadowWS {
				stranded = append(stranded, map[string]string{
					"address": c.Address,
					"class":   c.Class,
					"title":   c.Title,
				})
			}
		}
		if len(stranded) == 0 {
			return "[]"
		}
		data, err := json.MarshalIndent(stranded, "", "  ")
		if err != nil {
			return fmt.Sprintf("error: %v", err)
		}
		return string(data)
	default:
		return "usage: shadow [list]"
	}
}

func (d *Daemon) handleBrowserQA(arg string) string {
	slot, err := strconv.Atoi(arg)
	if err != nil || slot < 1 {
		return "error: usage: browser-qa <positive-slot>"
	}

	workspace := browserQAWorkspace(slot)
	if err := d.hypr.FocusNamedWorkspace(workspace); err != nil {
		return fmt.Sprintf("error: %v", err)
	}
	return "focused name:" + workspace
}

func (d *Daemon) handleThreeBody(arg string) string {
	name := strings.TrimSpace(arg)
	if name == "" {
		return "usage: three-body {editor|agents|browser}"
	}
	if name == "agents" {
		active, err := d.hypr.ActiveWindow()
		covered := err == nil && active != nil && active.Covering()
		if result, ok := d.notices.Activate(!covered); ok {
			return result
		}
	}
	result, err := d.focusBody(name)
	if err != nil {
		return fmt.Sprintf("error: %v", err)
	}
	return result
}

func (d *Daemon) focusBody(name string) (string, error) {
	monocle := wm.NewMonocle(d.hypr, d.state)
	monoResult, err := monocle.Focus(name)
	if err != nil {
		return "", err
	}
	if monoResult != "" {
		d.notifyWorkspace()
		return monoResult, nil
	}
	if _, err := monocle.DeactivateIfActive(); err != nil {
		return "", err
	}
	return wm.NewThreeBody(d.hypr, d.state).Execute(name)
}

func (d *Daemon) handleBrowser(arg string) string {
	b := browser.NewBrowser(d.hypr, d.state)
	b.Monocle = wm.NewMonocle(d.hypr, d.state)
	result, err := b.Execute(strings.TrimSpace(arg))
	if err != nil {
		return fmt.Sprintf("error: %v", err)
	}
	return result
}

// runRoute performs the notice routes that belong to the daemon rather than the window manager.
func (d *Daemon) runRoute(r notifypkg.Route) {
	switch r.Kind {
	case notifypkg.RouteHealth:
		if msg, failed := strings.CutPrefix(d.handleInvestigate(r.IDs), "error: "); failed {
			fmt.Fprintf(os.Stderr, "hyprd notify: health: %s\n", msg)
			d.notices.Send("hyprd", "normal", "Health investigation failed", msg)
		}
	case notifypkg.RouteSetup:
		cmd, err := session.SetupCommand()
		if err == nil {
			err = d.hypr.Exec(cmd)
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "hyprd notify: setup: %v\n", err)
		}
	}
}

// publishNotices sends the notification feed and the workspace attention it derives.
func (d *Daemon) publishNotices() {
	if d.server == nil || d.server.Subs == nil {
		return
	}
	d.server.Subs.Notify("notifications", d.notices.View())
	d.notifyWorkspace()
}

// handleRebuild uses shared gobuild settings and schedules an in-place restart after the binary swap.
//
// Runtime state is written to stateFile before the binary swap and consumed once by restoreState after exec.
func (d *Daemon) handleRebuild() string {
	if msg := d.rebuildBlocked(); msg != "" {
		return "error: " + msg
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return fmt.Sprintf("error: %v", err)
	}
	srcDir := filepath.Join(home, "dotfiles", "cmds")
	if dotfiles := os.Getenv("DOTFILES"); dotfiles != "" {
		srcDir = filepath.Join(dotfiles, "cmds")
	}
	binPath := filepath.Join(home, ".local", "bin", "hyprd")
	tmpBin := binPath + ".new"
	if err := os.MkdirAll(filepath.Dir(binPath), 0755); err != nil {
		return fmt.Sprintf("error: install dir: %v", err)
	}

	cmd := machine.Pooled("go", slices.Concat([]string{"build"}, gobuild.Flags, []string{"-o", tmpBin, "./cmd/hyprd"})...)
	cmd.Dir = srcDir
	cmd.Env = append(os.Environ(), gobuild.Env...)
	if out, err := cmd.CombinedOutput(); err != nil {
		os.Remove(tmpBin)
		return fmt.Sprintf("error: build failed: %v\n%s", err, out)
	}
	if msg := d.opencode.BeginRestart(); msg != "" {
		os.Remove(tmpBin)
		return "error: " + msg
	}
	if !d.lockCtl.BeginRestart() {
		d.opencode.CancelRestart()
		os.Remove(tmpBin)
		return "error: full lock active; unlock before rebuilding"
	}

	stateData, err := d.state.JSON()
	if err != nil {
		d.lockCtl.CancelRestart()
		d.opencode.CancelRestart()
		os.Remove(tmpBin)
		return fmt.Sprintf("error: state dump: %v", err)
	}
	if err := os.WriteFile(stateFile, stateData, 0600); err != nil {
		d.lockCtl.CancelRestart()
		d.opencode.CancelRestart()
		os.Remove(tmpBin)
		return fmt.Sprintf("error: state write: %v", err)
	}

	if err := os.Rename(tmpBin, binPath); err != nil {
		d.lockCtl.CancelRestart()
		d.opencode.CancelRestart()
		os.Remove(tmpBin)
		os.Remove(stateFile)
		return fmt.Sprintf("error: install: %v", err)
	}

	select {
	case d.restartCh <- struct{}{}:
	default:
	}
	return "rebuilt: restarting..."
}

func (d *Daemon) rebuildBlocked() string {
	if d.lockCtl.Locked() {
		return "full lock active; unlock before rebuilding"
	}
	return d.opencode.RebuildBlocked()
}

func (d *Daemon) restoreState() {
	data, err := os.ReadFile(stateFile)
	if err != nil {
		return
	}
	os.Remove(stateFile)
	if err := d.state.Restore(data); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: state restore: %v\n", err)
		return
	}
	fmt.Println("hyprd: state restored")
}

func (d *Daemon) execSelf() error {
	home, _ := os.UserHomeDir()
	bin := filepath.Join(home, ".local", "bin", "hyprd")
	env := os.Environ()
	if f := d.socket; f != nil {
		env = append(env, "LISTEN_PID="+strconv.Itoa(os.Getpid()), "LISTEN_FDS=1")
		syscall.ForkLock.RLock()
		defer syscall.ForkLock.RUnlock()
		if _, err := unix.FcntlInt(f.Fd(), unix.F_SETFD, 0); err != nil {
			return fmt.Errorf("pass activation socket: %w", err)
		}
		defer syscall.CloseOnExec(int(f.Fd()))
	}
	return syscall.Exec(bin, []string{"hyprd"}, env)
}

func (d *Daemon) handleProject(arg string) string {
	wsID, err := d.hypr.ActiveWorkspace()
	if err != nil {
		return fmt.Sprintf("error: %v", err)
	}

	sub, val, _ := strings.Cut(strings.TrimSpace(arg), " ")
	val = strings.TrimSpace(val)

	switch sub {
	case "", "get":
		p := d.state.GetProjectPath(wsID)
		if p == "" {
			return fmt.Sprintf("ws%d: (none)", wsID)
		}
		return fmt.Sprintf("ws%d: %s", wsID, p)
	case "set":
		if val == "" {
			return "usage: project set <path>"
		}
		d.state.SetProjectPath(wsID, val)
		return fmt.Sprintf("ws%d: %s", wsID, val)
	case "clear":
		d.state.SetProjectPath(wsID, "")
		return fmt.Sprintf("ws%d: cleared", wsID)
	default:
		return "usage: project [get|set <path>|clear]"
	}
}

func (d *Daemon) newInit() *session.Init {
	return session.NewInit(d.hypr, d.state, d.lockCtl, d.shareCtl, d.notices)
}

// watchConfig hot-reloads ~/dotfiles/cmds/config/hyprd.yaml on change.
//
// Watches the parent directory because nvim rename-and-replaces on save, killing file-level watches.
func (d *Daemon) watchConfig(done <-chan struct{}) {
	home, err := os.UserHomeDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: config watcher: %v\n", err)
		return
	}
	configFile := filepath.Join(home, config.ConfigPath("hyprd"))
	configDir := filepath.Dir(configFile)
	configBase := filepath.Base(configFile)

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: config watcher: %v\n", err)
		return
	}
	defer watcher.Close()

	if err := watcher.Add(configDir); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: config watcher: %v\n", err)
		return
	}

	var debounce *time.Timer
	for {
		select {
		case <-done:
			return
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			if filepath.Base(event.Name) != configBase {
				continue
			}
			if event.Op&(fsnotify.Write|fsnotify.Create) == 0 {
				continue
			}
			if debounce != nil {
				debounce.Stop()
			}
			debounce = time.AfterFunc(100*time.Millisecond, func() {
				cfg := config.LoadHypr()
				d.state.ReloadConfig(&cfg)
				d.config.Store(&cfg)
				fmt.Printf("hyprd: config reloaded\n")
				if err := d.shareCtl.Relayout(); err != nil {
					fmt.Fprintf(os.Stderr, "hyprd display: %v\n", err)
				}
				if err := d.accentCtl.Apply(); err != nil {
					fmt.Fprintf(os.Stderr, "hyprd accent: %v\n", err)
				}
			})
		case err, ok := <-watcher.Errors:
			if !ok {
				return
			}
			fmt.Fprintf(os.Stderr, "hyprd: config watcher error: %v\n", err)
		}
	}
}

func (d *Daemon) query(topic string) (string, error) {
	switch topic {
	case "workspace":
		data := workspacePayload(d.state, d.notices.Attention())
		jsonData, err := json.Marshal(data)
		return string(jsonData), err

	case "hidden":
		hidden := d.state.GetHidden()
		if len(hidden) == 0 {
			return "null", nil
		}
		jsonData, err := json.Marshal(hidden)
		return string(jsonData), err

	case "split":
		return fmt.Sprintf(`"%s"`, wm.NewSplit(d.hypr, d.state).Preset()), nil

	case "display":
		display, profile := d.state.GetDisplay(), d.state.Profile()
		jsonData, err := json.Marshal(struct {
			Monitor     string        `json:"monitor"`
			Description string        `json:"description"`
			PPI         float64       `json:"ppi"`
			Profile     string        `json:"profile"`
			Layout      config.Layout `json:"layout"`
			FontSize    float64       `json:"font_size"`
			Hidden      bool          `json:"hidden"`
		}{
			display.Monitor, display.Description, math.Round(display.PPI*10) / 10,
			profile.Name, profile.Eww, profile.FontSize,
			d.state.GetScreenShare() || d.lockCtl.Locked(),
		})
		return string(jsonData), err

	case "three-body":
		allTB := d.state.AllThreeBody()
		if len(allTB) == 0 {
			return "null", nil
		}
		jsonData, err := json.Marshal(allTB)
		return string(jsonData), err

	case "all", "":
		jsonData, err := d.state.JSON()
		return string(jsonData), err

	default:
		return "", fmt.Errorf("unknown topic: %s", topic)
	}
}

// workspacePayload takes attention, the lowercased classes that open notices route focus to.
func workspacePayload(s *state.State, attention []string) map[string]any {
	current := s.GetWorkspace()
	occupied := s.GetOccupied()

	return map[string]any{
		"current":       current,
		"current_str":   strconv.Itoa(current),
		"occupied":      occupied,
		"occupied_str":  joinWorkspaceIDs(occupied),
		"attention":     attention,
		"attention_str": strings.Join(attention, " "),
		"arrival":       s.GetArrival(),
		"browser_qa":    s.GetBrowserQA(),
	}
}

func joinWorkspaceIDs(ids []int) string {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.Itoa(id)
	}
	return strings.Join(parts, " ")
}

func (d *Daemon) notifyWorkspace() {
	if d.server == nil || d.server.Subs == nil {
		return
	}
	d.server.Subs.Notify("workspace", workspacePayload(d.state, d.notices.Attention()))
}
