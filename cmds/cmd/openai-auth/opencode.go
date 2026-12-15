package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"time"
)

type server struct {
	cmd      *exec.Cmd
	lease    io.WriteCloser
	url      string
	password string
}

func privateDir() (string, error) {
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if !filepath.IsAbs(runtime) {
		return "", errors.New("expected an absolute runtime directory")
	}
	dir, err := os.MkdirTemp(runtime, "openai-auth-")
	if err != nil {
		return "", errors.New("could not prepare private OpenCode directory")
	}
	return dir, nil
}

func openStore(ctx context.Context, dir string) (*server, error) {
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, errors.New("cannot locate OpenCode data")
		}
		data = filepath.Join(home, ".local", "share")
	}
	if !filepath.IsAbs(data) {
		return nil, errors.New("expected an absolute OpenCode data directory")
	}
	return standalone(ctx, dir, "XDG_DATA_HOME="+data)
}

func standalone(ctx context.Context, dir, storage string) (*server, error) {
	failed := errors.New("could not start private OpenCode")
	password := rand.Text()
	cmd := exec.CommandContext(ctx, "opencode", "serve", "--stdio", "--port", "0")
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "TMPDIR=" + dir,
		"OPENCODE_PASSWORD=" + password, "OPENCODE_LOG_LEVEL=ERROR",
		"OPENCODE_DISABLE_MODELS_FETCH=1", "OPENCODE_CONFIG_PROJECT_DISABLE=1", storage,
	}
	lease, err := cmd.StdinPipe()
	if err != nil {
		return nil, failed
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, failed
	}
	s := &server{cmd: cmd, lease: lease, password: password}
	var ready struct{ URL string }
	if json.NewDecoder(out).Decode(&ready) != nil || !regexp.MustCompile(`^http://127\.0\.0\.1:\d+$`).MatchString(ready.URL) {
		s.close()
		return nil, failed
	}
	s.url = ready.URL
	return s, nil
}

func (s *server) close() {
	s.lease.Close()
	s.cmd.Wait()
}

func (s *server) command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "opencode", append([]string{"--server", s.url}, args...)...)
	cmd.Dir, cmd.Env = s.cmd.Dir, s.cmd.Env
	return cmd
}

func (s *server) read(ctx context.Context, result any, args ...string) error {
	out, err := s.command(ctx, args...).Output()
	if err != nil {
		return err
	}
	defer clear(out)
	return json.Unmarshal(out, result)
}

func (s *server) do(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	var payload io.Reader = http.NoBody
	if body != nil {
		payload = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.url+path, payload)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth("opencode", s.password)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return client.Do(req)
}

func (s *server) rename(ctx context.Context, id, label string) error {
	failed := errors.New("could not confirm the label update; rerun to review remaining changes")
	body, err := json.Marshal(map[string]string{"label": label})
	if err != nil {
		return failed
	}
	resp, err := s.do(ctx, http.MethodPatch, "/api/credential/"+url.PathEscape(id), body)
	if err != nil {
		return failed
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return failed
	}
	return nil
}

func (s *server) create(ctx context.Context, value json.RawMessage, label string, activate bool) (string, error) {
	failed := errors.New("could not confirm saving the new OpenAI sign-in")
	body, err := json.Marshal(map[string]any{"integrationID": "openai", "label": label, "value": value, "activate": activate})
	if err != nil {
		return "", failed
	}
	defer clear(body)
	resp, err := s.do(ctx, http.MethodPost, "/api/credential", body)
	if err != nil {
		return "", failed
	}
	defer resp.Body.Close()
	var created struct {
		Data struct {
			ID     string
			Active bool
		}
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&created) != nil ||
		created.Data.ID == "" || created.Data.Active != activate {
		return "", failed
	}
	return created.Data.ID, nil
}

type oauthAttempt struct {
	id       string
	url      string
	redirect *url.URL
	state    string
	expires  int64
}

func (s *server) waitOAuthMethod(ctx context.Context, method string) error {
	const pollInterval = 50 * time.Millisecond
	for {
		if s.hasOAuthMethod(ctx, method) {
			return nil
		}
		timer := time.NewTimer(pollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.New("could not start ChatGPT sign-in")
		case <-timer.C:
		}
	}
}

func (s *server) hasOAuthMethod(ctx context.Context, method string) bool {
	resp, err := s.do(ctx, http.MethodGet, "/api/integration/openai", nil)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var integration struct {
		Data struct {
			ID      string
			Methods []struct {
				ID   string
				Type string
			}
		}
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&integration) != nil || integration.Data.ID != "openai" {
		return false
	}
	return slices.ContainsFunc(integration.Data.Methods, func(m struct {
		ID   string
		Type string
	}) bool {
		return m.Type == "oauth" && m.ID == method
	})
}

func (s *server) startOAuth(ctx context.Context, method string) (oauthAttempt, error) {
	failed := errors.New("could not start ChatGPT sign-in")
	body, err := json.Marshal(map[string]string{"methodID": method})
	if err != nil {
		return oauthAttempt{}, failed
	}
	resp, err := s.do(ctx, http.MethodPost, "/api/integration/openai/connect/oauth", body)
	if err != nil {
		return oauthAttempt{}, failed
	}
	defer resp.Body.Close()
	var started struct {
		Data struct {
			AttemptID string
			URL       string
			Mode      string
			Paste     bool
			Time      struct {
				Expires int64
			}
		}
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&started) != nil ||
		started.Data.AttemptID == "" || started.Data.Mode != "auto" || !started.Data.Paste ||
		(started.Data.Time.Expires > 0 && started.Data.Time.Expires <= time.Now().UnixMilli()) {
		return oauthAttempt{}, failed
	}
	redirect, state, err := parseAuthorizeURL(started.Data.URL)
	if err != nil {
		return oauthAttempt{}, err
	}
	return oauthAttempt{
		id:       started.Data.AttemptID,
		url:      started.Data.URL,
		redirect: redirect,
		state:    state,
		expires:  started.Data.Time.Expires,
	}, nil
}

func (s *server) completeOAuth(ctx context.Context, attemptID, callback string) error {
	failed := errors.New("could not submit sign-in callback")
	body, err := json.Marshal(map[string]string{"code": callback})
	if err != nil {
		return failed
	}
	defer clear(body)
	resp, err := s.do(ctx, http.MethodPost, "/api/integration/openai/connect/oauth/"+url.PathEscape(attemptID)+"/complete", body)
	if err != nil {
		return failed
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return failed
	}
	return nil
}

func (s *server) oauthStatus(ctx context.Context, attemptID string) (string, error) {
	failed := errors.New("could not confirm ChatGPT sign-in")
	resp, err := s.do(ctx, http.MethodGet, "/api/integration/openai/connect/oauth/"+url.PathEscape(attemptID), nil)
	if err != nil {
		return "", failed
	}
	defer resp.Body.Close()
	var status struct {
		Data struct {
			Status string
		}
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&status) != nil || status.Data.Status == "" {
		return "", failed
	}
	return status.Data.Status, nil
}

func (s *server) cancelOAuth(ctx context.Context, attemptID string) {
	resp, err := s.do(ctx, http.MethodDelete, "/api/integration/openai/connect/oauth/"+url.PathEscape(attemptID), nil)
	if err != nil {
		return
	}
	resp.Body.Close()
}
