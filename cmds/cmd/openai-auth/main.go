package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	cogikyo = "OpenAI [Cogikyo]"
	trend   = "OpenAI [Trend]"
)

func main() {
	payers := map[string]string{"trend": trend, "cogikyo": cogikyo}
	if len(os.Args) != 2 || payers[os.Args[1]] == "" {
		fmt.Fprintln(os.Stderr, "usage: openai-auth trend|cogikyo")
		os.Exit(2)
	}
	payer := payers[os.Args[1]]
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	err := run(ctx, payer)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "openai-auth:", err)
		os.Exit(1)
	}
	fmt.Println(payer, "signed in.")
}

func run(ctx context.Context, payer string) error {
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if !filepath.IsAbs(runtime) || (os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("DISPLAY") == "") {
		return errors.New("run this on the desktop")
	}
	dir, err := os.MkdirTemp(runtime, "openai-auth-")
	if err != nil {
		return errors.New("could not prepare private sign-in")
	}
	defer os.RemoveAll(dir)

	fmt.Println("Sign in to", payer, "in the private window. Close it to cancel.")
	fresh, err := login(ctx, dir, payer)
	if err != nil {
		return err
	}
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return errors.New("cannot locate OpenCode data")
		}
		data = filepath.Join(home, ".local", "share")
	}
	if !filepath.IsAbs(data) {
		return errors.New("expected an absolute OpenCode data directory")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	store, err := standalone(ctx, dir, "XDG_DATA_HOME="+data)
	if err != nil {
		return err
	}
	defer store.close()
	connections, err := store.connections(ctx)
	if err != nil {
		return err
	}
	if err := store.verify(ctx, connections, payer, fresh.account); err != nil {
		return err
	}
	activate := len(connections) == 0 || connections[0].payer() == payer
	id, err := store.create(ctx, fresh.value, payer, activate)
	if err != nil {
		return err
	}
	after, err := store.connections(ctx)
	if err != nil || len(after) != len(connections)+1 {
		return errors.New("could not confirm the saved sign-in")
	}
	active := id
	if !activate {
		active = connections[0].ID
	}
	if after[0].ID != active || !slices.ContainsFunc(after, func(c connection) bool {
		return c.ID == id && c.Label == payer && c.Method == "oauth"
	}) {
		return errors.New("could not confirm the OpenAI selection")
	}
	return nil
}

type signIn struct {
	account string
	value   json.RawMessage
}

func login(ctx context.Context, dir, payer string) (signIn, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	private, err := standalone(ctx, dir, "OPENCODE_DB=:memory:")
	if err != nil {
		return signIn{}, err
	}
	window := exec.CommandContext(ctx, "kitty", "--config", "NONE", "--class", "opencode-terminal",
		"--title", payer+" sign-in", "-o", "allow_remote_control=no", "-o", "listen_on=none",
		"-e", "bash", "-c", `opencode --server "$1" auth login --method chatgpt-headless openai </dev/null && : > "$HOME/approved"`, "login", private.url)
	window.Dir = dir
	window.Env = append(private.cmd.Env, "XDG_RUNTIME_DIR="+os.Getenv("XDG_RUNTIME_DIR"),
		"WAYLAND_DISPLAY="+os.Getenv("WAYLAND_DISPLAY"), "DISPLAY="+os.Getenv("DISPLAY"), "XAUTHORITY="+os.Getenv("XAUTHORITY"))
	window.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	defer private.close()
	if window.Run() != nil {
		return signIn{}, errors.New("private sign-in window closed or unavailable")
	}
	if _, err := os.Stat(filepath.Join(dir, "approved")); err != nil {
		return signIn{}, errors.New("sign-in canceled or incomplete")
	}
	var entries []struct {
		IntegrationID string
		Value         json.RawMessage
	}
	if private.read(ctx, &entries, "auth", "export", "openai") != nil || len(entries) != 1 || entries[0].IntegrationID != "openai" {
		return signIn{}, errors.New("could not confirm the new OpenAI sign-in")
	}
	var value struct {
		Type, MethodID, Access, Refresh string
		Expires                         int64
		Metadata                        struct{ AccountID string }
	}
	if json.Unmarshal(entries[0].Value, &value) != nil || value.Type != "oauth" || value.MethodID != "chatgpt-headless" ||
		value.Access == "" || value.Refresh == "" || value.Expires <= time.Now().UnixMilli() || strings.TrimSpace(value.Metadata.AccountID) == "" {
		return signIn{}, errors.New("could not verify the new ChatGPT account")
	}
	return signIn{value.Metadata.AccountID, entries[0].Value}, nil
}

type connection struct {
	ID, Label, Method, Type string
}

func (c connection) payer() string {
	if c.Label == trend {
		return trend
	}
	return cogikyo
}

func (s *server) connections(ctx context.Context) ([]connection, error) {
	var integrations []struct {
		ID          string
		Connections []connection
	}
	if s.read(ctx, &integrations, "auth", "list", "--format", "json") != nil || integrations == nil {
		return nil, errors.New("could not list OpenCode connections")
	}
	for _, integration := range integrations {
		if integration.ID != "openai" {
			continue
		}
		for _, c := range integration.Connections {
			if c.Type != "credential" || c.Method != "oauth" || c.ID == "" {
				return nil, errors.New("expected only ChatGPT sign-ins for OpenAI")
			}
		}
		return integration.Connections, nil
	}
	return nil, nil
}

func (s *server) verify(ctx context.Context, connections []connection, payer, account string) error {
	if len(connections) == 0 {
		if payer == trend {
			return errors.New("sign in to Cogikyo first to keep it active")
		}
		return nil
	}
	var provider struct {
		Data struct {
			Headers map[string]string
		}
	}
	if s.read(ctx, &provider, "api", "get", "/api/provider/openai") != nil {
		return errors.New("could not check the active ChatGPT account")
	}
	active := provider.Data.Headers["chatgpt-account-id"]
	if active == "" {
		return errors.New("OpenCode could not identify the active ChatGPT account")
	}
	wrong := errors.New("wrong ChatGPT account for " + payer)
	if connections[0].payer() == payer {
		if account != active {
			return wrong
		}
		return nil
	}
	if account == active {
		return wrong
	}
	if !slices.ContainsFunc(connections, func(c connection) bool { return c.payer() == payer }) {
		return nil
	}
	root, err := os.UserCacheDir()
	if err != nil {
		return errors.New("cannot locate OpenCode usage cache")
	}
	file := "openai.json"
	if payer == trend {
		file = "openai-trend.json"
	}
	data, err := os.ReadFile(filepath.Join(root, "opencode", "usage-sidebar", file))
	var cache struct{ Account string }
	if err != nil || json.Unmarshal(data, &cache) != nil || cache.Account == "" {
		return errors.New("cannot verify the previous account; refresh " + payer + " in the usage sidebar")
	}
	if cache.Account != account {
		return wrong
	}
	return nil
}
