package packages

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"dotfiles/cmds/internal/dctl/execx"
	"dotfiles/cmds/internal/dctl/setup"
	"dotfiles/cmds/internal/machine"
)

func Read(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	names, err := Parse(f)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return names, nil
}

func Parse(r io.Reader) ([]string, error) {
	var names []string
	s := bufio.NewScanner(r)
	for n := 1; s.Scan(); n++ {
		line, _, _ := strings.Cut(s.Text(), "#")
		fields := strings.Fields(line)
		if len(fields) > 1 {
			return nil, fmt.Errorf("line %d: %q: one package per line", n, strings.TrimSpace(line))
		}
		names = append(names, fields...)
	}
	return unique(names), s.Err()
}

type Lists struct {
	Base, AUR, Extra, Cogikyo, Local []string
	Vendor                           map[string][]string
}

var Vendors = []string{machine.AMD, machine.Intel}

func Load(dir string) (Lists, error) {
	base, berr := Read(filepath.Join(dir, "base.lst"))
	aur, aerr := Read(filepath.Join(dir, "aur.lst"))
	extra, eerr := Read(filepath.Join(dir, "extra.lst"))
	cogikyo, cerr := Read(filepath.Join(dir, "cogikyo.lst"))
	l := Lists{Base: base, AUR: aur, Extra: extra, Cogikyo: cogikyo, Vendor: map[string][]string{}}
	entries, err := os.ReadDir(dir)
	errs := []error{berr, aerr, eerr, cerr, err}
	for _, v := range Vendors {
		names, err := Read(filepath.Join(dir, v+".lst"))
		l.Vendor[v] = names
		errs = append(errs, err)
	}
	for _, e := range entries {
		_, err := os.Lstat(filepath.Join(dir, e.Name(), "PKGBUILD"))
		switch {
		case err == nil:
			l.Local = append(l.Local, e.Name())
		case !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR):
			errs = append(errs, err)
		}
	}
	return l, errors.Join(errs...)
}

// Payload includes all vendor sets, but excludes Extra and Cogikyo.
func (l Lists) Payload() []string {
	return l.Targets().Select(Vendors)
}

func (l Lists) Official(vendors []string) []string {
	names := slices.Clone(l.Base)
	for _, v := range vendors {
		names = append(names, l.Vendor[v]...)
	}
	return unique(names)
}

func (l Lists) Apps(p machine.Profile) []string {
	if p.Cogikyo {
		return unique(slices.Concat(l.Extra, l.Cogikyo))
	}
	return l.Extra
}

// Offline lists the local recipes the ISO ships, excluding Extra and Cogikyo.
func (l Lists) Offline() []string {
	return slices.DeleteFunc(l.Recipes(machine.Profile{}), func(name string) bool { return slices.Contains(l.Extra, name) })
}

func (l Lists) Recipes(p machine.Profile) []string {
	if p.Cogikyo {
		return l.Local
	}
	return slices.DeleteFunc(slices.Clone(l.Local), func(name string) bool { return slices.Contains(l.Cogikyo, name) })
}

func (l Lists) split(names []string) (local, other []string) {
	for _, name := range names {
		if slices.Contains(l.Local, name) {
			local = append(local, name)
		} else {
			other = append(other, name)
		}
	}
	return local, other
}

var record = machine.Path

func profile() (machine.Profile, error) {
	return machine.Read(record)
}

func unique(names []string) []string {
	out := slices.Clone(names)
	slices.Sort(out)
	return slices.Compact(out)
}

func Upgrade(noconfirm bool, names ...string) []string {
	args := []string{"-Syu"}
	if noconfirm {
		args = append(args, "--noconfirm")
	}
	if len(names) > 0 {
		args = append(append(args, "--needed"), names...)
	}
	return args
}

func Stage(dir string, run execx.Runner) setup.Stage {
	return setup.Stage{Name: "packages", Root: true, Items: []setup.Item{{
		Name: "packages-installed",
		Check: func(ctx context.Context) error {
			official, other, err := missing(ctx, dir, run)
			if err != nil {
				return err
			}
			if len(official)+len(other) == 0 {
				return nil
			}
			return fmt.Errorf("missing packages — official (%d): %s; AUR or local (%d): %s",
				len(official), strings.Join(official, " "), len(other), strings.Join(other, " "))
		},
		Fix: func(ctx context.Context) error {
			official, other, err := missing(ctx, dir, run)
			if err != nil {
				return err
			}
			if len(official) > 0 {
				if err := run.Run(ctx, "", "pacman", Upgrade(true, official...)...); err != nil {
					return err
				}
			}
			if len(other) > 0 {
				return setup.Manual("missing AUR or local packages: %s; install AUR packages with yay -S <name>; build local packages with makepkg -si in packages/<name>", strings.Join(other, " "))
			}
			return nil
		},
	}}}
}

func missing(ctx context.Context, dir string, run execx.Runner) (official, other []string, err error) {
	l, err := Load(dir)
	if err != nil {
		return nil, nil, err
	}
	p, err := profile()
	if err != nil {
		return nil, nil, err
	}
	have, err := installed(ctx, run)
	if err != nil {
		return nil, nil, err
	}
	return absent(l.Official(p.Vendors()), have), absent(unique(slices.Concat(l.AUR, l.Offline())), have), nil
}

var coreDB = "/var/lib/pacman/sync/core.db"

func synced() error {
	_, err := os.Stat(coreDB)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("pacman sync database missing: %s; run `dctl update pacman`", coreDB)
	}
	return err
}

func installed(ctx context.Context, run execx.Runner) (map[string]bool, error) {
	out, err := run.Output(ctx, "", "pacman", "-Qq")
	if err != nil {
		return nil, fmt.Errorf("pacman -Qq: %w", err)
	}
	return set(strings.FieldsSeq(out)), nil
}

func set(names iter.Seq[string]) map[string]bool {
	out := map[string]bool{}
	for name := range names {
		out[name] = true
	}
	return out
}

func absent(names []string, have map[string]bool) []string {
	var out []string
	for _, name := range names {
		if !have[name] {
			out = append(out, name)
		}
	}
	return out
}
