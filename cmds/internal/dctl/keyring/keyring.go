package keyring

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
)

type Entry struct {
	name   string
	Help   string
	format *regexp.Regexp
}

var catalog = []Entry{
	{
		name:   "opencode-console",
		Help:   "OpenCode Console service-account key (Collab)",
		format: regexp.MustCompile(`^oc_sk_[A-Za-z0-9_-]+$`),
	},
}

func Open(name string) (Entry, error) {
	if os.Geteuid() == 0 {
		return Entry{}, errors.New("run dctl secret as your user, not root")
	}
	var names []string
	for _, entry := range catalog {
		if entry.name != name {
			names = append(names, entry.name)
			continue
		}
		if _, err := exec.LookPath("secret-tool"); err != nil {
			return Entry{}, errors.New("dctl secret needs secret-tool from libsecret")
		}
		return entry, nil
	}
	return Entry{}, fmt.Errorf("unknown keyring entry; expected one of: %s", strings.Join(names, ", "))
}

func (e Entry) Parse(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", errors.New("no value entered; nothing saved")
	}
	if !e.format.MatchString(value) {
		return "", fmt.Errorf("invalid format for %s; nothing saved", e.name)
	}
	return value, nil
}

func (e Entry) command(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "secret-tool", append(args, "service", "dctl", "secret", e.name)...)
}

func (e Entry) Store(ctx context.Context, value string) error {
	cmd := e.command(ctx, "store", "--label=dctl "+e.name)
	cmd.Stdin = strings.NewReader(value)
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("secret-tool store %s: %w", e.name, err)
	}
	return nil
}

func (e Entry) Read(ctx context.Context) (string, error) {
	out, err := e.command(ctx, "lookup").Output()
	if err != nil {
		exit, ok := errors.AsType[*exec.ExitError](err)
		if !ok || exit.ExitCode() != 1 || len(out) != 0 || len(exit.Stderr) != 0 {
			return "", fmt.Errorf("secret-tool lookup %s: %v", e.name, err)
		}
	}
	value := strings.TrimSuffix(string(out), "\n")
	if value == "" {
		return "", fmt.Errorf("no %s in your keyring; run dctl secret set %s", e.name, e.name)
	}
	if !e.format.MatchString(value) {
		return "", fmt.Errorf("invalid format for %s in your keyring", e.name)
	}
	return value, nil
}
