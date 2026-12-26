// Package main implements ewwd, the daemon that publishes system state for eww widgets.
//
// Responsibilities:
// - Start providers and keep shared widget state synchronized.
// - Serve query, subscribe, and action commands over a Unix socket.
// - Expose a CLI for daemon lifecycle and provider actions.
package main

// main.go contains the ewwd CLI entrypoint and command routing.

import (
	"dotfiles/cmds/internal/daemon"
	"fmt"
	"os"
	"strings"
	"syscall"
)

var client = daemon.NewClient(SocketPath)

const daemonLockPath = "/tmp/ewwd.lock"

func main() {
	if len(os.Args) < 2 {
		runDaemon(true)
		return
	}

	switch os.Args[1] {
	case "--no-open":
		runDaemon(false)
	case "status":
		cmdStatus()
	case "open":
		cmdOpen("open")
	case "restore":
		cmdOpen("restore")
	case "close":
		cmdOpen("close")
	case "relayout":
		cmdOpen("relayout")
	case "query":
		cmdQuery()
	case "subscribe":
		cmdSubscribe()
	case "action":
		cmdAction()
	case "help", "-h", "--help":
		cmdHelp()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", os.Args[1])
		os.Exit(1)
	}
}

func runDaemon(autoOpen bool) {
	if client.IsRunning() {
		fmt.Fprintln(os.Stderr, "ewwd: daemon already running")
		os.Exit(1)
	}
	lock, err := acquireDaemonLock()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ewwd: %v\n", err)
		os.Exit(1)
	}
	defer lock.Close()

	d, err := New(autoOpen)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ewwd: %v\n", err)
		os.Exit(1)
	}

	if err := d.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "ewwd: %v\n", err)
		os.Exit(1)
	}
}

func acquireDaemonLock() (*os.File, error) {
	file, err := os.OpenFile(daemonLockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open daemon lock: %w", err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, fmt.Errorf("daemon already running or starting")
	}
	return file, nil
}

// cmdStatus prints "running"/"not running" and exits non-zero when unreachable.
func cmdStatus() {
	jsonOutput := false
	for _, arg := range os.Args[2:] {
		if arg == "--json" || arg == "-j" {
			jsonOutput = true
		}
	}

	if !client.IsRunning() {
		if jsonOutput {
			fmt.Println(`{"status":"not running"}`)
		} else {
			fmt.Println("not running")
		}
		os.Exit(1)
	}

	if jsonOutput {
		resp, err := client.Send("state")
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		fmt.Println(resp)
	} else {
		fmt.Println("running")
	}
}

func cmdOpen(command string) {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "ewwd: daemon not running")
		os.Exit(1)
	}

	resp, err := client.Send(command)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(resp)
	if daemonResponseFailed(resp) {
		os.Exit(1)
	}
}

func daemonResponseFailed(resp string) bool {
	return strings.HasPrefix(strings.TrimSpace(resp), "error:")
}

func cmdQuery() {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "ewwd: daemon not running")
		os.Exit(1)
	}

	topic := "all"
	if len(os.Args) > 2 {
		topic = os.Args[2]
	}

	resp, err := client.Send("query " + topic)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(resp)
}

func cmdSubscribe() {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "ewwd: daemon not running")
		os.Exit(1)
	}

	cmd := "subscribe"
	if len(os.Args) > 2 {
		cmd += " " + strings.Join(os.Args[2:], " ")
	}

	err := client.StreamReconnect(cmd)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func cmdAction() {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "ewwd: daemon not running")
		os.Exit(1)
	}

	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: ewwd action <provider> [args...]")
		os.Exit(1)
	}

	cmd := "action " + strings.Join(os.Args[2:], " ")
	resp, err := client.Send(cmd)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	if daemonResponseFailed(resp) {
		fmt.Println(resp)
		os.Exit(1)
	}
	if resp != "ok" {
		fmt.Println(resp)
	}
}

func cmdHelp() {
	fmt.Println(`ewwd — System utilities daemon for eww

Usage:
  ewwd                  Start daemon (foreground, auto-opens eww windows)
  ewwd --no-open         Start daemon; open only if hyprd reports hidden=false
  ewwd open             Reload eww config and reconcile configured windows
  ewwd restore          Reconcile configured windows without reloading config
  ewwd close            Mark widgets closed and restart eww empty
  ewwd relayout         Restart eww with hyprd's display layout if widgets are open
  ewwd status           Check if daemon is running
  ewwd status --json    Return full state as JSON

Query/Subscribe (for eww):
  ewwd query [topic]    Get state for one provider topic, or all topics by default
  ewwd subscribe [...]  Stream events for selected provider topics

Actions (for eww buttons/scrolls):
  ewwd action audio toggle_mute <sink|source> Toggle device mute
  ewwd action audio cycle_device <sink|source> Select next available device
  ewwd action audio change_volume sink up   Adjust by audio.volume_step
  ewwd action audio reset_volume both        Reset preset volumes
  ewwd action bluetooth toggle               Toggle tracked headphones
  ewwd action bluetooth reconnect            Reconnect tracked headphones
  ewwd action bluetooth noise_cycle <up|down> Cycle supported noise-control modes
  ewwd action computer refresh              Scan scratch, Trash and cache sizes
  ewwd action music play                    Start playback
  ewwd action music pause                   Pause playback
  ewwd action music toggle                  Toggle play/pause
  ewwd action music next                    Next track
  ewwd action music previous                Previous track
  ewwd action music volume up [0.05]        Increase volume
  ewwd action music volume down [0.05]      Decrease volume
  ewwd action music seek up                 Seek forward 10s
  ewwd action music seek down               Seek backward 10s
  ewwd action timer timer up <minutes>      Add minutes to timer
  ewwd action timer timer down <minutes>    Subtract minutes from timer
  ewwd action timer timer start             Start timer countdown
  ewwd action timer timer reset             Stop and reset to 01:30
  ewwd action timer alarm up <minutes>      Add minutes to alarm target
  ewwd action timer alarm down <minutes>    Subtract minutes from alarm
  ewwd action timer alarm start             Start alarm countdown
  ewwd action timer alarm reset             Stop and reset to +6 hours
  ewwd action weather refresh               Refetch unless fetched <10m ago
  ewwd action backlight set <percent>       Set brightness (1–100%)
  ewwd action backlight step <up|down>      Adjust brightness ±2%

Providers:
  network    - Network speed monitoring
  date       - Date/time, clockface icons, weeks alive
  clock      - Wall-aligned hour, minute, and second
  computer   - RAM and root disk use, CPU temperature, folder sizes
  battery    - Laptop charge, AC state, and time remaining
  backlight  - Panel brightness; flashes the OSD on outside changes
  cycle-5    - Wall-aligned five-second display cycle
  cycle-6    - Wall-aligned six-second display cycle
  audio      - WirePlumber default sink/source volume and mute
  bluetooth  - BlueZ connection controls with LibrePods metadata enrichment
  music      - Spotify playback (status, track info, album art)
  timer      - Timer/alarm countdown with notifications
  weather    - OpenWeatherMap data (temp, conditions, moon, wind)`)
}
