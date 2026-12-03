package main

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

const (
	matrixRows = 10
	matrixCols = 6

	kcNo        uint16 = 0x0000
	kcTrns      uint16 = 0x0001
	kcEnter     uint16 = 0x0028
	kcEscape    uint16 = 0x0029
	kcBspace    uint16 = 0x002A
	kcTab       uint16 = 0x002B
	kcSpace     uint16 = 0x002C
	kcDelete    uint16 = 0x004C
	kcLCtrl     uint16 = 0x00E0
	kcLShift    uint16 = 0x00E1
	kcLAlt      uint16 = 0x00E2
	kcLGui      uint16 = 0x00E3
	kcRCtrl     uint16 = 0x00E4
	kcRShift    uint16 = 0x00E5
	kcRAlt      uint16 = 0x00E6
	kcRGui      uint16 = 0x00E7
	vialMagic          = 240
	qkModsMax   uint16 = 0x1FFF
	qkModTapMin uint16 = 0x2000
	qkModTapMax uint16 = 0x3FFF
	qkLyrTapMin uint16 = 0x4000
	qkLyrTapMax uint16 = 0x4FFF
)

type Keymap struct {
	Layers [][matrixRows][matrixCols]uint16
}

func (km *Keymap) CreditLayer(row, col int, kc uint16) (int, bool) {
	if km == nil || row < 0 || row >= matrixRows || col < 0 || col >= matrixCols {
		return 0, false
	}
	if kc == kcNo || kc == kcTrns {
		return 0, false
	}
	for l := range km.Layers {
		if km.Layers[l][row][col] == kc {
			return l, true
		}
	}
	return 0, false
}

func (km *Keymap) Diff(vil *Keymap) []string {
	drift := []string{}
	if km == nil || vil == nil {
		return drift
	}
	n := min(len(km.Layers), len(vil.Layers))
	for l := range n {
		for r := range matrixRows {
			for c := range matrixCols {
				if km.Layers[l][r][c] != vil.Layers[l][r][c] {
					drift = append(drift, fmt.Sprintf("%d:%d,%d", l, r, c))
				}
			}
		}
	}
	sort.Strings(drift)
	return drift
}

func loadVilKeymap(path string) (*Keymap, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var raw struct {
		Layout [][][]any `json:"layout"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	km := &Keymap{Layers: make([][matrixRows][matrixCols]uint16, len(raw.Layout))}
	for l, rows := range raw.Layout {
		for r := 0; r < len(rows) && r < matrixRows; r++ {
			for c := 0; c < len(rows[r]) && c < matrixCols; c++ {
				km.Layers[l][r][c] = parseVilCell(rows[r][c])
			}
		}
	}
	return km, nil
}

func parseVilCell(v any) uint16 {
	switch x := v.(type) {
	case float64:
		if x < 0 {
			return kcNo
		}
		return uint16(x)
	case string:
		return parseQMKString(x)
	default:
		return kcNo
	}
}

func parseQMKString(s string) uint16 {
	s = strings.TrimSpace(s)
	if s == "" || s == "-1" {
		return kcNo
	}
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") {
		if n, err := strconv.ParseUint(s[2:], 16, 16); err == nil {
			return uint16(n)
		}
		return kcNo
	}
	if n, err := strconv.ParseUint(s, 10, 16); err == nil {
		return uint16(n)
	}
	if alias, ok := qmkAliases[s]; ok {
		s = alias
	}
	if code, ok := qmkBasicCodes[s]; ok {
		return code
	}
	if strings.HasPrefix(s, "USER") {
		if n, err := strconv.ParseUint(s[4:], 10, 16); err == nil && n < 64 {
			return 0x7E00 + uint16(n)
		}
	}
	if strings.HasPrefix(s, "M") && len(s) > 1 {
		if n, err := strconv.ParseUint(s[1:], 10, 16); err == nil && n < 256 {
			return 0x7700 + uint16(n)
		}
	}
	open := strings.IndexByte(s, '(')
	if open <= 0 || !strings.HasSuffix(s, ")") {
		return kcNo
	}
	fn := s[:open]
	args := splitQMKArgs(s[open+1 : len(s)-1])

	if base, ok := qmkLayerOpBase[fn]; ok && len(args) == 1 {
		if n, err := strconv.ParseUint(args[0], 10, 16); err == nil && n < 32 {
			return base + uint16(n)
		}
	}
	switch fn {
	case "TD":
		if len(args) == 1 {
			if n, err := strconv.ParseUint(args[0], 10, 16); err == nil && n < 256 {
				return 0x5700 + uint16(n)
			}
		}
	case "OSM":
		if len(args) == 1 {
			if m, ok := parseQMKModExpr(args[0]); ok {
				return 0x52A0 + uint16(m)
			}
		}
	case "LM":
		if len(args) == 2 {
			layer, err := strconv.ParseUint(args[0], 10, 16)
			m, ok := parseQMKModExpr(args[1])
			if err == nil && ok && layer < 16 {
				return 0x5000 | (uint16(layer) << 5) | uint16(m)
			}
		}
	case "MT":
		if len(args) == 2 {
			if m, ok := parseQMKModExpr(args[0]); ok {
				inner := parseQMKString(args[1])
				return 0x2000 | (uint16(m) << 8) | (inner & 0xFF)
			}
		}
	case "LT":
		if len(args) == 2 {
			if layer, err := strconv.ParseUint(args[0], 10, 16); err == nil && layer < 16 {
				inner := parseQMKString(args[1])
				return 0x4000 | (uint16(layer) << 8) | (inner & 0xFF)
			}
		}
	}
	if strings.HasPrefix(fn, "LT") && len(fn) > 2 && len(args) == 1 {
		if layer, err := strconv.ParseUint(fn[2:], 10, 16); err == nil && layer < 16 {
			inner := parseQMKString(args[0])
			return 0x4000 | (uint16(layer) << 8) | (inner & 0xFF)
		}
	}
	if w, ok := qmkWrappers[fn]; ok && len(args) == 1 {
		inner := parseQMKString(args[0])
		if w.tap {
			return 0x2000 | (uint16(w.mods) << 8) | (inner & 0xFF)
		}
		if inner <= qkModsMax {
			return (uint16(w.mods) << 8) | inner
		}
	}
	return kcNo
}

func splitQMKArgs(rest string) []string {
	var out []string
	depth, start := 0, 0
	for i := range len(rest) {
		switch rest[i] {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, strings.TrimSpace(rest[start:i]))
				start = i + 1
			}
		}
	}
	out = append(out, strings.TrimSpace(rest[start:]))
	return out
}

func parseQMKModExpr(expr string) (uint8, bool) {
	var out uint8
	for part := range strings.SplitSeq(expr, "|") {
		p := strings.TrimSpace(part)
		if m, ok := qmkModExprNames[p]; ok {
			out |= m
		} else if n, err := strconv.ParseUint(p, 0, 8); err == nil {
			out |= uint8(n)
		} else {
			return 0, false
		}
	}
	return out, true
}

func qmkBitsToMods(bits uint8) mods {
	var m mods
	if bits&0x01 != 0 {
		m |= ctrl
	}
	if bits&0x02 != 0 {
		m |= shift
	}
	if bits&0x04 != 0 {
		m |= alt
	}
	if bits&0x08 != 0 {
		m |= super
	}
	return m
}

func basicModBit(base uint16) mods {
	switch base {
	case kcLCtrl, kcRCtrl:
		return ctrl
	case kcLShift, kcRShift:
		return shift
	case kcLAlt, kcRAlt:
		return alt
	case kcLGui, kcRGui:
		return super
	default:
		return 0
	}
}

// resolveKeycode treats a mod-tap or layer-tap with tapCount 0 as a hold.
func resolveKeycode(kc uint16, tapCount uint8) (base uint16, embedded mods, modOnly bool) {
	switch {
	case kc >= qkModTapMin && kc <= qkModTapMax:
		m := qmkBitsToMods(uint8((kc >> 8) & 0x1F))
		if tapCount == 0 {
			return 0, m, true
		}
		return kc & 0xFF, 0, false
	case kc >= qkLyrTapMin && kc <= qkLyrTapMax:
		if tapCount == 0 {
			return 0, 0, false
		}
		return kc & 0xFF, 0, false
	case kc <= qkModsMax:
		embedded = qmkBitsToMods(uint8((kc >> 8) & 0x1F))
		base = kc & 0xFF
		if bm := basicModBit(base); bm != 0 {
			return base, embedded | bm, true
		}
		return base, embedded, false
	default:
		return 0, 0, false
	}
}

func isPrintableUsage(base uint16) bool {
	switch {
	case base >= 0x04 && base <= 0x27: // A-Z, 1-0
		return true
	case base == kcSpace:
		return true
	case base >= 0x2D && base <= 0x38: // - = [ ] \ nonus# ; ' ` , . /
		return true
	case base == 0x64: // non-US backslash
		return true
	case base >= 0x54 && base <= 0x63 && base != 0x58: // keypad ops/digits except KP_ENTER
		return true
	default:
		return false
	}
}

func isNavigationUsage(base uint16) bool {
	switch base {
	case kcEnter, kcEscape, kcTab, 0x58: // Enter, Esc, Tab, KP_ENTER
		return true
	case 0x49, 0x4A, 0x4B, kcDelete, 0x4D, 0x4E, 0x4F, 0x50, 0x51, 0x52: // Ins..Up
		return true
	default:
		return false
	}
}

func chordFromUsage(base uint16, active mods) (Chord, bool) {
	sym, ok := usageKeysym[base]
	if !ok {
		return Chord{}, false
	}
	return Chord{Mods: active.names(), Key: sym}, true
}

var qmkLayerOpBase = map[string]uint16{
	"TO":  0x5200,
	"MO":  0x5220,
	"DF":  0x5240,
	"TG":  0x5260,
	"OSL": 0x5280,
	"TT":  0x52C0,
	"PDF": 0x52E0,
}

var qmkModExprNames = map[string]uint8{
	"MOD_LCTL": 0x01, "MOD_LSFT": 0x02, "MOD_LALT": 0x04, "MOD_LGUI": 0x08,
	"MOD_RCTL": 0x11, "MOD_RSFT": 0x12, "MOD_RALT": 0x14, "MOD_RGUI": 0x18,
	"MOD_MEH": 0x07, "MOD_HYPR": 0x0F,
}

var qmkWrappers = map[string]struct {
	mods uint8
	tap  bool
}{
	"LSFT": {0x02, false}, "LCTL": {0x01, false}, "LALT": {0x04, false}, "LGUI": {0x08, false},
	"RSFT": {0x12, false}, "RCTL": {0x11, false}, "RALT": {0x14, false}, "RGUI": {0x18, false},
	"C_S": {0x03, false}, "LCS": {0x03, false}, "LCA": {0x05, false}, "LCG": {0x09, false},
	"LSA": {0x06, false}, "LAG": {0x0C, false}, "SGUI": {0x0A, false}, "LSG": {0x0A, false},
	"LCAG": {0x0D, false}, "RCG": {0x19, false}, "MEH": {0x07, false}, "HYPR": {0x0F, false},
	"LSFT_T": {0x02, true}, "LCTL_T": {0x01, true}, "LALT_T": {0x04, true}, "LGUI_T": {0x08, true},
	"RSFT_T": {0x12, true}, "RCTL_T": {0x11, true}, "RALT_T": {0x14, true}, "RGUI_T": {0x18, true},
	"C_S_T": {0x03, true}, "LCS_T": {0x03, true}, "LCA_T": {0x05, true}, "LCG_T": {0x09, true},
	"LSA_T": {0x06, true}, "LAG_T": {0x0C, true}, "SGUI_T": {0x0A, true}, "LSG_T": {0x0A, true},
	"LCAG_T": {0x0D, true}, "RCG_T": {0x19, true}, "RCAG_T": {0x1D, true},
	"MEH_T": {0x07, true}, "ALL_T": {0x0F, true},
}

var qmkAliases = map[string]string{
	"KC_TRANSPARENT": "KC_TRNS", "KC_ENT": "KC_ENTER", "KC_ESC": "KC_ESCAPE",
	"KC_BSPC": "KC_BSPACE", "KC_SPC": "KC_SPACE", "KC_MINS": "KC_MINUS",
	"KC_EQL": "KC_EQUAL", "KC_LBRC": "KC_LBRACKET", "KC_RBRC": "KC_RBRACKET",
	"KC_BSLS": "KC_BSLASH", "KC_SCLN": "KC_SCOLON", "KC_QUOT": "KC_QUOTE",
	"KC_GRV": "KC_GRAVE", "KC_COMM": "KC_COMMA", "KC_SLSH": "KC_SLASH",
	"KC_CAPS": "KC_CAPSLOCK", "KC_APP": "KC_APPLICATION",
	"KC_LCTL": "KC_LCTRL", "KC_LSFT": "KC_LSHIFT", "KC_LOPT": "KC_LALT", "KC_LCMD": "KC_LGUI", "KC_LWIN": "KC_LGUI",
	"KC_RCTL": "KC_RCTRL", "KC_RSFT": "KC_RSHIFT", "KC_ALGR": "KC_RALT", "KC_ROPT": "KC_RALT", "KC_RCMD": "KC_RGUI", "KC_RWIN": "KC_RGUI",
	"KC_PSCR": "KC_PSCREEN", "KC_INS": "KC_INSERT", "KC_DEL": "KC_DELETE", "KC_PGDN": "KC_PGDOWN", "KC_RGHT": "KC_RIGHT",
	"KC_MS_BTN1": "KC_BTN1", "KC_MS_BTN2": "KC_BTN2", "KC_MS_BTN3": "KC_BTN3", "KC_MS_BTN4": "KC_BTN4", "KC_MS_BTN5": "KC_BTN5",
	"KC_AUDIO_MUTE": "KC_MUTE", "KC_AUDIO_VOL_UP": "KC_VOLU", "KC_AUDIO_VOL_DOWN": "KC_VOLD",
	"KC_MEDIA_NEXT_TRACK": "KC_MNXT", "KC_MEDIA_PREV_TRACK": "KC_MPRV", "KC_MEDIA_STOP": "KC_MSTP", "KC_MEDIA_PLAY_PAUSE": "KC_MPLY",
	"KC_BRIGHTNESS_UP": "KC_BRIU", "KC_BRIGHTNESS_DOWN": "KC_BRID",
	"KC_CALCULATOR": "KC_CALC", "KC_MY_COMPUTER": "KC_MYCM",
	"CW_TOGG": "QK_CAPS_WORD_TOGGLE", "QK_REP": "QK_REPEAT_KEY", "QK_AREP": "QK_ALT_REPEAT_KEY",
}

var qmkBasicCodes = map[string]uint16{
	"KC_NO": 0, "KC_TRNS": 1,
	"KC_A": 4, "KC_B": 5, "KC_C": 6, "KC_D": 7, "KC_E": 8, "KC_F": 9, "KC_G": 10, "KC_H": 11,
	"KC_I": 12, "KC_J": 13, "KC_K": 14, "KC_L": 15, "KC_M": 16, "KC_N": 17, "KC_O": 18, "KC_P": 19,
	"KC_Q": 20, "KC_R": 21, "KC_S": 22, "KC_T": 23, "KC_U": 24, "KC_V": 25, "KC_W": 26, "KC_X": 27,
	"KC_Y": 28, "KC_Z": 29,
	"KC_1": 30, "KC_2": 31, "KC_3": 32, "KC_4": 33, "KC_5": 34,
	"KC_6": 35, "KC_7": 36, "KC_8": 37, "KC_9": 38, "KC_0": 39,
	"KC_ENTER": 40, "KC_ESCAPE": 41, "KC_BSPACE": 42, "KC_TAB": 43, "KC_SPACE": 44,
	"KC_MINUS": 45, "KC_EQUAL": 46, "KC_LBRACKET": 47, "KC_RBRACKET": 48, "KC_BSLASH": 49,
	"KC_NONUS_HASH": 50, "KC_SCOLON": 51, "KC_QUOTE": 52, "KC_GRAVE": 53,
	"KC_COMMA": 54, "KC_DOT": 55, "KC_SLASH": 56, "KC_CAPSLOCK": 57,
	"KC_F1": 58, "KC_F2": 59, "KC_F3": 60, "KC_F4": 61, "KC_F5": 62, "KC_F6": 63,
	"KC_F7": 64, "KC_F8": 65, "KC_F9": 66, "KC_F10": 67, "KC_F11": 68, "KC_F12": 69,
	"KC_PSCREEN": 70, "KC_SCROLLLOCK": 71, "KC_PAUSE": 72, "KC_INSERT": 73,
	"KC_HOME": 74, "KC_PGUP": 75, "KC_DELETE": 76, "KC_END": 77, "KC_PGDOWN": 78,
	"KC_RIGHT": 79, "KC_LEFT": 80, "KC_DOWN": 81, "KC_UP": 82, "KC_NUMLOCK": 83,
	"KC_KP_SLASH": 84, "KC_KP_ASTERISK": 85, "KC_KP_MINUS": 86, "KC_KP_PLUS": 87, "KC_KP_ENTER": 88,
	"KC_KP_1": 89, "KC_KP_2": 90, "KC_KP_3": 91, "KC_KP_4": 92, "KC_KP_5": 93,
	"KC_KP_6": 94, "KC_KP_7": 95, "KC_KP_8": 96, "KC_KP_9": 97, "KC_KP_0": 98, "KC_KP_DOT": 99,
	"KC_NONUS_BSLASH": 100, "KC_APPLICATION": 101,
	"KC_F13": 104, "KC_F14": 105, "KC_F15": 106, "KC_F16": 107, "KC_F17": 108, "KC_F18": 109,
	"KC_F19": 110, "KC_F20": 111, "KC_F21": 112, "KC_F22": 113, "KC_F23": 114, "KC_F24": 115,
	"KC_PWR": 165, "KC_SLEP": 166, "KC_WAKE": 167,
	"KC_MUTE": 168, "KC_VOLU": 169, "KC_VOLD": 170, "KC_MNXT": 171, "KC_MPRV": 172, "KC_MSTP": 173, "KC_MPLY": 174,
	"KC_MSEL": 175, "KC_EJCT": 176, "KC_MAIL": 177, "KC_CALC": 178, "KC_MYCM": 179,
	"KC_WSCH": 180, "KC_WHOM": 181, "KC_WBAK": 182, "KC_WFWD": 183, "KC_WSTP": 184, "KC_WREF": 185, "KC_WFAV": 186,
	"KC_MFFD": 187, "KC_MRWD": 188, "KC_BRIU": 189, "KC_BRID": 190,
	"KC_MS_U": 205, "KC_MS_D": 206, "KC_MS_L": 207, "KC_MS_R": 208,
	"KC_BTN1": 209, "KC_BTN2": 210, "KC_BTN3": 211, "KC_BTN4": 212, "KC_BTN5": 213,
	"KC_WH_U": 217, "KC_WH_D": 218, "KC_WH_L": 219, "KC_WH_R": 220,
	"KC_LCTRL": 224, "KC_LSHIFT": 225, "KC_LALT": 226, "KC_LGUI": 227,
	"KC_RCTRL": 228, "KC_RSHIFT": 229, "KC_RALT": 230, "KC_RGUI": 231,
	"KC_EXLM": 542, "KC_AT": 543, "KC_HASH": 544, "KC_DLR": 545, "KC_PERC": 546,
	"KC_CIRC": 547, "KC_AMPR": 548, "KC_ASTR": 549, "KC_LPRN": 550, "KC_RPRN": 551,
	"KC_UNDS": 557, "KC_PLUS": 558, "KC_LCBR": 559, "KC_RCBR": 560, "KC_PIPE": 561,
	"KC_COLN": 563, "KC_DQUO": 564, "KC_TILD": 565, "KC_LT": 566, "KC_GT": 567, "KC_QUES": 568,
	"QK_BOOT": 31744, "QK_REBOOT": 31745, "QK_CLEAR_EEPROM": 31747,
	"QK_CAPS_WORD_TOGGLE": 31859, "QK_REPEAT_KEY": 31865, "QK_ALT_REPEAT_KEY": 31866,
}

var usageKeysym = map[uint16]string{
	4: "a", 5: "b", 6: "c", 7: "d", 8: "e", 9: "f", 10: "g", 11: "h",
	12: "i", 13: "j", 14: "k", 15: "l", 16: "m", 17: "n", 18: "o", 19: "p",
	20: "q", 21: "r", 22: "s", 23: "t", 24: "u", 25: "v", 26: "w", 27: "x",
	28: "y", 29: "z",
	30: "1", 31: "2", 32: "3", 33: "4", 34: "5", 35: "6", 36: "7", 37: "8", 38: "9", 39: "0",
	40: "return", 41: "escape", 42: "backspace", 43: "tab", 44: "space",
	45: "minus", 46: "equal", 47: "bracketleft", 48: "bracketright", 49: "backslash",
	51: "semicolon", 52: "apostrophe", 53: "grave", 54: "comma", 55: "period", 56: "slash",
	58: "f1", 59: "f2", 60: "f3", 61: "f4", 62: "f5", 63: "f6",
	64: "f7", 65: "f8", 66: "f9", 67: "f10", 68: "f11", 69: "f12",
	70: "print", 73: "insert", 74: "home", 75: "prior", 76: "delete", 77: "end", 78: "next",
	79: "right", 80: "left", 81: "down", 82: "up",
	168: "xf86audiomute", 169: "xf86audioraisevolume", 170: "xf86audiolowervolume",
	171: "xf86audionext", 172: "xf86audioprev", 173: "xf86audiostop", 174: "xf86audioplay",
	178: "xf86calculator", 179: "xf86explorer", 189: "xf86monbrightnessup", 190: "xf86monbrightnessdown",
}
