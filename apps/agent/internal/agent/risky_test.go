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
	var cases [][2]*string
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		got := ""
		if r := RiskOf(*c[0]); r != nil {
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
}
