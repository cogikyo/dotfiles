# cmds

Go module `dotfiles/cmds`; see `go.mod` for the language version and the [workspace guide](./README.md) for architecture.
Command details: [dctl](cmd/dctl/README.md), [hyprd](cmd/hyprd/README.md#rebuild), [ewwd](cmd/ewwd/README.md), [newtab](cmd/newtab/README.md), and [keys](cmd/keys/README.md).

## Layout

| Path        | Holds                               |
| ----------- | ----------------------------------- |
| `cmd/`      | Binary entrypoints                  |
| `internal/` | Shared and command-private packages |
| `config/`   | Runtime YAML                        |
| `plugins/`  | Hyprland C++ plugins                |

`internal/config/` loads daemon YAML from `~/dotfiles/cmds/config/`, independently of dctl's `DOTFILES` override.

## Working here

Keep state-changing commands and setup stages safe to rerun, even after a crash halfway through.

- Run `gofmt`/`goimports`, `go fix`, `go vet`, and targeted `go test` from `cmds/` after non-trivial edits.
- Verify with a scratch build into `/tmp/opencode/bin/`, then install per the root [Working here](../AGENTS.md#working-here) rules; never copy a `/tmp` binary into place.
- Prefer modern standard-library APIs such as `log/slog`, `errors`, `slices`, `maps`, and `iter` before custom helpers or dependencies.

## Couplings

- Keep hyprd verbs aligned across `cmd/hyprd/{main,daemon}.go` and `../config/hypr/binds.lua`.
- Keep the `open` and `workspaces` socket contracts in `cmd/hyprd/open.go` aligned with `../config/opencode/plugins/hyprd/open.ts` and their CLI verbs in `cmd/hyprd/main.go`.
- Keep `../system/etc/greetd/config.toml` → `--locked-cmd "hyprd lock client"` aligned with the local `hyprd lock client` verb in `cmd/hyprd/main.go`.
- Names in `config/ewwd.yaml` → `windows.{full,compact}` must match `defwindow` names under `../config/eww/yuck/`.
- Hyprd's `query display` selects ewwd's window set from the `config/hyprd.yaml` → `displays` profile; hyprd requests `ewwd relayout` when the profile's `eww` layout or the monitor changes.
- `cmd/openai-auth` verifies inactive payer reauth against `account` in `$XDG_CACHE_HOME/opencode/usage-sidebar/openai{,-trend}.json` (default cache root `~/.cache`); `../config/opencode/plugins/usage/poll.ts` writes it and retains it through `account unknown`.
- `internal/dctl/binaries/` → `Names` drives ISO builds, installer placement, and CLI updates.
- Register setup stages in execution order in `internal/dctl/cli/setup.go`; consecutive root stages share one sudo child, and background work must finish before later root work or stages that need sudo.
- `luks.Needs` is computed from the non-optional phase-1 catalog; keep lock stages after phase 1 in `internal/dctl/cli/setup.go`.
- `internal/machine` writes `/etc/dctl/machine` as `key=value` data with required keys `preset`, `cpu`, `gpus`, `form`, `backlight`, `wifi`, `wlan`, `yubikeys`, and `lane`; `../config/hypr/machine.lua` returns `lane` and `backlight` only when both are valid, and only `backlight` has a Lua consumer (`binds.lua`).
  - Keep `internal/machine` standard-library-only; prompts belong to `internal/dctl/setup.AskMachine`.
  - The hostname is an installer answer written to `/etc/hostname`; it is not a record key.
- `internal/dctl/packages/targets.go` owns the ISO groups under `/opt/dctl/targets/`: `common` (base, AUR, local recipes not in `extra.lst` or `cogikyo.lst`), `amd`, and `intel`.
- `internal/machine.Profile.Files` owns rendered CPU-affinity and Wi-Fi blacklist paths; never duplicate them in `../system/` or put static lane drop-ins in `../config/systemd/user/`.
- `luks` uses the record's `yubikeys` count (0–2) and always requires confirmed paper recovery; zero keys must still permit Secure Boot and boot-TOTP enrollment.
- `../system/etc/initcpio/install/sd-totp` and `internal/dctl/secureboot/totp.go` share the boot-TOTP marker path and tpm2-totp error strings; keep them aligned.
- `internal/gobuild/` owns build flags and environment for CLI updates, hyprd rebuilds, and ISO builds.
- Keep `internal/config/hyprd.go` → `ThreeBody` launch titles/session paths aligned with `../config/kitty/sessions/`.
- Keep each `config/hyprd.yaml` → `displays` profile's `split`, `gaps_out`, and `monocle` fitted to Hyprland's gaps/ratios and Kitty's cell size at that profile's `font_size`.
- `../config/kitty/kitty.conf` includes `~/.local/state/hyprd/kitty.conf` by literal path; `internal/hyprd/kitty/font.go` writes it.
- `internal/hyprd/notify/view.go` → `View` fields feed `../config/eww/yuck/notices.yuck`, including its `:initial` JSON, and the `lock` tally in `../config/quickshell/lock/shell.qml`; keep them aligned.
- `hyprd health investigate` in `cmd/hyprd/health.go` finds the `dotfiles` session and the agents profile's `learn` tab in `config/hyprd.yaml` by name; keep them aligned.
- `hyprd browser snapshot` writes tracked files under `internal/hyprd/browser/sessions/`.
- `internal/ui` sets `DOTFILES_TREE=open` to continue a parent's tree or `closed` to start separate sections after a blank line; `dctl setup` passes it through sudo.
- `dctl update cmd` parses raw `hyprd rebuild` output, so hyprd socket verbs stay plain text; only `hyprd vpn` and `hyprd opencode now|recycle` render trees.
