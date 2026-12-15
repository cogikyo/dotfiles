package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const maxCallbackBytes = 16 * 1024

type pasteTarget struct {
	connections     []connection
	activeAccount   string
	expectedAccount string
	activate        bool
}

func runPaste(ctx context.Context, payer string) error {
	dir, err := privateDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	before, err := preflightPaste(ctx, dir, payer)
	if err != nil {
		return err
	}
	fresh, err := loginPaste(ctx, dir)
	if err != nil {
		return err
	}
	defer clear(fresh.value)

	return savePaste(ctx, dir, payer, before, fresh)
}

func preflightPaste(ctx context.Context, dir, payer string) (pasteTarget, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	store, err := openStore(ctx, dir)
	if err != nil {
		return pasteTarget{}, err
	}
	defer store.close()
	return store.pasteTarget(ctx, payer)
}

func savePaste(ctx context.Context, dir, payer string, before pasteTarget, fresh signIn) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	store, err := openStore(ctx, dir)
	if err != nil {
		return err
	}
	defer store.close()

	current, err := store.pasteTarget(ctx, payer)
	if err != nil {
		return err
	}
	if !slices.Equal(current.connections, before.connections) ||
		current.activeAccount != before.activeAccount ||
		current.expectedAccount != before.expectedAccount ||
		current.activate != before.activate {
		return errors.New("OpenAI account or selection changed; retry reconnect")
	}
	if fresh.account != current.expectedAccount {
		return wrongAccount(payer)
	}

	id, err := store.create(ctx, fresh.value, payer, current.activate)
	if err != nil {
		return err
	}
	after, err := store.connections(ctx)
	if err != nil || len(after) != len(current.connections)+1 {
		return errors.New("could not confirm the saved sign-in")
	}
	active := id
	if !current.activate {
		active = current.connections[0].ID
	}
	added := connection{ID: id, Label: payer, Method: "oauth", Type: "credential"}
	if after[0].ID != active || !slices.Contains(after, added) {
		return errors.New("could not confirm the OpenAI selection")
	}
	for _, existing := range current.connections {
		if !slices.Contains(after, existing) {
			return errors.New("could not confirm existing OpenAI sign-ins")
		}
	}
	return nil
}

func (s *server) pasteTarget(ctx context.Context, payer string) (pasteTarget, error) {
	connections, err := s.connections(ctx)
	if err != nil {
		return pasteTarget{}, err
	}
	if len(connections) == 0 {
		return pasteTarget{}, errors.New("no existing OpenAI sign-in to reconnect")
	}
	seen := make(map[string]bool, len(connections))
	hasPayer := false
	for _, c := range connections {
		if seen[c.ID] {
			return pasteTarget{}, errors.New("duplicate OpenAI connection")
		}
		seen[c.ID] = true
		if c.Label == payer {
			hasPayer = true
		}
	}
	if !hasPayer {
		return pasteTarget{}, errors.New("no existing " + payer + " sign-in to reconnect")
	}
	activeAccount, err := s.activeAccount(ctx)
	if err != nil {
		return pasteTarget{}, err
	}
	activate := connections[0].Label == payer
	expectedAccount := activeAccount
	if !activate {
		expectedAccount, err = cachedAccount(payer)
		if err != nil {
			return pasteTarget{}, err
		}
		if expectedAccount == activeAccount {
			return pasteTarget{}, errors.New("cannot distinguish " + payer + " from the active ChatGPT account")
		}
	}
	return pasteTarget{
		connections:     connections,
		activeAccount:   activeAccount,
		expectedAccount: expectedAccount,
		activate:        activate,
	}, nil
}

func loginPaste(ctx context.Context, dir string) (signIn, error) {
	loginCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	private, err := standalone(loginCtx, dir, "OPENCODE_DB=:memory:")
	if err != nil {
		return signIn{}, err
	}
	defer private.close()

	readyCtx, readyCancel := context.WithTimeout(loginCtx, 30*time.Second)
	err = private.waitOAuthMethod(readyCtx, browserMethod)
	readyCancel()
	if err != nil {
		return signIn{}, err
	}

	startCtx, startCancel := context.WithTimeout(loginCtx, 30*time.Second)
	attempt, err := private.startOAuth(startCtx, browserMethod)
	startCancel()
	if err != nil {
		return signIn{}, err
	}
	completed := false
	defer func() {
		if !completed {
			cancelCtx, cancelTimeout := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelTimeout()
			private.cancelOAuth(cancelCtx, attempt.id)
		}
	}()

	waitCtx := loginCtx
	var waitCancel context.CancelFunc
	if attempt.expires > 0 {
		waitCtx, waitCancel = context.WithDeadline(loginCtx, time.UnixMilli(attempt.expires))
		defer waitCancel()
	}

	if _, err := fmt.Fprintln(os.Stdout, attempt.url); err != nil {
		return signIn{}, errors.New("could not write sign-in link")
	}

	if err := waitForPasteOrCallback(waitCtx, private, attempt, os.Stdin); err != nil {
		return signIn{}, err
	}
	completed = true

	exportCtx, exportCancel := context.WithTimeout(loginCtx, 30*time.Second)
	defer exportCancel()
	return exportSignIn(exportCtx, private)
}

type callbackRead struct {
	data []byte
	err  error
}

func waitForPasteOrCallback(ctx context.Context, private *server, attempt oauthAttempt, stdin io.Reader) error {
	pollCtx, cancelPoll := context.WithCancel(ctx)
	statusCh := make(chan error, 1)
	go func() {
		statusCh <- waitOAuthComplete(pollCtx, private, attempt.id)
	}()
	pollDone := false
	defer func() {
		cancelPoll()
		if !pollDone {
			<-statusCh
		}
	}()

	pasteCh := startCallbackRead(stdin)
	select {
	case err := <-statusCh:
		pollDone = true
		return err
	case res := <-pasteCh:
		defer clear(res.data)
		select {
		case err := <-statusCh:
			pollDone = true
			return err
		default:
		}
		callback, err := parseCallbackInput(res)
		if err != nil {
			return err
		}
		if err := validateCallback(callback, attempt.redirect, attempt.state); err != nil {
			return err
		}
		submitCtx, submitCancel := context.WithTimeout(ctx, 30*time.Second)
		err = private.completeOAuth(submitCtx, attempt.id, callback)
		submitCancel()
		if err != nil {
			select {
			case statusErr := <-statusCh:
				pollDone = true
				return statusErr
			default:
				return err
			}
		}
		settleTimer := time.NewTimer(60 * time.Second)
		defer settleTimer.Stop()
		select {
		case err := <-statusCh:
			pollDone = true
			return err
		case <-settleTimer.C:
			return errors.New("ChatGPT sign-in timed out")
		}
	}
}

func waitOAuthComplete(ctx context.Context, private *server, attemptID string) error {
	const pollInterval = 200 * time.Millisecond
	for {
		status, err := private.oauthStatus(ctx, attemptID)
		if err != nil {
			if ctx.Err() != nil {
				return errors.New("sign-in canceled or timed out")
			}
			return err
		}
		switch status {
		case "complete":
			return nil
		case "pending":
			timer := time.NewTimer(pollInterval)
			select {
			case <-ctx.Done():
				timer.Stop()
				return errors.New("sign-in canceled or timed out")
			case <-timer.C:
			}
		case "expired":
			return errors.New("ChatGPT sign-in expired")
		case "failed":
			return errors.New("ChatGPT sign-in failed")
		default:
			return errors.New("could not confirm ChatGPT sign-in")
		}
	}
}

func startCallbackRead(r io.Reader) <-chan callbackRead {
	done := make(chan callbackRead, 1)
	go func() {
		br := bufio.NewReaderSize(io.LimitReader(r, maxCallbackBytes+1), 4096)
		data, err := br.ReadBytes('\n')
		done <- callbackRead{data, err}
	}()
	return done
}

func parseCallbackInput(res callbackRead) (string, error) {
	if res.err != nil && !errors.Is(res.err, io.EOF) {
		return "", errors.New("could not read callback URL")
	}
	if len(res.data) > maxCallbackBytes {
		return "", errors.New("callback URL is too long")
	}
	line := strings.TrimSpace(string(res.data))
	if line == "" {
		return "", errors.New("sign-in canceled or incomplete")
	}
	if strings.IndexFunc(line, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) != -1 {
		return "", errors.New("invalid callback URL")
	}
	return line, nil
}

func parseAuthorizeURL(raw string) (*url.URL, string, error) {
	if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) != -1 {
		return nil, "", errors.New("unexpected OpenAI sign-in URL")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host != "auth.openai.com" || u.Path != "/oauth/authorize" ||
		u.User != nil || u.Fragment != "" {
		return nil, "", errors.New("unexpected OpenAI sign-in URL")
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || len(q["state"]) != 1 || q.Get("state") == "" || len(q["redirect_uri"]) != 1 {
		return nil, "", errors.New("unexpected OpenAI sign-in URL")
	}
	redirect, err := url.Parse(q.Get("redirect_uri"))
	if err != nil || redirect.Scheme != "http" || redirect.Hostname() != "localhost" ||
		redirect.Path != "/auth/callback" || redirect.User != nil || redirect.RawQuery != "" || redirect.Fragment != "" {
		return nil, "", errors.New("unexpected OpenAI callback URL")
	}
	port, err := strconv.Atoi(redirect.Port())
	if err != nil || port < 1 || port > 65535 {
		return nil, "", errors.New("unexpected OpenAI callback URL")
	}
	return redirect, q.Get("state"), nil
}

func validateCallback(raw string, expected *url.URL, expectedState string) error {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || !strings.EqualFold(u.Scheme, expected.Scheme) ||
		!strings.EqualFold(u.Host, expected.Host) || u.Path != expected.Path {
		return errors.New("callback URL does not match the expected sign-in address")
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return errors.New("invalid callback URL")
	}
	if q.Get("error") != "" || q.Get("error_description") != "" {
		return errors.New("ChatGPT sign-in was canceled or denied")
	}
	if len(q["state"]) != 1 || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(expectedState)) != 1 {
		return errors.New("callback URL does not match this sign-in")
	}
	if len(q["code"]) != 1 || strings.TrimSpace(q.Get("code")) == "" {
		return errors.New("callback URL is missing the authorization code")
	}
	return nil
}
