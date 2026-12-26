package update

import (
	"bytes"
	"cmp"
	"context"
	"debug/buildinfo"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/dctl/binaries"
	"dotfiles/cmds/internal/dctl/execx"
	"dotfiles/cmds/internal/dctl/packages"
	"dotfiles/cmds/internal/dctl/paths"
	"dotfiles/cmds/internal/dctl/setup"
	"dotfiles/cmds/internal/gobuild"
	"dotfiles/cmds/internal/machine"
	"dotfiles/cmds/internal/ui"
)

var (
	services    = []string{"ewwd", "newtab", "keys"}
	ewwdConfigs = []string{config.ConfigPath("ewwd"), config.ConfigPath("hyprd")}
	// refusals matches the text protocol returned by hyprd's rebuildBlocked.
	refusals = []string{"error: full lock active", "error: opencode refresh job "}
)

func cmd(ctx context.Context, u *ui.UI, root paths.Root, run execx.Runner, all, dirty bool, only []string) error {
	lists, err := packages.Load(root.Packages())
	if err != nil {
		return err
	}
	err = commands(ctx, u, root, run, all, dirty, pick(binaries.Names, only))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, ui.ErrCanceled) {
		return err
	}
	requested := pick(lists.Local, only)
	if len(requested) == 0 {
		return err
	}
	p, perr := machine.Read(machine.Path)
	if perr != nil {
		return errors.Join(err, perr)
	}
	names := pick(lists.Recipes(p), only)
	if len(only) > 0 {
		if gated := slices.DeleteFunc(requested, func(n string) bool { return slices.Contains(names, n) }); len(gated) > 0 {
			u.Info("cogikyo-only recipes skipped with cogikyo=off: %s", strings.Join(gated, ", "))
		}
	}
	return errors.Join(err, recipes(ctx, u, root, run, all, names))
}

func pick(names, only []string) []string {
	if len(only) == 0 {
		return names
	}
	return slices.DeleteFunc(slices.Clone(names), func(n string) bool { return !slices.Contains(only, n) })
}

func commands(ctx context.Context, u *ui.UI, root paths.Root, run execx.Runner, all, dirty bool, names []string) error {
	if len(names) == 0 {
		return nil
	}
	status, err := run.Output(ctx, root.Dotfiles, "git", "status", "--porcelain", "--untracked-files=all", "--", "cmds")
	if err != nil {
		return err
	}
	switch {
	case status == "":
	case dirty:
		u.Warn("cmds/ has uncommitted changes; the build includes them")
	case all:
		u.Warn("cmds/ has uncommitted changes; --all skips the dotfiles build")
		return nil
	default:
		u.Warn("cmds/ has uncommitted changes; the build would include them")
		ok, err := u.Confirm("Build dotfiles commands from the working tree?")
		if errors.Is(err, ui.ErrNoTTY) {
			return fmt.Errorf("cmds/ has uncommitted changes: pass --dirty to build them: %w", err)
		}
		if err != nil || !ok {
			return err
		}
	}
	bin := filepath.Join(root.Home, ".local", "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(bin, ".dctl-build-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	args := slices.Concat(gobuild.Env, []string{"go", "build"}, gobuild.Flags, []string{"-o", tmp + "/"})
	for _, name := range names {
		args = append(args, "./cmd/"+name)
	}
	err = u.Spin(ctx, "go build "+strings.Join(names, " "), func(ctx context.Context) error {
		_, err := run.Output(ctx, filepath.Join(root.Dotfiles, "cmds"), "env", args...)
		return err
	})
	if err != nil {
		return err
	}
	var errs []error
	changed := false
	for _, name := range names {
		fresh, dst := filepath.Join(tmp, name), filepath.Join(bin, name)
		replace := !same(fresh, dst)
		if err := ctx.Err(); err != nil {
			return err
		}
		if replace {
			changed = true
			if name == "hyprd" {
				// The daemon owns state preservation and lock checks around its binary swap.
				errs = append(errs, rebuild(ctx, u, run))
				continue
			}
			if err := os.Rename(fresh, dst); err != nil {
				errs = append(errs, err)
				continue
			}
			u.OK("replaced %s", dst)
		}
		if !slices.Contains(services, name) {
			continue
		}
		note := "restarted " + name
		if !replace {
			reason, err := stale(ctx, root, run, dst)
			if err != nil || reason == "" {
				errs = append(errs, err)
				continue
			}
			changed = true
			note += ": " + reason
		}
		if _, err := run.Output(ctx, "", "systemctl", "--user", "restart", name+".service"); err != nil {
			errs = append(errs, err)
		} else if name == "ewwd" {
			errs = append(errs, awaitEwwd(ctx, u, run, note))
		} else if !replace {
			u.OK("%s", note)
		}
	}
	if !changed {
		u.OK("dotfiles commands unchanged")
	}
	return errors.Join(errs...)
}

func same(a, b string) bool {
	x, err := os.ReadFile(a)
	if err != nil {
		return false
	}
	y, err := os.ReadFile(b)
	return err == nil && bytes.Equal(x, y)
}

func stale(ctx context.Context, root paths.Root, run execx.Runner, dst string) (string, error) {
	name := filepath.Base(dst)
	out, err := run.Output(ctx, "", "systemctl", "--user", "show", name+".service", "--timestamp=us+utc", "-p", "ActiveState", "-p", "ActiveEnterTimestamp", "-p", "MainPID")
	if err != nil {
		return "", err
	}
	props := map[string]string{}
	for l := range strings.Lines(out) {
		k, v, _ := strings.Cut(strings.TrimSpace(l), "=")
		props[k] = v
	}
	if props["ActiveState"] != "active" {
		return "", nil
	}
	if pid := props["MainPID"]; pid != "0" {
		running, err := os.Stat("/proc/" + pid + "/exe")
		if err != nil {
			return "", err
		}
		installed, err := os.Stat(dst)
		if err != nil {
			return "", err
		}
		if !os.SameFile(running, installed) {
			return "binary changed on disk", nil
		}
	}
	if name != "ewwd" {
		return "", nil
	}
	start, err := time.Parse("Mon 2006-01-02 15:04:05.000000 MST", props["ActiveEnterTimestamp"])
	if err != nil {
		return "", fmt.Errorf("ewwd start time: %w", err)
	}
	var stale []string
	// ewwd reads both files at startup from ~/dotfiles, ignoring DOTFILES.
	for _, rel := range ewwdConfigs {
		info, err := os.Stat(filepath.Join(root.Home, rel))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if info.ModTime().After(start) {
			stale = append(stale, filepath.Base(rel))
		}
	}
	if len(stale) == 0 {
		return "", nil
	}
	return strings.Join(stale, ", ") + " changed", nil
}

func awaitEwwd(ctx context.Context, u *ui.UI, run execx.Runner, done string) error {
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, err := run.Output(ctx, "", "ewwd", "status")
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("ewwd not ready after restart: %w", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	u.OK("%s", done)
	return nil
}

func rebuild(ctx context.Context, u *ui.UI, run execx.Runner) error {
	out, err := run.Output(ctx, "", "hyprd", "rebuild")
	if err == nil {
		u.OK("hyprd: %s", out)
		return nil
	}
	if strings.Contains(err.Error(), "hyprd: daemon not running") || slices.ContainsFunc(refusals, func(r string) bool { return strings.HasPrefix(out, r) }) {
		u.Warn("hyprd rebuild skipped: %s", strings.TrimPrefix(cmp.Or(out, "daemon not running"), "error: "))
		return nil
	}
	return fmt.Errorf("hyprd rebuild: %w", err)
}

// recipes rebuilds installed packages/<name> recipes whose PKGBUILD version differs from the installed one.
func recipes(ctx context.Context, u *ui.UI, root paths.Root, run execx.Runner, all bool, names []string) error {
	if len(names) == 0 {
		return nil
	}
	out, err := run.Output(ctx, "", "pacman", "-Q")
	if err != nil {
		return err
	}
	installed := map[string]string{}
	for l := range strings.Lines(out) {
		if name, ver, ok := strings.Cut(strings.TrimSpace(l), " "); ok {
			installed[name] = ver
		}
	}
	var errs []error
	var current, absent, watched []string
	for _, name := range names {
		have, ok := installed[name]
		if !ok {
			absent = append(absent, name)
			continue
		}
		dir := filepath.Join(root.Packages(), name)
		if _, err := os.Stat(filepath.Join(dir, ".nvchecker.toml")); err == nil {
			watched = append(watched, dir)
		}
		info, err := run.Output(ctx, dir, "makepkg", "--printsrcinfo")
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", name, err))
			continue
		}
		want := version(info)
		if have == want {
			current = append(current, name)
			continue
		}
		u.Info("%s: %s → %s", name, have, want)
		build := execx.Interactive(run)
		if all {
			build = run
		} else if ok, err := u.Proceed(fmt.Sprintf("Rebuild %s?", name)); err != nil {
			return err
		} else if !ok {
			continue
		}
		if err := setup.Sudo(ctx, u, "rebuild "+name, "dctl update --only "+name); err != nil {
			return err
		}
		if err := packages.Build(ctx, build, root.Packages(), name, all); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", name, err))
		}
	}
	if len(current) > 0 {
		u.OK("local packages current: %s", strings.Join(current, ", "))
	}
	if len(absent) > 0 {
		u.Info("not installed: %s", strings.Join(absent, ", "))
	}
	for _, r := range releases(ctx, run, watched) {
		u.Row(r.level, r.msg)
	}
	return errors.Join(errs...)
}

// version reads epoch:pkgver-pkgrel from .SRCINFO, where the pkgbase section comes first.
func version(srcinfo string) string {
	fields := map[string]string{}
	for l := range strings.Lines(srcinfo) {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), " = "); ok && fields[k] == "" {
			fields[k] = v
		}
	}
	v := fields["pkgver"] + "-" + fields["pkgrel"]
	if e := fields["epoch"]; e != "" && e != "0" {
		v = e + ":" + v
	}
	return v
}

func tools(ctx context.Context, u *ui.UI, run execx.Runner) error {
	dir, err := run.Output(ctx, "", "go", "env", "GOBIN")
	if err != nil {
		return err
	}
	if dir == "" {
		gopath, err := run.Output(ctx, "", "go", "env", "GOPATH")
		if err != nil {
			return err
		}
		dir = filepath.Join(filepath.SplitList(gopath)[0], "bin")
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	var local []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := buildinfo.ReadFile(filepath.Join(dir, e.Name()))
		// A module-proxy checksum distinguishes installed releases from local checkout builds.
		if err != nil || !strings.HasPrefix(info.Main.Sum, "h1:") {
			local = append(local, e.Name())
			continue
		}
		err = u.Spin(ctx, "go install "+info.Path+"@latest", func(ctx context.Context) error {
			_, err := run.Output(ctx, "", "go", "install", info.Path+"@latest")
			return err
		})
		if errors.Is(err, ui.ErrCanceled) {
			return err
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", e.Name(), err))
		}
	}
	if len(local) > 0 {
		u.Info("skipped, no module checksum: %s", strings.Join(local, ", "))
	}
	return errors.Join(errs...)
}

func rust(ctx context.Context, u *ui.UI, run execx.Runner) error {
	if _, err := exec.LookPath("rustup"); err != nil {
		u.Info("skipped: rustup is not installed")
		return nil
	}
	args := []string{"-q", "update"}
	if _, err := run.Output(ctx, "", "rustup", "default"); err != nil {
		args = []string{"-q", "default", "stable"}
	}
	if err := run.Run(ctx, "", "rustup", args...); err != nil {
		return drawn(err)
	}
	list, err := run.Output(ctx, "", "cargo", "install", "--list")
	if err != nil {
		return err
	}
	var errs []error
	var local []string
	for l := range strings.Lines(list) {
		if strings.HasPrefix(l, " ") {
			continue
		}
		name, version, _ := strings.Cut(strings.TrimSpace(l), " ")
		if strings.Contains(version, "(") {
			local = append(local, name)
			continue
		}
		err := u.Spin(ctx, "cargo install --locked "+name, func(ctx context.Context) error {
			_, err := run.Output(ctx, "", "cargo", "install", "--locked", name)
			return err
		})
		if errors.Is(err, ui.ErrCanceled) {
			return err
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", name, err))
		}
	}
	if len(local) > 0 {
		u.Info("skipped, not from crates.io: %s", strings.Join(local, ", "))
	}
	return errors.Join(errs...)
}

func android(ctx context.Context, u *ui.UI, run execx.Runner) error {
	sdk, err := packages.AndroidSDK()
	if errors.Is(err, exec.ErrNotFound) {
		u.Info("skipped: android-cli is not installed")
		return nil
	}
	if err != nil {
		return err
	}
	return u.Spin(ctx, "android sdk update", func(ctx context.Context) error {
		_, err := packages.Android(ctx, run, sdk, "sdk", "update")
		return err
	})
}
