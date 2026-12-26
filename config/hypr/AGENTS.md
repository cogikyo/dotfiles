# hypr

Use Lua `hl.*`, not `hyprland.conf`.
`.luarc.json` points LuaLS at `/usr/share/hypr/stubs`.
Check the loaded config with read-only `hyprctl configerrors`.

- Match `binds.lua` verbs to `../../cmds/cmd/hyprd/{main,daemon}.go`.
- Keep the `Corne: ` description prefix on all Corne binds.
  `../../cmds/cmd/keys/hyprland.go` uses it to hide them from the Svalboard viewer.
- `hyprd tab` sends Alt+N and Alt+Shift+N.
  `../../system/usr/lib/firefox-developer-edition/firefox.cfg` replaces Firefox's Alt+1–8 bindings to handle them.
- Configure lock triggers here, supervision in [hyprd](../../cmds/internal/hyprd/session/lock.go) and the UI in `../quickshell/lock/`.

## Displays

`hyprland.lua` assumes the internal panel is `eDP-1` and disables it whenever an external monitor is connected.

To fit Kitty's cell grid, change `general.gaps_out`, `master.mfact` and `floatSize` together with the fallback `tv` profile in `../../cmds/config/hyprd.yaml` → `displays` and cell sizes in `../kitty/kitty.conf`.
Hyprd overrides gaps, `mfact` and shadow `range`, `color` and `color_inactive` from the active profile.
`floatSize` stays fitted to `tv` on every screen.
