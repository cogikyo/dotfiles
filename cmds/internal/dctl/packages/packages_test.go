package packages

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"dotfiles/cmds/internal/machine"
)

type fake struct {
	out   map[string]string
	calls []string
}

func (f *fake) Run(ctx context.Context, dir, name string, args ...string) error {
	_, err := f.Output(ctx, dir, name, args...)
	return err
}

func (f *fake) Output(ctx context.Context, dir, name string, args ...string) (string, error) {
	cmd := strings.Join(append([]string{name}, args...), " ")
	f.calls = append(f.calls, cmd)
	return f.out[cmd], nil
}

func lists(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	old := record
	record = filepath.Join(dir, "machine")
	t.Cleanup(func() { record = old })
	p := machine.Profile{Preset: machine.Custom, CPU: machine.AMD, GPUs: []string{machine.AMD}, Form: machine.Desktop, YubiKeys: 2}
	if err := machine.Write(record, p); err != nil {
		t.Fatal(err)
	}
	files = maps.Clone(files)
	for _, v := range []string{"amd.lst", "intel.lst", "cogikyo.lst"} {
		if _, ok := files[v]; !ok {
			files[v] = ""
		}
	}
	for rel, data := range files {
		path := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func useSync(t *testing.T, present bool) {
	t.Helper()
	old := coreDB
	coreDB = filepath.Join(t.TempDir(), "core.db")
	t.Cleanup(func() { coreDB = old })
	if present {
		if err := os.WriteFile(coreDB, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestParse(t *testing.T) {
	got, err := Parse(strings.NewReader("# section\nzsh\n  git  # vcs\n\nzsh\n"))
	if err != nil || !slices.Equal(got, []string{"git", "zsh"}) {
		t.Fatalf("got %v, %v", got, err)
	}
	if _, err := Parse(strings.NewReader("zsh\nbase-devel extra words\n")); err == nil || !strings.Contains(err.Error(), "line 2") {
		t.Fatalf("err %v, want line 2 rejected", err)
	}
}

func TestMissing(t *testing.T) {
	useSync(t, true)
	dir := lists(t, map[string]string{
		"base.lst":         "git\nzsh\nmesa\n",
		"aur.lst":          "yay\nlimine-snapper-sync\n",
		"extra.lst":        "docker\n",
		"amd.lst":          "vulkan-radeon\n",
		"intel.lst":        "vulkan-intel\n",
		"eww/PKGBUILD":     "pkgname=eww\npkgver=1\n",
		"notes/README.txt": "not a package",
	})
	l, err := Load(dir)
	if want := []string{"eww", "git", "limine-snapper-sync", "mesa", "vulkan-intel", "vulkan-radeon", "yay", "zsh"}; err != nil || !slices.Equal(l.Payload(), want) {
		t.Fatalf("payload %v, %v; want %v", l.Payload(), err, want)
	}
	run := &fake{out: map[string]string{"pacman -Qq": "git\nyay\neww\nunrelated\n"}}
	official, other, err := missing(context.Background(), dir, run)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(official, []string{"mesa", "vulkan-radeon", "zsh"}) || !slices.Equal(other, []string{"limine-snapper-sync"}) {
		t.Fatalf("official %v, other %v", official, other)
	}
	if err := Stage(dir, run).Items[0].Fix(context.Background()); err == nil || !strings.Contains(err.Error(), "limine-snapper-sync") {
		t.Fatalf("fix err %v, want blocked on limine-snapper-sync", err)
	}
	if last := run.calls[len(run.calls)-1]; last != "pacman -Syu --noconfirm --needed mesa vulkan-radeon zsh" {
		t.Fatalf("fix ran %q", last)
	}
}

func TestExtraInstallsOfficialBeforeAUR(t *testing.T) {
	useSync(t, true)
	dir := lists(t, map[string]string{"base.lst": "", "aur.lst": "", "extra.lst": "docker\nlazydocker\nbase-devel\nspotify\nhtop\n"})
	run := &fake{out: map[string]string{
		"pacman -Qq":  "htop\n",
		"pacman -Slq": "base-devel\ndocker\nhtop\n",
	}}
	if err := Extra(dir, "", run).Items[0].Fix(context.Background()); err != nil {
		t.Fatal(err)
	}
	var installs []string
	for _, call := range run.calls {
		if strings.HasPrefix(call, "yay ") || strings.HasPrefix(call, "sudo ") {
			installs = append(installs, call)
		}
	}
	want := []string{
		"sudo -n pacman -Syu --noconfirm",
		"yay -S --needed --noconfirm --sudoflags=-n --answerclean None --answerdiff None --answeredit None --cleanafter --repo base-devel docker",
		"yay -S --needed --noconfirm --sudoflags=-n --answerclean None --answerdiff None --answeredit None --cleanafter --aur lazydocker spotify",
	}
	if !slices.Equal(installs, want) {
		t.Fatalf("installs %q, want %q", installs, want)
	}
}

func TestUnsynced(t *testing.T) {
	useSync(t, false)
	dir := lists(t, map[string]string{"base.lst": "zsh\n", "aur.lst": "", "extra.lst": "htop\n"})
	run := &fake{}
	if err := install(context.Background(), run, []string{"htop"}); err == nil || !strings.Contains(err.Error(), "dctl update pacman") {
		t.Fatalf("install err %v, want blocked on dctl update pacman", err)
	}
	if err := Stage(dir, run).Items[0].Fix(context.Background()); err != nil {
		t.Fatal(err)
	}
	if want := []string{"pacman -Qq", "pacman -Syu --noconfirm --needed zsh"}; !slices.Equal(run.calls, want) {
		t.Fatalf("calls %q, want %q", run.calls, want)
	}
}
