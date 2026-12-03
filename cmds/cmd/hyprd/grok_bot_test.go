package main

import "testing"

func TestParseGrokBotCommand(t *testing.T) {
	tests := []struct {
		arg        string
		wantAction string
		wantPool   string
		wantErr    bool
	}{
		{"", "focus", "x", false},
		{"x", "focus", "x", false},
		{"trend", "focus", "trend", false},
		{"open", "open", "x", false},
		{"open x", "open", "x", false},
		{"open trend", "open", "trend", false},
		{"restart", "restart", "x", false},
		{"restart x", "restart", "x", false},
		{"restart trend", "", "", true},
		{"focus", "", "", true},
		{"open foo", "", "", true},
		{"open x extra", "", "", true},
	}

	for _, tc := range tests {
		action, pool, err := parseGrokBotCommand(tc.arg)
		if (err != nil) != tc.wantErr {
			t.Errorf("parseGrokBotCommand(%q) err=%v, wantErr=%v", tc.arg, err, tc.wantErr)
			continue
		}
		if action != tc.wantAction || pool != tc.wantPool {
			t.Errorf("parseGrokBotCommand(%q) = (%q, %q), want (%q, %q)", tc.arg, action, pool, tc.wantAction, tc.wantPool)
		}
	}
}

func TestCmdlineMatching(t *testing.T) {
	mainProc := []byte("/opt/Grok Bot/grok-bot --remote-debugging-port=9223\x00")
	renderer := []byte("/opt/Grok Bot/grok-bot\x00--type=renderer\x00--remote-debugging-port=9223\x00")
	trendProc := []byte("/opt/Grok Bot/grok-bot --remote-debugging-port=9222\x00")

	if !cmdlineHasArg(mainProc, grokBotXMarker) {
		t.Fatal("expected space-separated main cmdline to match 9223")
	}
	if cmdlineHasPrefix(mainProc, "--type=") {
		t.Fatal("expected main cmdline not to have --type=")
	}
	if !cmdlineHasArg(renderer, grokBotXMarker) || !cmdlineHasPrefix(renderer, "--type=") {
		t.Fatal("expected renderer cmdline to have both 9223 and --type=")
	}
	if cmdlineHasArg(trendProc, grokBotXMarker) {
		t.Fatal("expected trend cmdline not to match 9223")
	}
}
