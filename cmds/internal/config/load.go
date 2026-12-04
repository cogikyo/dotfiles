package config

// load.go loads daemon YAML files and applies each daemon's fallback policy on error.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// Load returns the combined configuration for local daemons.
//
// Errors are logged to stderr and never fatal.
func Load() *Config {
	return &Config{
		Eww:    LoadEww(),
		Hypr:   LoadHypr(),
		Newtab: LoadNewtab(),
	}
}

// LoadEww loads ewwd config from $HOME/dotfiles/cmds/config/ewwd.yaml.
func LoadEww() EwwConfig {
	cfg := DefaultEww()
	if err := loadYAMLFile(ConfigPath("ewwd"), &cfg); err != nil {
		logConfigError("ewwd", err)
	}
	return cfg
}

// LoadHypr loads hyprd config from $HOME/dotfiles/cmds/config/hyprd.yaml.
//
// Most values must be set in the YAML; browser snapshot entries have restore defaults.
// Sound and app maps are lowercased for case-insensitive libnotify matching.
func LoadHypr() HyprConfig {
	var cfg HyprConfig
	if err := loadYAMLFile(ConfigPath("hyprd"), &cfg); err != nil {
		logConfigError("hyprd", err)
	}
	warnMissing(&cfg)
	cfg.Notify.AppSounds = lowercaseKeys(cfg.Notify.AppSounds)
	cfg.Notify.ActionFocusApps = lowercaseKeys(cfg.Notify.ActionFocusApps)
	cfg.Notify.StackApps = lowercaseSlice(cfg.Notify.StackApps)
	cfg.Notify.Hidden = lowercaseKeys(cfg.Notify.Hidden)
	for app, needles := range cfg.Notify.Hidden {
		cfg.Notify.Hidden[app] = lowercaseSlice(needles)
	}
	cfg.Notify.SilentApps = lowercaseSlice(cfg.Notify.SilentApps)
	cfg.Notify.KittySilentPatterns = lowercaseSlice(cfg.Notify.KittySilentPatterns)
	return cfg
}

// LoadNewtab returns newtab defaults (no YAML; Firefox DB is resolved at runtime).
func LoadNewtab() NewtabConfig {
	return DefaultNewtab()
}

func loadYAMLFile(relPath string, dst any) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(home, relPath))
	if err != nil {
		return err
	}
	return yaml.Unmarshal(data, dst)
}

func logConfigError(section string, err error) {
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	fmt.Fprintf(os.Stderr, "cmds: %s config error: %v\n", section, err)
}

func warnMissing(cfg *HyprConfig) {
	warn := func(section string) {
		fmt.Fprintf(os.Stderr, "hyprd: warning: %q section missing from config\n", section)
	}
	if cfg.Background.Display == "" {
		warn("background")
	}
	if cfg.Init.NetworkTimeout == 0 {
		warn("init")
	}
	if cfg.Notify.AgentEvents == nil {
		warn("notify.agent_events")
	}
	if cfg.Notify.Styles == nil {
		warn("notify.styles")
	}
	if cfg.Notify.Urgency == nil {
		warn("notify.urgency")
	}
	if len(cfg.Displays) == 0 {
		warn("displays")
	}
	for i, profile := range cfg.Displays {
		warnProfile := func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, "hyprd: warning: displays[%d] %q: "+format+"\n", append([]any{i, profile.Name}, args...)...)
		}
		if profile.Name == "" {
			warnProfile("missing name")
		}
		if profile.Eww != LayoutFull && profile.Eww != LayoutCompact {
			warnProfile("eww %q is not full or compact", profile.Eww)
		}
		if profile.FontSize <= 0 {
			warnProfile("missing font_size")
		}
		if i == len(cfg.Displays)-1 && profile.Match != (DisplayMatch{}) {
			warnProfile("is the fallback, so its match is ignored")
		}
		for _, mode := range []struct {
			name    string
			presets SplitPresets
		}{{"normal", profile.Split.Normal}, {"share", profile.Split.Share}} {
			for _, name := range splitPresetNames {
				ratio := mode.presets.Get(name)
				if ratio == "" && name != "even" && name != "wide" {
					continue
				}
				if f, err := strconv.ParseFloat(ratio, 64); err != nil || f <= 0 || f >= 1 {
					warnProfile("split.%s.%s %q is not a ratio in (0, 1)", mode.name, name, ratio)
				}
			}
		}
	}
	warnPreset := func(key, preset string) {
		if preset != "" && !slices.Contains(splitPresetNames, preset) {
			fmt.Fprintf(os.Stderr, "hyprd: warning: split.%s %q is not a split preset\n", key, preset)
		}
	}
	warnPreset("default", cfg.Split.Default)
	for ws, preset := range cfg.Split.Workspaces {
		warnPreset(fmt.Sprintf("workspaces.%d", ws), preset)
	}
}

func lowercaseKeys[V any](m map[string]V) map[string]V {
	out := make(map[string]V, len(m))
	for k, v := range m {
		out[strings.ToLower(k)] = v
	}
	return out
}

func lowercaseSlice(s []string) []string {
	out := make([]string, len(s))
	for i, v := range s {
		out[i] = strings.ToLower(v)
	}
	return out
}
