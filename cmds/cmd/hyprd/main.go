// Package main provides the hyprd daemon process and CLI front-end.
package main

import (
	"context"
	"dotfiles/cmds/internal/daemon"
	"dotfiles/cmds/internal/hyprd/cli"
	notifypkg "dotfiles/cmds/internal/hyprd/notify"
	opencodepkg "dotfiles/cmds/internal/hyprd/opencode"
	"dotfiles/cmds/internal/hyprd/session"
	"dotfiles/cmds/internal/ui"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

var client = daemon.NewClient(SocketPath)

func main() {
	if len(os.Args) < 2 {
		runDaemon()
		return
	}

	switch os.Args[1] {
	case "status":
		cmdStatus()
	case "init":
		cmdInit()
	case "bg":
		cmdBG()
	case "split":
		cmdSplit()
	case "hide":
		cmdHide()
	case "monocle":
		cmdMonocle()
	case "float":
		cmdFloat()
	case "swap":
		cmdSwap()
	case "cycle":
		cmdCycle()
	case "ws":
		cmdWS()
	case "focus":
		cmdFocus()
	case "edit":
		cmdEdit()
	case "tab":
		cmdTab()
	case "tabs":
		cmdTabs()
	case "query":
		cmdQuery()
	case "subscribe":
		cmdSubscribe()
	case "picker":
		cmdPicker()
	case "layout":
		cmdLayout()
	case "browser":
		cmdBrowser()
	case "three-body":
		cmdThreeBody()
	case "shadow":
		cmdShadow()
	case "browser-qa":
		cmdBrowserQA()
	case "grok-bot":
		cmdGrokBot()
	case "project":
		cmdProject()
	case "lock":
		cmdLock()
	case "share":
		cmdShare()
	case "quiet":
		cmdQuiet()
	case "notify":
		cmdNotify()
	case "opencode":
		cmdOpenCode()
	case "open":
		cmdOpen()
	case "workspaces":
		cmdWorkspaces()
	case "accent":
		cmdAccent()
	case "view":
		cmdView()
	case "vpn":
		cli.VPN()
	case "screenshot":
		cli.Screenshot()
	case "dictate":
		cli.Dictate()
	case "voice":
		cli.Voice()
	case "health":
		cmdHealth()
	case "rebuild":
		cmdRebuild()
	case "help", "-h", "--help":
		cmdHelp()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", os.Args[1])
		os.Exit(1)
	}
}

func runDaemon() {
	reapExitedChildren()

	socket, err := activationSocket()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: check socket: %v\n", err)
		os.Exit(1)
	}
	if socket != nil {
		defer socket.Close()
	}

	d, err := New(socket)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: %v\n", err)
		os.Exit(1)
	}
	d.restoreState()

	if err := d.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd: %v\n", err)
		os.Exit(1)
	}
}

func activationSocket() (*os.File, error) {
	activated := os.Getenv("LISTEN_PID") == strconv.Itoa(os.Getpid()) && os.Getenv("LISTEN_FDS") == "1"
	os.Unsetenv("LISTEN_PID")
	os.Unsetenv("LISTEN_PIDFDID")
	os.Unsetenv("LISTEN_FDS")
	os.Unsetenv("LISTEN_FDNAMES")
	if activated {
		unix.CloseOnExec(3)
		listening, _ := unix.GetsockoptInt(3, unix.SOL_SOCKET, unix.SO_ACCEPTCONN)
		activated = listening == 1
	}

	probe, err := unix.Socket(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(probe)
	switch err := unix.Connect(probe, &unix.SockaddrUnix{Name: SocketPath}); err {
	case nil, unix.EAGAIN:
		if !activated {
			return nil, errors.New("daemon already running")
		}
		if err == nil {
			owner, err := unix.GetsockoptUcred(3, unix.SOL_SOCKET, unix.SO_PEERCRED)
			if err != nil {
				return nil, err
			}
			peer, err := unix.GetsockoptUcred(probe, unix.SOL_SOCKET, unix.SO_PEERCRED)
			if err != nil || *owner != *peer {
				return nil, errors.New("another listener owns the socket")
			}
		}
		return os.NewFile(3, SocketPath), nil
	case unix.ENOENT, unix.ECONNREFUSED:
		if activated {
			unix.Close(3)
		}
		if err == unix.ECONNREFUSED {
			return nil, os.Remove(SocketPath)
		}
		return nil, nil
	default:
		return nil, err
	}
}

func reapExitedChildren() {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if pid <= 0 || err != nil {
			return
		}
	}
}

func sendCommand(cmd string) {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "hyprd: daemon not running")
		os.Exit(1)
	}
	printReply(client.Send(cmd))
}

func printReply(resp string, err error) {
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
	return strings.HasPrefix(resp, "error:")
}

func requireArg(usage string) string {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(1)
	}
	return os.Args[2]
}

// cmdInit imports Wayland env into systemd, starts user services, and then asks the daemon to run init.
func cmdInit() {
	envNames := []string{
		"PATH", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE",
		"XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "XDG_SESSION_DESKTOP",
		"HYPRCURSOR_THEME", "HYPRCURSOR_SIZE",
		"XCURSOR_THEME", "XCURSOR_SIZE",
		"QT_QPA_PLATFORM", "QT_QPA_PLATFORMTHEME",
		"QT_WAYLAND_DISABLE_WINDOWDECORATION", "QT_SCALE_FACTOR",
		"GDK_BACKEND", "GDK_DPI_SCALE",
		"SDL_VIDEODRIVER",
	}
	systemdArgs := append([]string{"--user", "import-environment"}, envNames...)
	runInitCommand("systemctl", systemdArgs...)
	dbusArgs := append([]string{"--systemd"}, envNames...)
	runInitCommand("dbus-update-activation-environment", dbusArgs...)
	runInitCommand("systemctl", "--user", "start", "hyprland-session.target")
	runInitCommand("systemctl", "--user", "start", "hyprd.service", "ewwd.service")

	if !waitHyprdReady(10 * time.Second) {
		fmt.Fprintln(os.Stderr, "hyprd init: hyprd.service did not become ready; skipping daemon init")
		os.Exit(1)
	}
	sendCommand("init")
}

func runInitCommand(name string, args ...string) {
	if err := exec.Command(name, args...).Run(); err != nil {
		fmt.Fprintf(os.Stderr, "hyprd init: %s %s: %v\n", name, strings.Join(args, " "), err)
	}
}

func waitHyprdReady(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if client.IsRunning() {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func cmdHide()    { sendCommand("hide") }
func cmdMonocle() { sendCommand("monocle") }
func cmdFloat()   { sendCommand("float") }
func cmdSwap()    { sendCommand("swap") }
func cmdSplit()   { sendCommand("split " + strings.Join(os.Args[2:], " ")) }
func cmdPicker()  { sendCommand("picker " + strings.Join(os.Args[2:], " ")) }
func cmdLayout()  { sendCommand("layout " + strings.Join(os.Args[2:], " ")) }
func cmdBrowser() {
	_ = requireArg("usage: hyprd browser {launch|open|slot|windows|snapshot|show|list|restore} ...")
	sendCommand("browser " + strings.Join(os.Args[2:], " "))
}
func cmdProject() { sendCommand("project " + strings.Join(os.Args[2:], " ")) }
func cmdLock() {
	if len(os.Args) == 3 && os.Args[2] == "client" {
		fmt.Fprintf(os.Stderr, "hyprd lock client: %v\n", session.ExecLock())
		os.Exit(1)
	}
	if len(os.Args) != 3 || os.Args[2] != "full" {
		sendCommand("lock " + strings.Join(os.Args[2:], " "))
		return
	}
	printReply(sendLock())
}

func sendLock() (string, error) {
	request, receipt := session.LockRequest()
	if receipt != nil {
		defer receipt.Close()
		defer os.Remove(receipt.Name())
	}
	command := request
	for {
		resp, err := client.SendTimeout(command, 0)
		switch {
		case command != "lock full" && resp == "error: usage: lock full":
			command = "lock full"
		case errors.Is(err, os.ErrNotExist), errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.EAGAIN),
			errors.Is(err, io.EOF), errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE), errors.Is(err, syscall.ENOTCONN):
			time.Sleep(50 * time.Millisecond)
			if session.LockAccepted(receipt) {
				return "lock: full", nil
			}
			command = request
		default:
			return resp, err
		}
	}
}
func cmdShare() { sendCommand("share " + strings.Join(os.Args[2:], " ")) }

func cmdQuiet() { sendCommand("quiet " + strings.Join(os.Args[2:], " ")) }
func cmdQuery() { sendCommand("query " + strings.Join(os.Args[2:], " ")) }
func cmdBG()    { sendCommand("bg " + requireArg("usage: hyprd bg {static|video}")) }
func cmdWS()    { sendCommand("ws " + requireArg("usage: hyprd ws <number|up|down>")) }
func cmdCycle() { sendCommand("cycle " + requireArg("usage: hyprd cycle <left|right>")) }
func cmdEdit() {
	_ = requireArg("usage: hyprd edit <file>")
	sendCommand("edit " + strings.Join(os.Args[2:], " "))
}
func cmdTab() {
	_ = requireArg("usage: hyprd tab <1..8> [group]")
	sendCommand("tab " + strings.Join(os.Args[2:], " "))
}
func cmdThreeBody() {
	sendCommand("three-body " + requireArg("usage: hyprd three-body {editor|agents|browser}"))
}
func cmdShadow() { sendCommand("shadow " + strings.Join(os.Args[2:], " ")) }
func cmdBrowserQA() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: hyprd browser-qa <positive-slot>")
		os.Exit(1)
	}
	slot, err := strconv.Atoi(os.Args[2])
	if err != nil || slot < 1 {
		fmt.Fprintln(os.Stderr, "usage: hyprd browser-qa <positive-slot>")
		os.Exit(1)
	}
	sendCommand("browser-qa " + strconv.Itoa(slot))
}
func cmdGrokBot() {
	arg := strings.Join(os.Args[2:], " ")
	if _, _, err := parseGrokBotCommand(arg); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	sendCommand(strings.TrimSpace("grok-bot " + arg))
}
func cmdFocus() {
	_ = requireArg("usage: hyprd focus <class> [title]")
	sendCommand("focus " + strings.Join(os.Args[2:], " "))
}

// cmdTabs forwards tab verbs verbatim. The interactive host chooser lives in the
// config/kitty/host_switch.py kitten, because it needs a real terminal.
func cmdTabs() {
	_ = requireArg("usage: hyprd tabs init <profile> <pid> | tabs refresh <position|name|current|all> [pid] | tabs host <alias> [--kitty-pid <pid> --os-window <id>]")
	sendCommand("tabs " + strings.Join(os.Args[2:], " "))
}
func cmdNotify()  { notifypkg.CmdNotify(client, os.Args[2:]) }
func cmdAccent()  { sendCommand("accent " + strings.Join(os.Args[2:], " ")) }
func cmdRebuild() { sendCommand("rebuild") }
func cmdView()    { sendCommand("view") }
func cmdHealth()  { sendCommand(strings.TrimSpace("health " + strings.Join(os.Args[2:], " "))) }
func cmdOpen()    { sendCommand(strings.TrimSpace("open " + strings.Join(os.Args[2:], " "))) }

func cmdWorkspaces() {
	pid := requireArg("usage: hyprd workspaces <kitty-pid> [<directory>...]")
	sendCommand(strings.TrimSpace("workspaces " + pid + " " + strings.Join(os.Args[3:], "\t")))
}

func cmdOpenCode() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: hyprd opencode {queue|now|recycle|status|cancel}")
		os.Exit(1)
	}
	command := "opencode " + strings.Join(os.Args[2:], " ")
	response, err := request(command)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	if os.Args[2] != "now" && os.Args[2] != "recycle" {
		fmt.Println(response)
		if daemonResponseFailed(response) {
			os.Exit(1)
		}
		return
	}

	u := ui.New(ui.Options{Context: context.Background()})
	u.Open("hyprd %s", command)
	u.Trap()
	fields := strings.Fields(response)
	if len(fields) != 2 || fields[0] != "job" && fields[0] != "already" {
		u.Error("unexpected opencode job response: %s", response)
		os.Exit(1)
	}
	if err := watchOpenCode(u, fields[1]); err != nil {
		u.Error("%v", err)
		os.Exit(1)
	}
}

func request(command string) (string, error) {
	if !client.IsRunning() {
		return "", fmt.Errorf("hyprd daemon not running")
	}
	return client.Send(command)
}

func watchOpenCode(u *ui.UI, id string) error {
	last, phase := "", ""
	for {
		response, err := request("opencode status " + id)
		if err != nil {
			return err
		}
		if daemonResponseFailed(response) {
			return errors.New(strings.TrimPrefix(response, "error: "))
		}

		var status opencodepkg.Status
		if err := json.Unmarshal([]byte(response), &status); err != nil {
			return fmt.Errorf("parse opencode status: %w", err)
		}
		line := status.State + "\x00" + status.Phase + "\x00" + status.Message
		switch {
		case status.Phase != phase:
			u.Node(ui.Info, status.Phase, status.Message)
		case line != last:
			u.Info("%s", status.Message)
		}
		last, phase = line, status.Phase
		if status.Terminal() {
			for _, detail := range status.Details {
				u.Detail("%s", detail)
			}
			if status.State != "done" {
				return fmt.Errorf("job %s %s", id, status.State)
			}
			u.Close(ui.OK, "job %s done", id)
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
}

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
		if resp, err := client.Send("notify status"); err == nil {
			fmt.Println(resp)
		}
	}
}

func cmdSubscribe() {
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "hyprd: daemon not running")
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

func cmdHelp() {
	fmt.Println(`hyprd — Unified Hyprland daemon

Usage:
  hyprd                  Start daemon (foreground, auto-inits on fresh session)
  hyprd init             Manually run the boot sequence
  hyprd status           Check if daemon is running
  hyprd status --json    Return full state as JSON
  hyprd rebuild          Rebuild binary and hot-restart (preserves state)
  hyprd health [--window <d>]  Sample and evaluate system health now; print open findings
  hyprd health investigate [--dry-run] [id...]  Open OpenCode on the findings as an overlay on the agents kitty's learn tab (default: all open)

Window commands:
  hyprd bg static|video  Save and apply the wallpaper mode (still or video)
  hyprd hide             Toggle hide/show slave (special workspace)
  hyprd monocle          Toggle monocle (isolate focused window)
  hyprd float            Toggle floating (centered at monocle size)
  hyprd swap             Toggle swap between master and slave
  hyprd cycle left|right Cycle monocle windows, otherwise focus left/right
  hyprd split cycle      Cycle narrow, even, broad (reversed on broad-start workspaces)
  hyprd split wide       Wide from start, mobile (if set) from wide, otherwise start
  hyprd split default    Return to the workspace's starting preset
  hyprd ws <n>           Switch to workspace n, focus master
  hyprd ws up|down       Move active window between workspaces 1..6, skipping music (6)
  hyprd focus <class> [title]  Focus window, unhide if hidden
  hyprd edit <file>      Focus workspace nvim and open file
  hyprd tab <1..8>                   Select tab n in the focused window (Firefox skips closed groups)
  hyprd tab <1..8> group             Open or close Firefox tab group n in the focused window
  hyprd tabs init <profile> <pid>    Create tabs from profile (editor|agents|leadpier)
  hyprd tabs refresh <position|name|current|all> [pid] Refresh tab(s) in focused kitty by default
  hyprd tabs host <alias>            Move focused Kitty OS window between configured hosts
  hyprd tabs host <alias> --kitty-pid <pid> --os-window <id>  Target a captured Kitty OS window
                                     (used by the host_switch.py kitty kitten)

Three-body (2-visible, 1-shadow window management):
  hyprd three-body editor    Focus/launch editor window
  hyprd three-body agents    Focus/launch agents (checks notifications first)
  hyprd three-body browser   Focus/launch browser window

Shadow workspace (special:shadow):
  hyprd shadow               Toggle active/shadow slave
  hyprd shadow list          List windows parked on shadow workspace

Browser QA workspaces (browser-qa-<slot>):
  hyprd browser-qa <slot>    Focus one marked Chromium workspace

Grok Bot workspaces (grok-bot-x):
  hyprd grok-bot [x|trend]         Focus pool workspace (opens if not open)
  hyprd grok-bot open [x|trend]    Open pool on its workspace without stealing focus

Sessions:
  hyprd picker open      Open interactive layout picker overlay
  hyprd picker close     Close picker without action
  hyprd picker confirm   Confirm selection (open session on workspace)
  hyprd layout --list    List available sessions
  hyprd layout <name> [all] Open session; "all" starts every agent TUI for this launch

Lock:
  hyprd lock full        Full lock (supervises the Quickshell lock with pre/post hooks)
  hyprd share            Toggle screen-share mode
  hyprd share on|off     Enter/exit screen-share mode explicitly
  hyprd quiet [on|off|status]  Toggle notification toasts and sounds

OpenCode:
  hyprd opencode queue          Refresh after three quiet polls; notify on completion
  hyprd opencode now            Refresh immediately and watch progress
  hyprd opencode recycle        Recycle safe TUI panes and watch progress
  hyprd opencode status [job]   Poll the active or named refresh job
  hyprd opencode cancel [job]   Cancel a waiting or queued refresh job
  hyprd open <kitty-pid> <kitty-window-id> <session-id> <directory>
                                Show the session on its project's workspace agents kitty
  hyprd workspaces <kitty-pid> [<directory>...]
                                Print the kitty's workspace, then each directory's open workspace

Browser:
  hyprd browser launch
  hyprd browser open <url>
  hyprd browser slot <snapshot> <1..8> <url>
  hyprd browser windows [--all]
  hyprd browser snapshot [--all | <name> [active|ws<N>|largest|index]]
  hyprd browser show <name>
  hyprd browser list
  hyprd browser restore <name> [--force] [--group <name>] [--ws <n>] [--dry-run]

Query/Subscribe (for eww):
  hyprd query [topic]    Get state (workspace|hidden|split|display|three-body|all)
  hyprd subscribe [...]  Stream events (workspace split view navigate notifications)
  hyprd view             Recompute which Kitty panes are in view

Screenshot:
  hyprd screenshot              Region screenshot to clipboard
  hyprd screenshot annotate     Region screenshot → satty annotation → clipboard

Dictation:
  hyprd dictate                 Toggle Hex dictation with the pill at the text cursor (pointer fallback)

Voice:
  hyprd voice                   End a phone call or toggle the cogikyo voice loop

VPN:
  hyprd vpn Trend               Toggle full/split; off goes to full
  hyprd vpn Trend up|full       Full tunnel; enable keeper
  hyprd vpn Trend down|split    Split tunnel; enable keeper
  hyprd vpn Trend off           Disconnect and disable keeper
  hyprd vpn Trend status        Report the mode: split, full, or off
  hyprd vpn install [Trend]     Load staged .nmconnection profiles
  hyprd vpn install Trend --reset-secrets
  hyprd vpn export Trend        Stage the live system keyfile with autoconnect off

Notifications:
  hyprd notify hook opencode           Read OpenCode notify JSON from argv/stdin
  hyprd notify kitty-finish <command>  Emit kitty command-finish notification
  hyprd notify invoke <id>             Run a notice's action and focus route
  hyprd notify close <id>              Close a notice
  hyprd notify replay <id>             Rerun a closed notice's route, or focus its app
  hyprd notify dismiss                 Close the toast, or collapse it when pinned
  hyprd notify clear                   Close every open notice, pinned ones included`)
}
