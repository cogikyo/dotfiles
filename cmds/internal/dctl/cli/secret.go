package cli

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"unicode/utf8"

	"dotfiles/cmds/internal/dctl/keyring"
	"dotfiles/cmds/internal/ui"

	"golang.org/x/term"
)

type SecretCmd struct {
	Set secretSet `cmd:"" help:"Enter a secret twice or pipe one value to stdin."`
	Get secretGet `cmd:"" help:"Write a secret to stdout without a newline."`
}

type secretSet struct {
	Name string `arg:"" help:"Keyring entry, such as opencode-console."`
}

func (c secretSet) Run(ctx context.Context, u *ui.UI) error {
	entry, err := keyring.Open(c.Name)
	if err != nil {
		return err
	}
	value, err := readSecret(u, entry)
	if err != nil {
		return err
	}
	if err := entry.Store(ctx, value); err != nil {
		return err
	}
	n := utf8.RuneCountInString(value)
	if u.JSON() {
		return u.Emit(map[string]any{"name": c.Name, "characters": n})
	}
	u.OK("saved %s (%d characters)", c.Name, n)
	return nil
}

func readSecret(u *ui.UI, entry keyring.Entry) (string, error) {
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		const limit = 64 << 10
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, limit+1))
		if err != nil {
			return "", err
		}
		if len(raw) > limit {
			return "", errors.New("input exceeds 64 KiB; nothing saved")
		}
		return entry.Parse(string(raw))
	}

	u.Info("%s", entry.Help)
	first, err := u.CountedSecret("Value")
	if err != nil {
		return "", err
	}
	value, err := entry.Parse(first)
	if err != nil {
		return "", err
	}
	again, err := u.CountedSecret("Confirm value")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(again) != value {
		return "", errors.New("the two entries differ; nothing saved")
	}
	return value, nil
}

type secretGet struct {
	Name string `arg:"" help:"Keyring entry, such as opencode-console."`
	Show bool   `help:"Allow the secret to appear in terminal scrollback."`
}

func (c secretGet) Run(ctx context.Context) error {
	entry, err := keyring.Open(c.Name)
	if err != nil {
		return err
	}
	if !c.Show && term.IsTerminal(int(os.Stdout.Fd())) {
		return errors.New("refusing to print a secret to a terminal; pipe it to a program or pass --show")
	}
	value, err := entry.Read(ctx)
	if err != nil {
		return err
	}
	_, err = os.Stdout.WriteString(value)
	return err
}
