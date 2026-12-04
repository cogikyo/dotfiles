package system

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"dotfiles/cmds/internal/dctl/execx"
	"dotfiles/cmds/internal/dctl/setup"
)

const unitDir = "etc/systemd/system/"

type reload struct {
	units  []string
	active []string
	config []string
}

func unit(rel string) (string, bool) {
	rest, ok := strings.CutPrefix(rel, unitDir)
	if !ok {
		return "", false
	}
	name, dropin, nested := strings.Cut(rest, "/")
	if !nested {
		return name, true
	}
	name, ok = strings.CutSuffix(name, ".d")
	return name, ok && !strings.Contains(dropin, "/")
}

func timers(units []string) []string {
	return slices.DeleteFunc(slices.Clone(units), func(u string) bool { return !strings.HasSuffix(u, ".timer") })
}

func outdated(ctx context.Context, run execx.Runner, root string, list []file, changed []string) (reload, error) {
	var r reload
	if root != "/" {
		return r, nil
	}
	var names, touched []string
	for _, f := range list {
		if u, ok := unit(f.rel); ok && !slices.Contains(names, u) {
			names = append(names, u)
		}
	}
	for _, rel := range changed {
		switch u, ok := unit(rel); {
		case ok:
			touched = append(touched, u)
		case strings.HasPrefix(rel, "etc/systemd/") && !strings.HasPrefix(rel, "etc/systemd/user/"):
			r.config = append(r.config, rel)
		}
	}
	if len(names) == 0 {
		return r, nil
	}
	out, err := run.Output(ctx, "", "systemctl", append([]string{"show", "--property=NeedDaemonReload,ActiveState"}, names...)...)
	if err != nil {
		return r, err
	}
	if out == "" {
		return reload{}, nil
	}
	blocks := strings.Split(out, "\n\n")
	if len(blocks) != len(names) {
		return r, fmt.Errorf("systemctl show: %d units in output, want %d", len(blocks), len(names))
	}
	for i, name := range names {
		props := map[string]string{}
		for line := range strings.Lines(blocks[i]) {
			k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
			props[k] = v
		}
		if props["NeedDaemonReload"] != "yes" && !slices.Contains(touched, name) {
			continue
		}
		r.units = append(r.units, name)
		if !strings.HasSuffix(name, ".timer") && props["ActiveState"] == "active" {
			r.active = append(r.active, name)
		}
	}
	return r, nil
}

func (r reload) needed() bool {
	return len(r.units) > 0 || len(r.config) > 0
}

func (r reload) plan() string {
	var items []string
	for _, u := range r.units {
		switch {
		case strings.HasSuffix(u, ".timer"):
			items = append(items, u+" (try-restart)")
		case slices.Contains(r.active, u):
			items = append(items, u+" (active; restart it yourself)")
		default:
			items = append(items, u)
		}
	}
	return setup.List("systemctl daemon-reload", append(items, r.config...))
}

func (r reload) apply(ctx context.Context, run execx.Runner) error {
	if !r.needed() {
		return nil
	}
	if _, err := run.Output(ctx, "", "systemctl", "daemon-reload"); err != nil {
		return err
	}
	if t := timers(r.units); len(t) > 0 {
		if _, err := run.Output(ctx, "", "systemctl", append([]string{"try-restart"}, t...)...); err != nil {
			return err
		}
	}
	if len(r.active) > 0 {
		return setup.Manual("unit files changed; run `sudo systemctl restart %s` to apply them", strings.Join(r.active, " "))
	}
	return nil
}
