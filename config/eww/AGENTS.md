# eww

- Include widgets in `eww.yuck` and import styles in `eww.scss`.
- Use `hyprd subscribe` for workspaces and notifications, `ewwd subscribe` for [ewwd signals](../../cmds/cmd/ewwd/README.md).
  - Extract `.data` from each JSON event with `jq --unbuffered`.
  - Change ewwd providers in `../../cmds/internal/ewwd/providers/`.
- Match Yuck `defwindow` names to `../../cmds/config/ewwd.yaml` → `windows.{full,compact}`.

`bar` reserves no space.
For each `displays[]` profile with `eww: compact` in `../../cmds/config/hyprd.yaml`, keep `bar` within the top gap (the first value of `gaps_out.normal`).
