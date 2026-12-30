package opencode

import (
	"context"
	"fmt"
	"path/filepath"
	"time"

	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/hyprd/kitty"
)

type Navigate struct {
	kitty.PaneKey
	SessionID string `json:"session_id"`
}

type Target struct {
	PaneID  int
	TabID   string
	running bool
	timeout time.Duration
}

const (
	BuildTab      = "build"
	settleTimeout = 10 * time.Second
	switchTimeout = 10 * time.Second
	launchTimeout = 30 * time.Second
)

func Build(ctx context.Context, term *kitty.Client, profile config.TabProfile, ensure func(string) error) (Target, error) {
	lookup := func() (kitty.ProfilePane, error) {
		windows, err := term.WaitInit(ctx)
		if err != nil {
			return kitty.ProfilePane{}, err
		}
		pane := windows[0].ProfilePanes(profile)[BuildTab]
		if pane.Windows > 1 {
			return kitty.ProfilePane{}, fmt.Errorf("tab %s has more than one window", BuildTab)
		}
		return pane, nil
	}
	pane, err := lookup()
	if err != nil {
		return Target{}, err
	}
	restored := pane.ID == 0
	if restored {
		if err := ensure(BuildTab); err != nil {
			return Target{}, fmt.Errorf("ensure %s tab: %w", BuildTab, err)
		}
		pane, err = lookup()
		if err != nil {
			return Target{}, err
		}
		if pane.TabIndex > 1 {
			if err := term.MoveTabLeft(ctx, pane.ID, pane.TabIndex-1); err != nil {
				return Target{}, err
			}
		}
	}
	for {
		if pane.ID == 0 {
			return Target{}, fmt.Errorf("tab %s is missing", BuildTab)
		}
		_, tui := foregroundTUI(pane.Pane)
		if tui || pane.AtPrompt && loginZshReady(pane.Pane) {
			timeout := switchTimeout
			if !tui || restored || time.Since(pane.Created()) < launchTimeout {
				timeout = launchTimeout
			}
			return Target{PaneID: pane.ID, TabID: pane.Env["KITTY_TAB_ID"], running: tui, timeout: timeout}, nil
		}
		if !loginZshCommand(pane.Cmdline) || pane.LastCommand != "" || time.Since(pane.Created()) >= settleTimeout {
			return Target{}, fmt.Errorf("tab %s runs %s", BuildTab, foreground(pane.Pane))
		}
		if err := sleep(ctx, 250*time.Millisecond); err != nil {
			return Target{}, err
		}
		pane, err = lookup()
		if err != nil {
			return Target{}, err
		}
	}
}

func (t Target) Open(ctx context.Context, pid int, id string, publish func(Navigate)) (confirm func() error, err error) {
	term := kitty.NewClient(pid)
	if !t.running {
		if err := term.SendText(ctx, t.PaneID, launchCommand(id)); err != nil {
			return nil, err
		}
		return func() error { return await(ctx, term, t.PaneID, id, t.timeout, nil) }, nil
	}
	if err := context.Cause(ctx); err != nil {
		return nil, err
	}
	event := Navigate{kitty.PaneKey{KittyPID: pid, PaneID: t.PaneID}, id}
	nudge := func() { publish(event) }
	nudge()
	return func() error { return await(ctx, term, t.PaneID, id, t.timeout, nudge) }, nil
}

func launch(ctx context.Context, term *kitty.Client, paneID int, id string) error {
	if err := term.SendText(ctx, paneID, launchCommand(id)); err != nil {
		return err
	}
	return await(ctx, term, paneID, id, launchTimeout, nil)
}

func await(ctx context.Context, term *kitty.Client, paneID int, id string, timeout time.Duration, nudge func()) error {
	want := "OpenCode"
	if ValidSessionID(id) {
		want = id
	}
	ctx, cancel := context.WithTimeoutCause(ctx, timeout, fmt.Errorf("pane %d did not show %s within %s", paneID, want, timeout))
	defer cancel()
	for {
		pane, found, err := term.Pane(ctx, paneID)
		if err == nil && found {
			if tui, ok := foregroundTUI(pane); ok {
				if report, _ := readReport(tui.PID); report != nil {
					if !ValidSessionID(id) || report.Session != nil && *report.Session == id {
						return nil
					}
					if err := context.Cause(ctx); err != nil {
						return err
					}
					if nudge != nil {
						nudge()
					}
				}
			}
		}
		if err := sleep(ctx, 500*time.Millisecond); err != nil {
			return err
		}
	}
}

func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-time.After(d):
		return nil
	}
}

func foreground(pane kitty.Pane) string {
	for _, process := range pane.ForegroundProcesses {
		if process.PID != pane.PID && len(process.Cmdline) > 0 {
			return filepath.Base(process.Cmdline[0])
		}
	}
	return "a non-OpenCode process"
}

func launchCommand(id string) string {
	if ValidSessionID(id) {
		return " c --session " + id + "\n"
	}
	return " c\n"
}
