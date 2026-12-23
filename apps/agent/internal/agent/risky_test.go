package agent

import (
	"encoding/json"
	"os"
	"testing"
)

// The server runs the same cases (packages/protocol/test/protocol.test.ts).
func TestRiskCasesSharedWithServer(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/protocol/test/risk-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][]*string
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		got := ""
		var inside []string
		if len(c) > 2 {
			inside = []string{*c[2]}
		}
		if r := RiskOf(*c[0], inside...); r != nil {
			got = r.ID
		}
		want := ""
		if c[1] != nil {
			want = *c[1]
		}
		if got != want {
			t.Errorf("RiskOf(%q) = %q, want %q", *c[0], got, want)
		}
	}
	if r := RiskOf("grep x a | sudo tee /etc/y"); r == nil || r.Command != "sudo tee /etc/y" {
		t.Errorf("command = %+v", r)
	}
	if r := RiskOfArgv([]string{"gh", "pr", "merge", "3"}); r != nil {
		t.Errorf("the server's own gh call: %+v", r)
	}
}
