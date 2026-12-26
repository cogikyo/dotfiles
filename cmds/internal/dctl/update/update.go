package update

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"dotfiles/cmds/internal/dctl/execx"
	"dotfiles/cmds/internal/dctl/packages"
	"dotfiles/cmds/internal/dctl/paths"
	"dotfiles/cmds/internal/dctl/repos"
	"dotfiles/cmds/internal/ui"
)

type Step struct {
	Name  string
	Plan  string
	Run   func(context.Context) error
	dirty bool
	only  []string
}

func Steps(u *ui.UI, root paths.Root, run execx.Runner, all, dirty bool, only []string, setup func(context.Context) error) []Step {
	noconfirm := func(args ...string) []string {
		if all {
			return append(args, "--noconfirm")
		}
		return args
	}
	prompting := run
	if !all {
		prompting = execx.Interactive(run)
	}
	return []Step{
		{
			Name: "pacman",
			Plan: "official packages",
			Run: func(ctx context.Context) error {
				return drawn(prompting.Run(ctx, "", "sudo", slices.Concat([]string{"pacman"}, packages.Upgrade(all))...))
			},
		},
		{
			Name: "aur",
			Plan: "AUR packages, excluding local PKGBUILDs",
			Run: func(ctx context.Context) error {
				l, err := packages.Load(root.Packages())
				if err != nil {
					return err
				}
				args := []string{"-Sua", "--cleanafter"}
				if len(l.Local) > 0 {
					args = append(args, "--ignore", strings.Join(l.Local, ","))
				}
				return drawn(prompting.Run(ctx, "", "yay", noconfirm(args...)...))
			},
		},
		{
			Name: "packages",
			Plan: "reconcile package lists and installed packages",
			Run: func(ctx context.Context) error {
				return packages.Reconcile(ctx, u, root.Packages(), run, all)
			},
		},
		reapply(u, "reapply drifted system, home, and firefox setup stages", setup),
		{
			Name: "repos",
			Plan: "fast-forward clean checkouts from packages/repos.lst, except ~/dotfiles",
			Run: func(ctx context.Context) error {
				return repos.Update(ctx, u, root, run)
			},
		},
		{
			Name:  "cmd",
			Plan:  "build dotfiles commands; rebuild local packages when versions differ; check upstream releases",
			dirty: dirty,
			only:  only,
			Run: func(ctx context.Context) error {
				return cmd(ctx, u, root, run, all, dirty, only)
			},
		},
		{
			Name:  "plugin",
			Plan:  "Hyprland plugins for the installed Hyprland version",
			dirty: dirty,
			Run: func(ctx context.Context) error {
				return plugins(ctx, u, root, run, dirty)
			},
		},
		{
			Name: "bun",
			Plan: "OpenCode plugin dependencies from config/opencode/bun.lock",
			Run: func(ctx context.Context) error {
				return drawn(packages.Bun(ctx, run, root.Config("opencode")))
			},
		},
		{
			Name: "bridge",
			Plan: "Cursor SDK bridge checkout from packages/cursor-sdk-bridge",
			Run: func(ctx context.Context) error {
				err := packages.NewBridge(root, run).Fix(ctx)
				if execx.Shown(err) {
					return drawn(err)
				}
				return err
			},
		},
		{
			Name: "go",
			Plan: "Go tools installed from module releases",
			Run: func(ctx context.Context) error {
				return tools(ctx, u, run)
			},
		},
		{
			Name: "rust",
			Plan: "rustup toolchains, then crates installed from crates.io",
			Run: func(ctx context.Context) error {
				return rust(ctx, u, run)
			},
		},
		{
			Name: "android",
			Plan: "Android SDK packages in $ANDROID_HOME",
			Run: func(ctx context.Context) error {
				return android(ctx, u, run)
			},
		},
	}
}

func Mac(u *ui.UI, root paths.Root, run execx.Runner, all, dirty bool, setup func(context.Context) error) []Step {
	return []Step{
		{
			Name: "dotfiles",
			Plan: "fast-forward ~/dotfiles",
			Run: func(ctx context.Context) error {
				return drawn(execx.Remote(run).Run(ctx, root.Dotfiles, "git", "pull", "--ff-only", "--no-rebase"))
			},
		},
		{
			Name: "brew",
			Plan: "Homebrew formulae and casks",
			Run: func(ctx context.Context) error {
				if err := run.Run(ctx, "", "brew", "update"); err != nil {
					return drawn(err)
				}
				return drawn(run.Run(ctx, "", "brew", "upgrade"))
			},
		},
		reapply(u, "reapply drifted packages and home setup stages", setup),
		{
			Name:  "cmd",
			Plan:  "build dctl",
			dirty: dirty,
			Run: func(ctx context.Context) error {
				return commands(ctx, u, root, run, all, dirty, []string{"dctl"})
			},
		},
	}
}

func reapply(u *ui.UI, plan string, setup func(context.Context) error) Step {
	return Step{
		Name: "setup",
		Plan: plan,
		Run: func(ctx context.Context) error {
			err := setup(ctx)
			if err == nil || errors.Is(err, ui.ErrCanceled) || ctx.Err() != nil {
				return err
			}
			u.End(ui.Err, "%s", err)
			return drawn(err)
		},
	}
}

func Select(all []Step, names []string) ([]Step, error) {
	var known []string
	for _, s := range all {
		known = append(known, s.Name)
	}
	for _, name := range names {
		if !slices.Contains(known, name) {
			return nil, fmt.Errorf("unknown step %q (known: %s)", name, strings.Join(known, ", "))
		}
	}
	if len(names) == 0 {
		return all, nil
	}
	return slices.DeleteFunc(slices.Clone(all), func(s Step) bool { return !slices.Contains(names, s.Name) }), nil
}

func Run(ctx context.Context, u *ui.UI, steps []Step, ask bool) error {
	var done, skipped, failed, only []string
	var dirty bool
	for _, s := range steps {
		if err := ctx.Err(); err != nil {
			return err
		}
		u.Begin(s.Name, s.Plan)
		if ask {
			ok, err := u.Proceed(fmt.Sprintf("Run %s?", s.Name))
			if err != nil {
				return err
			}
			if !ok {
				skipped = append(skipped, s.Name)
				u.End(ui.Info, "skipped")
				continue
			}
		}
		if err := s.Run(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, ui.ErrCanceled) {
				return err
			}
			failed = append(failed, s.Name)
			dirty = dirty || s.dirty
			only = append(only, s.only...)
			if _, ok := errors.AsType[shown](err); ok {
				u.End(ui.Err, "")
				continue
			}
			u.End(ui.Err, "%s", err)
			continue
		}
		done = append(done, s.Name)
		u.End(ui.OK, "")
	}
	u.Begin("summary", "")
	if len(done) > 0 {
		u.OK("finished: %s", strings.Join(done, ", "))
	}
	if len(skipped) > 0 {
		u.Info("skipped: %s", strings.Join(skipped, ", "))
	}
	if release, replaced := kernelReplaced(); replaced {
		u.Warn("reboot required: running kernel %s was replaced; soft-reboot keeps the old kernel", release)
	}
	if len(failed) > 0 {
		args := []string{"update"}
		if dirty {
			args = append(args, "--dirty")
		}
		if len(only) > 0 {
			args = append(args, "--only", strings.Join(only, ","))
		}
		u.Info("retry: `%s`", execx.Shell("dctl", append(args, failed...)))
		return errors.New("update failed: " + strings.Join(failed, ", "))
	}
	u.End(ui.OK, "")
	return nil
}

func kernelReplaced() (string, bool) {
	data, err := os.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return "", false
	}
	release := strings.TrimSpace(string(data))
	_, err = os.Stat(filepath.Join("/usr/lib/modules", release))
	return release, errors.Is(err, fs.ErrNotExist)
}

type shown struct{ error }

func (s shown) Unwrap() error { return s.error }

func drawn(err error) error {
	if err == nil {
		return nil
	}
	return shown{err}
}
