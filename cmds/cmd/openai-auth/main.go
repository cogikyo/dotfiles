package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	cogikyo       = "OpenAI [Cogikyo]"
	trend         = "OpenAI [Trend]"
	browserMethod = "chatgpt-browser"
)

var (
	payers          = map[string]string{"trend": trend, "cogikyo": cogikyo}
	errWrongAccount = errors.New("wrong ChatGPT account")
)

func wrongAccount(payer string) error {
	return fmt.Errorf("%w for %s", errWrongAccount, payer)
}

func main() {
	args := os.Args[1:]
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	paste := false
	var err error
	switch {
	case len(args) > 0 && args[0] == "label":
		err = label(ctx, args[1:])
	case len(args) == 1 && payers[args[0]] != "":
		payer := payers[args[0]]
		err = run(ctx, payer)
		if err == nil {
			fmt.Println(payer, "signed in.")
		}
	case len(args) == 2 && payers[args[0]] != "" && args[1] == "--paste":
		paste = true
		err = runPaste(ctx, payers[args[0]])
	default:
		fmt.Fprintln(os.Stderr, "usage: openai-auth trend|cogikyo [--paste]")
		fmt.Fprintln(os.Stderr, "       "+labelUsage)
		os.Exit(2)
	}
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "openai-auth:", err)
		if paste && errors.Is(err, errWrongAccount) {
			os.Exit(3)
		}
		os.Exit(1)
	}
}

func run(ctx context.Context, payer string) error {
	if os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("DISPLAY") == "" {
		return errors.New("run this on the desktop")
	}
	dir, err := privateDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	fmt.Println("Sign in to", payer, "in Firefox. Press Ctrl+C here to cancel.")
	fresh, err := login(ctx, dir)
	if err != nil {
		return err
	}
	defer clear(fresh.value)
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	store, err := openStore(ctx, dir)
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

func login(ctx context.Context, dir string) (signIn, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	private, err := standalone(ctx, dir, "OPENCODE_DB=:memory:")
	if err != nil {
		return signIn{}, err
	}
	defer private.close()

	cmd := private.command(ctx, "auth", "login", "--method", browserMethod, "openai")
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return signIn{}, errors.New("could not start ChatGPT sign-in")
	}
	link := regexp.MustCompile(`https://auth\.openai\.com/oauth/authorize\?[^[:space:][:cntrl:]]+`)
	lines := bufio.NewScanner(out)
	opened := false
	for lines.Scan() {
		url := link.FindString(lines.Text())
		if opened || url == "" {
			continue
		}
		if exec.CommandContext(ctx, "hyprd", "browser", "open", url).Run() != nil {
			cancel()
			cmd.Wait()
			return signIn{}, errors.New("could not open Firefox")
		}
		opened = true
	}
	if lines.Err() != nil {
		cancel()
	}
	if cmd.Wait() != nil || lines.Err() != nil || !opened {
		return signIn{}, errors.New("sign-in canceled or incomplete")
	}
	return exportSignIn(ctx, private)
}

func exportSignIn(ctx context.Context, private *server) (signIn, error) {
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
	if json.Unmarshal(entries[0].Value, &value) != nil || value.Type != "oauth" || value.MethodID != browserMethod ||
		value.Access == "" || value.Refresh == "" || value.Expires <= time.Now().UnixMilli() ||
		strings.TrimSpace(value.Metadata.AccountID) == "" {
		clear(entries[0].Value)
		return signIn{}, errors.New("could not verify the new ChatGPT account")
	}
	return signIn{strings.TrimSpace(value.Metadata.AccountID), entries[0].Value}, nil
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

func (s *server) activeAccount(ctx context.Context) (string, error) {
	var provider struct {
		Data struct {
			Headers map[string]string
		}
	}
	if s.read(ctx, &provider, "api", "get", "/api/provider/openai") != nil {
		return "", errors.New("could not check the active ChatGPT account")
	}
	active := strings.TrimSpace(provider.Data.Headers["chatgpt-account-id"])
	if active == "" {
		return "", errors.New("OpenCode could not identify the active ChatGPT account")
	}
	return active, nil
}

func cachedAccount(payer string) (string, error) {
	root, err := os.UserCacheDir()
	if err != nil {
		return "", errors.New("cannot locate OpenCode usage cache")
	}
	file := "openai.json"
	if payer == trend {
		file = "openai-trend.json"
	}
	data, err := os.ReadFile(filepath.Join(root, "opencode", "usage-sidebar", file))
	var cache struct{ Account string }
	if err != nil || json.Unmarshal(data, &cache) != nil {
		return "", errors.New("cannot verify the previous account; refresh " + payer + " in the usage sidebar")
	}
	account := strings.TrimSpace(cache.Account)
	if account == "" {
		return "", errors.New("cannot verify the previous account; refresh " + payer + " in the usage sidebar")
	}
	return account, nil
}

func (s *server) verify(ctx context.Context, connections []connection, payer, account string) error {
	if len(connections) == 0 {
		if payer == trend {
			return errors.New("sign in to Cogikyo first to keep it active")
		}
		return nil
	}
	active, err := s.activeAccount(ctx)
	if err != nil {
		return err
	}
	wrong := wrongAccount(payer)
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
	cached, err := cachedAccount(payer)
	if err != nil {
		return err
	}
	if cached != account {
		return wrong
	}
	return nil
}
