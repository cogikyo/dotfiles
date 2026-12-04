package browser

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"dotfiles/cmds/internal/config"
	"dotfiles/cmds/internal/hyprd/state"

	"gopkg.in/yaml.v3"
)

func TestDeclarativeSnapshotRoundTripAndWindowState(t *testing.T) {
	input := `
name: apps
workspace: 4
tabs:
  - group: collapsed-first
    color: blue
    collapsed: true
    tabs:
      - https://a.example/
      - url: https://b.example/
        title: B Page
  - https://loose.example/
  - group: active-group
    color: green
    tabs:
      - url: https://c.example/
        title: C Page
`
	snap, err := UnmarshalSnapshot([]byte(input))
	if err != nil {
		t.Fatalf("UnmarshalSnapshot: %v", err)
	}
	tabs, groups := snap.Stats()
	if tabs != 4 || groups != 2 {
		t.Fatalf("Stats() = (%d, %d), want (4, 2)", tabs, groups)
	}
	if !slices.Equal(snap.GroupNames(), []string{"collapsed-first", "active-group"}) {
		t.Fatalf("GroupNames() = %v", snap.GroupNames())
	}

	ws := snap.ToWindowState()
	// Selected was omitted and first group is collapsed, so loose tab (index 3) should be picked.
	if got := ws["selected"]; got != 3 {
		t.Fatalf("selected = %v, want 3 (first uncollapsed tab)", got)
	}
	extData, _ := ws["extData"].(map[string]string)
	if extData[layoutExtDataKey] != "apps" {
		t.Fatalf("extData[%q] = %q, want %q", layoutExtDataKey, extData[layoutExtDataKey], "apps")
	}

	rawTabs, _ := ws["tabs"].([]map[string]any)
	if len(rawTabs) != 4 {
		t.Fatalf("len(tabs) = %d, want 4", len(rawTabs))
	}
	if rawTabs[0]["groupId"] == "" || rawTabs[0]["groupId"] != rawTabs[1]["groupId"] {
		t.Fatalf("expected tabs 0 and 1 in same group: %#v %#v", rawTabs[0], rawTabs[1])
	}
	if _, grouped := rawTabs[2]["groupId"]; grouped {
		t.Fatalf("expected loose tab 2 ungrouped: %#v", rawTabs[2])
	}
	if rawTabs[3]["groupId"] == "" || rawTabs[3]["groupId"] == rawTabs[0]["groupId"] {
		t.Fatalf("expected tab 3 in distinct group: %#v", rawTabs[3])
	}

	out, err := yaml.Marshal(snap)
	if err != nil {
		t.Fatalf("yaml.Marshal: %v", err)
	}
	reparsed, err := UnmarshalSnapshot(out)
	if err != nil {
		t.Fatalf("reparse: %v", err)
	}
	if rt, rg := reparsed.Stats(); rt != 4 || rg != 2 {
		t.Fatalf("reparsed Stats() = (%d, %d), want (4, 2)", rt, rg)
	}
}

func TestRepoSnapshotsAndHyprdConfig(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("abs root: %v", err)
	}
	t.Setenv("DOTFILES", root)

	data, err := os.ReadFile(filepath.Join(root, "cmds", "config", "hyprd.yaml"))
	if err != nil {
		t.Fatalf("read hyprd.yaml: %v", err)
	}
	var cfg config.HyprConfig
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		t.Fatalf("parse hyprd.yaml: %v", err)
	}

	initSessions := cfg.Sessions.InitSessions()
	if len(initSessions) < 5 {
		t.Fatalf("expected at least 5 init sessions, got %d", len(initSessions))
	}
	for _, s := range initSessions {
		if s.Browser.Snapshot == "" {
			t.Fatalf("init session %q (ws%d) has no browser snapshot configured", s.Name, s.Workspace)
		}
		snap, _, err := loadSnapshot(s.Browser.Snapshot)
		if err != nil {
			t.Fatalf("loadSnapshot(%q) for init session %q: %v", s.Browser.Snapshot, s.Name, err)
		}
		tabs, _ := snap.Stats()
		if tabs == 0 {
			t.Fatalf("snapshot %q has 0 tabs", s.Browser.Snapshot)
		}
	}
}

func TestLiveIPCRestoreAndGroupRestore(t *testing.T) {
	dir := t.TempDir()
	sockPath := filepath.Join(dir, "hyprd-firefox.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	var seenOps []string
	var lastGroup string
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadBytes('\n')
			var req map[string]any
			_ = json.Unmarshal(line, &req)
			op, _ := req["op"].(string)
			seenOps = append(seenOps, op)

			var resp map[string]any
			switch op {
			case "ping":
				resp = map[string]any{"ok": true, "pid": 4242, "ready": true, "windows": 1}
			case "windows":
				resp = map[string]any{
					"ok": true,
					"windows": []map[string]any{{
						"windowId": "window1",
						"layout":   "demo",
						"title":    "Demo — Firefox Developer Edition",
						"active":   true,
						"selected": 1,
						"tabs": []map[string]any{{
							"url":        "https://local.test/",
							"title":      "Local",
							"groupId":    "g1",
							"group":      "local",
							"groupColor": "blue",
						}},
					}},
				}
			case "apply":
				resp = map[string]any{
					"ok":       true,
					"windowId": "window2",
					"layout":   req["layout"],
					"title":    "Demo — Firefox Developer Edition",
					"created":  true,
				}
			case "restore-group":
				grp, _ := req["group"].(map[string]any)
				lastGroup, _ = grp["name"].(string)
				tabs, _ := grp["tabs"].([]any)
				resp = map[string]any{
					"ok":       true,
					"windowId": "window1",
					"group":    lastGroup,
					"tabs":     len(tabs),
				}
			default:
				resp = map[string]any{"ok": true}
			}
			out, _ := json.Marshal(resp)
			_, _ = conn.Write(append(out, '\n'))
			_ = conn.Close()
		}
	}()

	fakeDotfiles := t.TempDir()
	t.Setenv("DOTFILES", fakeDotfiles)
	snapDir := filepath.Join(fakeDotfiles, "cmds", "internal", "hyprd", "browser", "sessions", "demo")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	snapYAML := `
name: demo
workspace: 4
tabs:
  - group: local
    color: blue
    tabs:
      - https://local.test/
      - https://local.test/api
  - group: prod
    color: green
    collapsed: true
    tabs:
      - https://prod.test/
`
	if err := os.WriteFile(filepath.Join(snapDir, "snapshot.yaml"), []byte(snapYAML), 0o644); err != nil {
		t.Fatal(err)
	}

	st := state.NewState(&config.HyprConfig{})
	b := &Browser{state: st, socketPath: sockPath}

	res, err := b.RestoreSnapshot("demo", RestoreOptions{})
	if err != nil {
		t.Fatalf("RestoreSnapshot: %v", err)
	}
	if res != `restored "demo" (ws4, 3 tabs, 2 groups)` {
		t.Fatalf("unexpected restore output: %q", res)
	}
	tracked, ok := st.GetBrowserLayout("demo")
	if !ok || tracked.WindowID != "window2" || tracked.Workspace != 4 {
		t.Fatalf("tracked layout = %#v (ok=%t)", tracked, ok)
	}

	grpRes, err := b.RestoreSnapshot("demo", RestoreOptions{Group: "PROD"})
	if err != nil {
		t.Fatalf("RestoreSnapshot(--group): %v", err)
	}
	if lastGroup != "prod" || grpRes != `restored group "prod" in "demo" (1 tabs)` {
		t.Fatalf("group restore = %q (lastGroup=%q)", grpRes, lastGroup)
	}

	if _, err := b.RestoreSnapshot("demo", RestoreOptions{Group: "missing"}); err == nil {
		t.Fatalf("expected error for unknown group")
	}

	winList, err := b.Execute("windows")
	if err != nil {
		t.Fatalf("windows: %v", err)
	}
	if winList == "" {
		t.Fatalf("expected non-empty windows output")
	}
	if !slices.Contains(seenOps, "apply") || !slices.Contains(seenOps, "restore-group") || !slices.Contains(seenOps, "windows") {
		t.Fatalf("unexpected IPC ops: %v", seenOps)
	}
}

func TestStateBrowserLayoutLifecycle(t *testing.T) {
	st := state.NewState(&config.HyprConfig{})
	st.SetBrowserLayout("leadpier", state.BrowserLayoutWindow{Address: "0xaaa", WindowID: "window1", Workspace: 3})
	st.SetBrowserLayout("cogikyo", state.BrowserLayoutWindow{Address: "0xbbb", WindowID: "window2", Workspace: 4})

	// Persists across rebuild JSON round-trip.
	raw, err := st.JSON()
	if err != nil {
		t.Fatal(err)
	}
	restored := state.NewState(&config.HyprConfig{})
	if err := restored.Restore(raw); err != nil {
		t.Fatal(err)
	}
	got, ok := restored.GetBrowserLayout("leadpier")
	if !ok || got.Address != "0xaaa" || got.WindowID != "window1" {
		t.Fatalf("restored leadpier = %#v (ok=%t)", got, ok)
	}

	restored.SetBrowserLayout("dotfiles", state.BrowserLayoutWindow{Address: "0xaaa", WindowID: "window1", Workspace: 5})
	if _, ok := restored.GetBrowserLayout("leadpier"); ok {
		t.Fatalf("expected leadpier cleared when window reassigned")
	}

	restored.ClearWindowState("0xaaa")
	if _, ok := restored.GetBrowserLayout("dotfiles"); ok {
		t.Fatalf("expected dotfiles cleared on ClearWindowState")
	}
	if _, ok := restored.GetBrowserLayout("cogikyo"); !ok {
		t.Fatalf("expected cogikyo unaffected by closing 0xaaa")
	}
}

func TestFilterCapturedSnapshotGroupsOnlyAndCleanURLs(t *testing.T) {
	raw := Snapshot{
		Name:      "work",
		Workspace: 3,
		Selected:  3, // points to a temporary ungrouped tab
		Pinned: []SnapshotTab{
			{URL: "https://pinned.example/?foo=1", Title: "Pinned"},
		},
		Tabs: []SnapshotItem{
			{
				Group:     "local",
				Color:     "blue",
				Collapsed: true,
				Tabs: []SnapshotTab{
					{URL: "https://localhost:4000/dashboard?date=today#top", Title: "Local"},
				},
			},
			{URL: "https://temp.example/search?q=junk", Title: "Temp"},
			{
				Group: "prod",
				Color: "green",
				Tabs: []SnapshotTab{
					{URL: "https://beta.leadpier.com/dashboard?tab=1", Title: "Prod"},
				},
			},
		},
	}

	got := FilterCapturedSnapshot(raw)
	if len(got.Pinned) != 0 {
		t.Fatalf("expected pinned dropped when groups exist, got %#v", got.Pinned)
	}
	if len(got.Tabs) != 2 || !got.Tabs[0].IsGroup() || !got.Tabs[1].IsGroup() {
		t.Fatalf("expected only 2 groups kept, got %#v", got.Tabs)
	}
	if got.Tabs[0].Tabs[0].URL != "https://localhost:4000/dashboard" {
		t.Fatalf("group 0 url not cleaned: %q", got.Tabs[0].Tabs[0].URL)
	}
	if got.Tabs[1].Tabs[0].URL != "https://beta.leadpier.com/dashboard" {
		t.Fatalf("group 1 url not cleaned: %q", got.Tabs[1].Tabs[0].URL)
	}
	// Selected pointed to dropped temp tab, so should pick first tab in uncollapsed group ("prod" = index 2).
	if got.Selected != 2 {
		t.Fatalf("selected = %d, want 2 (first uncollapsed grouped tab)", got.Selected)
	}

	noGroups := Snapshot{
		Name:     "type",
		Selected: 1,
		Tabs: []SnapshotItem{
			{URL: "https://monkeytype.com/?utm=1#test", Title: "Monkeytype"},
		},
	}
	gotNoGroups := FilterCapturedSnapshot(noGroups)
	if len(gotNoGroups.Tabs) != 1 || gotNoGroups.Tabs[0].URL != "https://monkeytype.com/" {
		t.Fatalf("no-group snapshot = %#v", gotNoGroups)
	}
}
