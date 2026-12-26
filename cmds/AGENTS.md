# cmds

`internal/config` reads daemon YAML from `~/dotfiles/cmds/config/` even when `DOTFILES` points dctl elsewhere.
See the [command guides](./README.md#commands) and [hyprd rebuild rules](cmd/hyprd/README.md#rebuild).

## Working here

Keep state-changing commands and setup stages safe to rerun after a crash.
Prefer modern standard-library APIs to custom helpers or dependencies.

- After non-trivial edits, run `gofmt`/`goimports`, `go fix`, `go vet` and targeted `go test` from `cmds/`.
- Verify with a scratch build into `/tmp/opencode/bin/`, then follow the [root install rules](../AGENTS.md#working-here).
  Never copy a `/tmp` binary into place.

## Builds and setup

- `internal/dctl/binaries.Names` selects commands for ISO builds, installation and CLI updates.
- `internal/gobuild` sets build flags and environment for ISO builds, CLI updates and `hyprd rebuild`.
- Register stages in execution order in `internal/dctl/cli/setup.go`.
  - Consecutive root stages share one sudo child.
  - Finish background work before later root stages or any stage that needs sudo.
  - Put lock stages last: `luks.Needs` comes from all required phase-1 stages.
- `internal/dctl/packages/targets.go` defines `amd`, `intel` and `common` under `/opt/dctl/targets/`.
  `common` includes base, AUR and local recipes outside `extra.lst` and `cogikyo.lst`.

## Machine profile and boot

`internal/machine` writes `/etc/dctl/machine` as `key=value` with required keys `preset`, `cpu`, `gpus`, `form`, `backlight`, `wifi`, `wlan`, `yubikeys` and `lane`.
The installer writes the hostname to `/etc/hostname`, never to the record.
Keep `internal/machine` standard-library-only and prompts in `internal/dctl/setup.AskMachine`.

- `../config/hypr/machine.lua` returns `lane` and `backlight` only if both are valid.
  Only `backlight` has a Lua consumer (`binds.lua`).
- `internal/machine.Profile.Files` owns CPU-affinity and Wi-Fi blacklist paths.
  Never duplicate them in `../system/` or put static lane drop-ins in `../config/systemd/user/`.
- `luks` uses `yubikeys` (0–2) and always requires confirmed paper recovery.
  Zero keys must still allow Secure Boot and boot-TOTP enrollment.
- Match the boot-TOTP marker path and tpm2-totp error strings in `../system/etc/initcpio/install/sd-totp` and `internal/dctl/secureboot/totp.go`.

## Command contracts

`cmd/openai-auth` verifies inactive payer reauth against `account` in `$XDG_CACHE_HOME/opencode/usage-sidebar/openai{,-trend}.json` (default root `~/.cache`).
`../config/opencode/plugins/usage/poll.ts` must write it and retain it through `account unknown`.

- Keep hyprd verbs aligned across `cmd/hyprd/{main,daemon}.go` and `../config/hypr/binds.lua`.
  - Match the `open` and `workspaces` socket contracts in `cmd/hyprd/open.go`, `main.go` and `../config/opencode/plugins/hyprd/open.ts`.
  - `--locked-cmd "hyprd lock client"` in `../system/etc/greetd/config.toml` depends on `main.go` handling `lock client` without the daemon.
- Match `config/ewwd.yaml` → `windows.{full,compact}` to `defwindow` names in `../config/eww/yuck/`.
- `hyprd query display` selects ewwd's window set from `config/hyprd.yaml` → `displays`.
  Hyprd requests `ewwd relayout` when the profile's `eww` layout or the monitor changes.
- Fit each profile's `split`, `gaps_out` and `monocle` to Hyprland's gaps and ratios and Kitty's cell grid at `font_size`.
- Match `ThreeBody` launch titles and paths in `internal/config/hyprd.go` to `../config/kitty/sessions/`.
- `../config/kitty/kitty.conf` includes `~/.local/state/hyprd/kitty.conf` by literal path; `internal/hyprd/kitty/font.go` writes it.
- `internal/hyprd/notify/view.go` → `View` fields feed `../config/eww/yuck/notices.yuck`, including its `:initial` JSON, and the `lock` tally in `../config/quickshell/lock/shell.qml`; keep them aligned.
- `hyprd health investigate` in `cmd/hyprd/health.go` finds the `dotfiles` session and the agents profile's `learn` tab in `config/hyprd.yaml` by name; keep them aligned.
- Keep `hyprd browser snapshot`'s default folder `~/.local/state/hyprd/browser-sessions/` aligned with the literal path in `../config/opencode/plugins/guard/paths.ts` that hides it from agents.
- `internal/ui` sets `DOTFILES_TREE=open` to continue a parent's tree or `closed` to start separate sections after a blank line; `dctl setup` passes it through sudo.
- `dctl update cmd` parses raw `hyprd rebuild` output, so hyprd socket verbs stay plain text; only `hyprd vpn` and `hyprd opencode now|recycle` render trees.
