package notify

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"dotfiles/cmds/internal/daemon"
)

const usage = "usage: hyprd notify {hook opencode|kitty-finish <command>|invoke <id>|close <id>|replay <id>|dismiss|clear}"

// CmdNotify forwards a notify verb to the daemon: hook events as JSON, the rest as text.
func CmdNotify(client *daemon.Client, args []string) {
	command, err := notifyCommand(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	if !client.IsRunning() {
		fmt.Fprintln(os.Stderr, "hyprd: daemon not running")
		os.Exit(1)
	}
	reply, err := client.Send("notify " + command)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	if strings.HasPrefix(reply, "error") {
		fmt.Fprintln(os.Stderr, reply)
		os.Exit(1)
	}
}

// Handle answers a `notify` socket command that [CmdNotify] or the OpenCode plugin sent.
func (n *Notifier) Handle(arg string) string {
	verb, rest, _ := strings.Cut(strings.TrimSpace(arg), " ")
	switch verb {
	case "invoke", "close", "replay":
		id, err := strconv.ParseUint(rest, 10, 32)
		if err != nil {
			return "error: bad notice id " + strconv.Quote(rest)
		}
		act := n.Close
		switch verb {
		case "invoke":
			act = n.Invoke
		case "replay":
			act = n.Replay
		}
		if !act(uint32(id)) {
			return "gone"
		}
		return "ok"
	case "dismiss", "clear":
		act := n.Dismiss
		if verb == "clear" {
			act = n.Clear
		}
		if !act() {
			return "none"
		}
		return "ok"
	case "status":
		return n.Status()
	}
	var req Request
	if err := json.Unmarshal([]byte(arg), &req); err != nil {
		return "error: " + usage
	}
	if err := n.Hook(req); err != nil {
		return "error: " + err.Error()
	}
	return "ok"
}

func notifyCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "", fmt.Errorf(usage)
	}
	var req Request
	switch args[0] {
	case "invoke", "close", "replay":
		if len(args) != 2 {
			return "", fmt.Errorf("usage: hyprd notify %s <id>", args[0])
		}
		return args[0] + " " + args[1], nil
	case "dismiss", "clear":
		return args[0], nil
	case "hook":
		if len(args) < 2 || args[1] != "opencode" {
			return "", fmt.Errorf("usage: hyprd notify hook opencode [event|json]")
		}
		req = opencodeRequest(args[2:])
	case "kitty-finish":
		req = Request{Source: "kitty", Event: "cmd-finish", Command: clip(strings.Join(args[1:], " "), 512)}
	default:
		return "", fmt.Errorf(usage)
	}
	data, err := json.Marshal(req)
	return string(data), err
}

func opencodeRequest(args []string) Request {
	raw := ""
	if len(args) > 0 && looksLikeJSON(args[0]) {
		raw = args[0]
	}
	payload := readJSONPayload(raw)
	event := payloadString(payload, "type")
	if event == "" && len(args) > 0 && !looksLikeJSON(args[0]) {
		event = args[0]
	}
	return Request{
		Source:               "opencode",
		Event:                clip(event, 128),
		App:                  clip(payloadString(payload, "app"), 128),
		Message:              clip(payloadString(payload, "message"), 512),
		LastAssistantMessage: clip(payloadString(payload, "last_assistant_message", "last-assistant-message"), 512),
		KittyPID:             envInt("KITTY_PID"),
		KittyWindowID:        envInt("KITTY_WINDOW_ID"),
	}
}

func readJSONPayload(raw string) map[string]any {
	if strings.TrimSpace(raw) == "" {
		raw = readOptionalStdin()
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return map[string]any{}
	}
	return payload
}

func readOptionalStdin() string {
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice != 0 {
		return ""
	}
	data, err := io.ReadAll(os.Stdin)
	if err != nil {
		return ""
	}
	return string(data)
}

func payloadString(payload map[string]any, keys ...string) string {
	for _, key := range keys {
		if s, ok := payload[key].(string); ok {
			return s
		}
	}
	return ""
}

func looksLikeJSON(value string) bool {
	value = strings.TrimSpace(value)
	return strings.HasPrefix(value, "{") || strings.HasPrefix(value, "[")
}
