package browser

import (
	"cmp"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

var (
	snapshotNamePattern = regexp.MustCompile(`[^A-Za-z0-9._-]+`)
	groupSlugPattern    = regexp.MustCompile(`[^a-z0-9]+`)
)

// Snapshot is the single-source declarative definition of one Firefox window.
type Snapshot struct {
	Name      string         `yaml:"name"`
	Workspace int            `yaml:"workspace,omitempty"`
	Selected  int            `yaml:"selected,omitempty"`
	Pinned    []SnapshotTab  `yaml:"pinned,omitempty"`
	Tabs      []SnapshotItem `yaml:"tabs,omitempty"`
}

// SnapshotTab represents a single tab URL with an optional display title.
// In YAML it accepts either a bare URL string or a {url, title} mapping.
type SnapshotTab struct {
	URL   string `yaml:"url"`
	Title string `yaml:"title,omitempty"`
}

func (t *SnapshotTab) UnmarshalYAML(value *yaml.Node) error {
	if value.Kind == yaml.ScalarNode {
		t.URL = strings.TrimSpace(value.Value)
		return nil
	}
	type rawTab SnapshotTab
	var raw rawTab
	if err := value.Decode(&raw); err != nil {
		return err
	}
	raw.URL = strings.TrimSpace(raw.URL)
	*t = SnapshotTab(raw)
	return nil
}

// SnapshotItem is either a loose tab (URL set) or a tab group (Group set) in tab-bar order.
// In YAML it accepts a bare URL string, a {url, title} tab, or a {group, color, collapsed, tabs} group.
type SnapshotItem struct {
	URL       string        `yaml:"url,omitempty"`
	Title     string        `yaml:"title,omitempty"`
	Group     string        `yaml:"group,omitempty"`
	Color     string        `yaml:"color,omitempty"`
	Collapsed bool          `yaml:"collapsed,omitempty"`
	Tabs      []SnapshotTab `yaml:"tabs,omitempty"`
}

func (i SnapshotItem) IsGroup() bool {
	return strings.TrimSpace(i.Group) != ""
}

func (i *SnapshotItem) UnmarshalYAML(value *yaml.Node) error {
	if value.Kind == yaml.ScalarNode {
		i.URL = strings.TrimSpace(value.Value)
		return nil
	}
	type rawItem SnapshotItem
	var raw rawItem
	if err := value.Decode(&raw); err != nil {
		return err
	}
	raw.URL = strings.TrimSpace(raw.URL)
	raw.Group = strings.TrimSpace(raw.Group)
	*i = SnapshotItem(raw)
	return nil
}

// UnmarshalSnapshot parses a declarative snapshot.yaml.
func UnmarshalSnapshot(data []byte) (Snapshot, error) {
	var snap Snapshot
	if err := yaml.Unmarshal(data, &snap); err != nil {
		return Snapshot{}, err
	}
	return snap, nil
}

// SnapshotFromIPCTabs converts a live Firefox tab list into a Snapshot, skipping hidden tabs.
func SnapshotFromIPCTabs(name string, workspace, selected int, tabs []ipcTab) Snapshot {
	snap := Snapshot{
		Name:      name,
		Workspace: workspace,
	}

	var (
		pinnedTabs   []SnapshotTab
		unpinnedTabs []ipcTab
		oldToNew     = make(map[int]int, len(tabs))
	)
	for i, tab := range tabs {
		if tab.Hidden || strings.TrimSpace(tab.URL) == "" {
			continue
		}
		if tab.Pinned {
			pinnedTabs = append(pinnedTabs, SnapshotTab{URL: tab.URL, Title: tab.Title})
			oldToNew[i+1] = len(pinnedTabs)
		} else {
			unpinnedTabs = append(unpinnedTabs, tab)
			// Final index filled in once pinned count is known.
			oldToNew[i+1] = -len(unpinnedTabs)
		}
	}

	for oldIdx, mapped := range oldToNew {
		if mapped < 0 {
			oldToNew[oldIdx] = len(pinnedTabs) + (-mapped)
		}
	}

	snap.Pinned = pinnedTabs

	var (
		items       []SnapshotItem
		lastGroupID string
	)
	for _, tab := range unpinnedTabs {
		entry := SnapshotTab{URL: tab.URL, Title: tab.Title}
		if tab.GroupID != "" {
			if len(items) > 0 && items[len(items)-1].IsGroup() && lastGroupID == tab.GroupID {
				items[len(items)-1].Tabs = append(items[len(items)-1].Tabs, entry)
				continue
			}
			lastGroupID = tab.GroupID
			items = append(items, SnapshotItem{
				Group:     cmp.Or(tab.Group, tab.GroupID),
				Color:     tab.GroupColor,
				Collapsed: tab.Collapsed,
				Tabs:      []SnapshotTab{entry},
			})
			continue
		}
		lastGroupID = ""
		items = append(items, SnapshotItem{URL: tab.URL, Title: tab.Title})
	}
	snap.Tabs = items

	if mapped, ok := oldToNew[selected]; ok && mapped > 0 {
		snap.Selected = mapped
	} else if total, _ := snap.Stats(); total > 0 {
		snap.Selected = 1
	}

	return snap
}

// FilterCapturedSnapshot drops loose and pinned tabs when the window has any tab group.
// It also strips HTTP(S) query strings and fragments so restored tabs load app defaults.
func FilterCapturedSnapshot(snap Snapshot) Snapshot {
	hasGroups := false
	for _, item := range snap.Tabs {
		if item.IsGroup() && len(item.Tabs) > 0 {
			hasGroups = true
			break
		}
	}

	out := Snapshot{
		Name:      snap.Name,
		Workspace: snap.Workspace,
	}

	if !hasGroups {
		for _, p := range snap.Pinned {
			if u := cleanSnapshotURL(p.URL); u != "" {
				out.Pinned = append(out.Pinned, SnapshotTab{URL: u, Title: p.Title})
			}
		}
	}

	oldIdx := len(snap.Pinned)
	newIdx := len(out.Pinned)
	mappedSelected := 0
	if !hasGroups && snap.Selected >= 1 && snap.Selected <= len(snap.Pinned) {
		mappedSelected = snap.Selected
	}

	for _, item := range snap.Tabs {
		if item.IsGroup() {
			var cleanTabs []SnapshotTab
			for _, t := range item.Tabs {
				oldIdx++
				if u := cleanSnapshotURL(t.URL); u != "" {
					cleanTabs = append(cleanTabs, SnapshotTab{URL: u, Title: t.Title})
					newIdx++
					if oldIdx == snap.Selected {
						mappedSelected = newIdx
					}
				}
			}
			if len(cleanTabs) > 0 {
				out.Tabs = append(out.Tabs, SnapshotItem{
					Group:     item.Group,
					Color:     item.Color,
					Collapsed: item.Collapsed,
					Tabs:      cleanTabs,
				})
			}
			continue
		}

		oldIdx++
		if hasGroups {
			continue
		}
		if u := cleanSnapshotURL(item.URL); u != "" {
			newIdx++
			if oldIdx == snap.Selected {
				mappedSelected = newIdx
			}
			out.Tabs = append(out.Tabs, SnapshotItem{URL: u, Title: item.Title})
		}
	}

	if mappedSelected > 0 {
		out.Selected = mappedSelected
	} else {
		out.Selected = firstUncollapsedTabIndex(out)
	}
	return out
}

func firstUncollapsedTabIndex(s Snapshot) int {
	idx := 0
	for _, p := range s.Pinned {
		if strings.TrimSpace(p.URL) != "" {
			return 1
		}
	}
	for _, item := range s.Tabs {
		if item.IsGroup() {
			for _, t := range item.Tabs {
				if strings.TrimSpace(t.URL) == "" {
					continue
				}
				idx++
				if !item.Collapsed {
					return idx
				}
			}
			continue
		}
		if strings.TrimSpace(item.URL) != "" {
			idx++
			return idx
		}
	}
	if idx > 0 {
		return 1
	}
	return 0
}

func cleanSnapshotURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return raw
	}
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	u.RawFragment = ""
	return u.String()
}

// Stats returns the total tab count and non-empty group count in s.
func (s Snapshot) Stats() (tabs, groups int) {
	tabs += len(s.Pinned)
	for _, item := range s.Tabs {
		if item.IsGroup() {
			n := 0
			for _, t := range item.Tabs {
				if strings.TrimSpace(t.URL) != "" {
					n++
				}
			}
			if n > 0 {
				groups++
				tabs += n
			}
		} else if strings.TrimSpace(item.URL) != "" {
			tabs++
		}
	}
	return tabs, groups
}

// GroupNames returns the ordered names of all non-empty tab groups in s.
func (s Snapshot) GroupNames() []string {
	var names []string
	for _, item := range s.Tabs {
		if item.IsGroup() && len(item.Tabs) > 0 {
			names = append(names, item.Group)
		}
	}
	return names
}

// FindGroup locates a tab group by case-insensitive name and returns it with its stable group ID.
func (s Snapshot) FindGroup(name string) (SnapshotItem, string, bool) {
	want := strings.TrimSpace(name)
	if want == "" {
		return SnapshotItem{}, "", false
	}
	ids := s.groupIDs()
	for i, item := range s.Tabs {
		if item.IsGroup() && strings.EqualFold(item.Group, want) {
			return item, ids[i], true
		}
	}
	return SnapshotItem{}, "", false
}

func (s Snapshot) groupIDs() []string {
	ids := make([]string, len(s.Tabs))
	taken := make(map[string]bool)
	prefix := "hyprd-" + cmp.Or(groupSlug(s.Name), "snapshot") + "-"
	for i, item := range s.Tabs {
		if !item.IsGroup() || !slices.ContainsFunc(item.Tabs, func(t SnapshotTab) bool {
			return strings.TrimSpace(t.URL) != ""
		}) {
			continue
		}
		base := prefix + cmp.Or(groupSlug(item.Group), "group")
		id := base
		for n := 2; taken[id]; n++ {
			id = fmt.Sprintf("%s-%d", base, n)
		}
		taken[id] = true
		ids[i] = id
	}
	return ids
}

func groupSlug(name string) string {
	return strings.Trim(groupSlugPattern.ReplaceAllString(strings.ToLower(name), "-"), "-")
}

// ToWindowState builds the Firefox SessionStore window object applied by firefox.cfg.
func (s Snapshot) ToWindowState() map[string]any {
	var (
		tabs             []map[string]any
		groups           []map[string]any
		firstUncollapsed int
		ids              = s.groupIDs()
	)

	for _, p := range s.Pinned {
		if strings.TrimSpace(p.URL) == "" {
			continue
		}
		tabs = append(tabs, map[string]any{
			"entries": []map[string]string{{"url": p.URL, "title": cmp.Or(p.Title, p.URL)}},
			"index":   1,
			"pinned":  true,
		})
		if firstUncollapsed == 0 {
			firstUncollapsed = len(tabs)
		}
	}

	for i, item := range s.Tabs {
		if item.IsGroup() {
			var valid []SnapshotTab
			for _, t := range item.Tabs {
				if strings.TrimSpace(t.URL) != "" {
					valid = append(valid, t)
				}
			}
			if len(valid) == 0 {
				continue
			}
			gid := ids[i]
			groups = append(groups, map[string]any{
				"id":        gid,
				"name":      item.Group,
				"color":     cmp.Or(item.Color, "blue"),
				"collapsed": item.Collapsed,
			})
			for _, t := range valid {
				tabs = append(tabs, map[string]any{
					"entries": []map[string]string{{"url": t.URL, "title": cmp.Or(t.Title, t.URL)}},
					"index":   1,
					"groupId": gid,
				})
				if !item.Collapsed && firstUncollapsed == 0 {
					firstUncollapsed = len(tabs)
				}
			}
			continue
		}

		if strings.TrimSpace(item.URL) == "" {
			continue
		}
		tabs = append(tabs, map[string]any{
			"entries": []map[string]string{{"url": item.URL, "title": cmp.Or(item.Title, item.URL)}},
			"index":   1,
		})
		if firstUncollapsed == 0 {
			firstUncollapsed = len(tabs)
		}
	}

	if len(tabs) == 0 {
		tabs = append(tabs, map[string]any{
			"entries": []map[string]string{{"url": firefoxNewtab + "/", "title": "New Tab"}},
			"index":   1,
		})
	}

	selected := s.Selected
	if selected < 1 || selected > len(tabs) {
		selected = cmp.Or(firstUncollapsed, 1)
	}

	window := map[string]any{
		"tabs":     tabs,
		"selected": selected,
		"extData":  map[string]string{layoutExtDataKey: s.Name},
	}
	if len(groups) > 0 {
		window["groups"] = groups
	}
	return window
}

func loadSnapshot(name string) (Snapshot, string, error) {
	dir, err := resolveSnapshotDir(name)
	if err != nil {
		return Snapshot{}, "", err
	}
	data, err := os.ReadFile(filepath.Join(dir, "snapshot.yaml"))
	if err != nil {
		return Snapshot{}, "", err
	}
	snap, err := UnmarshalSnapshot(data)
	if err != nil {
		return Snapshot{}, "", fmt.Errorf("parse snapshot %q: %w", name, err)
	}
	if snap.Name == "" {
		slug, err := slugifySnapshotName(name)
		if err != nil {
			return Snapshot{}, "", err
		}
		snap.Name = slug
	}
	return snap, dir, nil
}

func writeSnapshotFile(snap Snapshot) (string, error) {
	slug, err := slugifySnapshotName(snap.Name)
	if err != nil {
		return "", err
	}
	snap.Name = slug

	root, err := repoSessionsRoot()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, slug)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	data, err := yaml.Marshal(snap)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, "snapshot.yaml"), data, 0o644); err != nil {
		return "", err
	}
	return dir, nil
}

func snapshotExists(name string) bool {
	_, err := resolveSnapshotDir(name)
	return err == nil
}

func resolveSnapshotDir(name string) (string, error) {
	slug, err := slugifySnapshotName(name)
	if err != nil {
		return "", err
	}
	root, err := repoSessionsRoot()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, slug)
	if !fileExists(filepath.Join(dir, "snapshot.yaml")) {
		return "", fmt.Errorf("no snapshot found for %q", slug)
	}
	return dir, nil
}

func repoSessionsRoot() (string, error) {
	if dotfiles := strings.TrimSpace(os.Getenv("DOTFILES")); dotfiles != "" {
		return filepath.Join(dotfiles, "cmds", "internal", "hyprd", "browser", "sessions"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "dotfiles", "cmds", "internal", "hyprd", "browser", "sessions"), nil
}

func slugifySnapshotName(name string) (string, error) {
	slug := strings.Trim(snapshotNamePattern.ReplaceAllString(strings.TrimSpace(name), "-"), "-")
	if slug == "" {
		return "", fmt.Errorf("snapshot name must contain at least one visible character")
	}
	return slug, nil
}
