# packages

Use one package name per line. Blank lines and text after `#` are ignored.
In `repos.lst`, use `owner/name path` with a `~/` or absolute destination and the same comment rules.
In `brew.lst`, use canonical formula names or `cask:<token>` for casks.
macOS `dctl setup` installs missing entries and never removes unlisted ones.

## Arch packages

The [dctl package loader](../cmds/cmd/dctl/README.md#packages-and-background-work) requires all six Arch lists.
The ISO targets and offline payload include packages from `base.lst`, `amd.lst`, `intel.lst` and `aur.lst`, plus local recipes outside `extra.lst` and `cogikyo.lst`.
`dctl setup extra` handles the two online lists.

- Installation, setup and reconciliation select vendor lists from `/etc/dctl/machine`.
  Keep `linux-firmware-intel`, `linux-firmware-mediatek` and `linux-firmware-realtek` in base.
- Put Cogikyo-only packages, including local recipes, in `cogikyo.lst`.
  `dctl setup extra`, reconciliation and local recipe updates include them only with `cogikyo=on` in `/etc/dctl/machine` (absent means off).
- `dctl update packages` saves unchecked entries from its removal checklist in `extra.lst` under `# official` or `# aur`.

## Local recipes

- Put each `PKGBUILD` in `<pkg>/`; the directory names the package.
- Ship keys for `validpgpkeys` under `<pkg>/keys/pgp/*.asc`.
  A missing fingerprint in the build keyring stops the ISO build before compilation.
- Keep all local recipes in yay's `--ignore`.
  `dctl setup extra` builds local entries with the shared `makepkg.conf` sudo overlay.
- `~/.local/bin/eww` shadows the package built from `eww/`.

To enable `dctl update cmd`'s warn-only release check, add `<pkg>/.nvchecker.toml`.
Name the section for `pkgbase` and set `source = "git"`, the upstream `git` URL and the tag `prefix`.

`librepods-max2` and `cursor-sdk-bridge` pin commits without release checks.
The bridge has no `PKGBUILD`.
Generate `cursor-sdk-bridge/fast-suffix.patch` with plain `git diff` defaults (3 context lines, Myers) to match dctl's patch-ID check.
