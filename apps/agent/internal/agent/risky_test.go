package agent

import "testing"

func TestRiskyIgnoresWrittenText(t *testing.T) {
	doc := "cd /w && cat > docs/x.md <<'EOF'\n# Lista\n- Publicar com `git push` e `sudo systemctl restart`\nEOF"
	cases := map[string]bool{
		doc:                                      false,
		"tee a.md <<EOF\nuse ssh to deploy\nEOF": false,
		doc + "\ngit push":                       true,
		"cat > a.md <<EOF\n$(sudo id)\nEOF":      true,
		"cat <<'EOF' | sh\ngit push\nEOF":        true,
		"bash <<'EOF'\ngit push\nEOF":            true,
		"sudo tee /etc/x <<'EOF'\nok\nEOF":       true,
		"npm test":                               false,
	}
	for cmd, want := range cases {
		if got := IsRiskyCommand(cmd); got != want {
			t.Errorf("IsRiskyCommand(%q) = %v, want %v", cmd, got, want)
		}
	}
}
