# Dotfiles

> [!WARNING] Keep this file at the repo root.
>
> dctl requires `$DOTFILES/AGENTS.md` to find the checkout.

The [offline Arch/Hyprland installer](./README.md#installation) requires UEFI and uses AMD/Intel profiles with a Framework Desktop preset.
The [macOS subset](./README.md#macos) uses the same branch.

`dctl setup home` and `dctl setup firefox` link files from `config/`, so edits change what applications read.
Go changes need a [build and install](cmds/README.md#installation).
`dctl setup system` copies `system/` and renders machine-specific CPU-lane drop-ins under `/etc/systemd/user/`.
Keep user units and their `.wants` links in `config/systemd/user/`.

See the scoped rules for [Go commands](cmds/AGENTS.md), [packages](packages/AGENTS.md), [Hyprland](config/hypr/AGENTS.md) and [eww](config/eww/AGENTS.md).
For OpenCode operations, see the [plugin guide](config/opencode/plugins/README.md).

## Hazards

> [!CAUTION] `dctl install` and `dctl iso usb` erase whole disks.
>
> `dctl iso release` publishes publicly.
> Never run `hyprd rebuild` during a full lock. There is no manual unlock command.

## Working here

- Place by **domain**: dotfiles holds the desktop you'd want on any machine; homelab, apartment, devices, and apps belong in `~/cogikyo`, even on costello.
- Put cogikyo-only packages in `packages/cogikyo.lst`.
- Run `dctl setup` and `dctl update` as the user; setup checks non-lock root stages as the user before batching needed root work through sudo.
- When a change adds something that needs updates, make sure `dctl update` covers it; extend dctl if needed.
- Configs in the macOS link subset (`cmds/internal/dctl/home/mac.go`) must also work on macOS; guard Linux-only shell lines with `$OSTYPE`.
- Install and restart routine changes yourself once they build and pass checks; the user gives standing approval for these.
  - Routine: `hyprd rebuild`, `dctl update --dirty --only <cmd>`, and user stages such as `dctl --yes setup home`.
  - Ask first for package upgrades, root or lock stages, secrets, and startup, lock, or boot changes that could leave the session unusable.
  - Use `dctl update --dirty` to build uncommitted `cmds/` without asking; it overrides the `--all`/`--yes` build skip.
- Use `run` for `dctl` stages that need the user's input, with a `reason` that says what the stage will do, such as `extra`'s full `pacman -Syu`, background mode, and its log path.
- Use Bash only for shell-shaped helpers with `#!/usr/bin/env bash` and `set -euo pipefail`; quote literal `#`, `^`, and `~` in sourced zsh files with `EXTENDED_GLOB`.
- Run Python one-offs with `uv run --with <package> python <script>`.
- OpenCode applies `opencode.json`, `cli.json` and plugin edits live, including new plugin directories. Land them without waiting for running sessions or lanes.
  - Test the change live before suggesting `/reload`.
  - Write `opencode.json` in one valid save, because a broken one hides agents until it's fixed.
  - If a launch fails with `Unknown agent` during a plugin reload, launch it again.
  - Judge what a plugin can do from the installed host source in the `src` cache, not from `@opencode/plugin` types.
- Provider plugins stay cached per variant until a restart. Tell Cullyn when `/restart` is needed, and don't hold it back for running work, because sessions and lanes resume by themselves.
  - Wait only for a compaction in progress, or a push Cullyn just approved that hasn't run yet.
  - Never run `opencode service restart` from a session. It kills running commands and can leave the server down.
  - For anything else, claim a restart is needed only after a reload failed, and quote the log line.
- Edit loaded plugins in a separate Git worktree. Saves in the main checkout go live in every running session.
  - After review and checks, use Publish to fast-forward `master`. Don't copy files into the live checkout.
  - Unless you're changing dependencies, symlink the new worktree's `config/opencode/node_modules` to the main checkout's copy; never install through that link.
- Commit `config/opencode/cli.json` setting toggles, such as thinking or verbosity, without asking; fold them into a nearby opencode commit or commit them alone.
