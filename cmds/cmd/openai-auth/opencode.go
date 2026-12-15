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

func (s *server) write(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, s.url+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth("opencode", s.password)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return client.Do(req)
}

func (s *server) rename(ctx context.Context, id, label string) error {
	failed := errors.New("could not confirm the label update; rerun to review remaining changes")
	body, err := json.Marshal(map[string]string{"label": label})
	if err != nil {
		return failed
	}
	resp, err := s.write(ctx, http.MethodPatch, "/api/credential/"+url.PathEscape(id), body)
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
	resp, err := s.write(ctx, http.MethodPost, "/api/credential", body)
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
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&created) != nil ||
		created.Data.ID == "" || created.Data.Active != activate {
		return "", failed
	}
	return created.Data.ID, nil
}
