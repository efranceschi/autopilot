package codeindex

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func write(t *testing.T, root, rel, text string) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func run(t *testing.T, root string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %s", args, out)
	}
}

func ask(t *testing.T, m *Manager, root string, q ...string) string {
	t.Helper()
	text, _, err := m.Explore(context.Background(), root, q, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

func want(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(text, p) {
			t.Fatalf("missing %q in:\n%s", p, text)
		}
	}
}

const cart = `LIMIT = 10


class Cart:
    """A cart."""

    def __init__(self, items=None):
        self.items = items or []

    @property
    def total(self) -> int:
        amount = 0
        for item in self.items:
            amount += item.price
        return amount


def checkout(cart):
    if cart.total > LIMIT:
        return "too much"
    return "ok"
`

func project(t *testing.T) string {
	root := t.TempDir()
	write(t, root, "shop/cart.py", cart)
	write(t, root, "shop/api.py", "from shop.cart import Cart, checkout\n\ndef pay(request):\n    return checkout(Cart(request.items))\n")
	write(t, root, "tests/test_cart.py", "from shop.cart import checkout, Cart\n\ndef test_checkout():\n    assert checkout(Cart()) == 'ok'\n")
	write(t, root, "web/app.js", "function payNow(cart) {\n  return checkout(cart);\n}\n")
	write(t, root, "secret.py", "checkout = 'hidden'\n")
	write(t, root, ".gitignore", "ignored/\n")
	write(t, root, "ignored/x.py", "def checkout_ignored(): pass\n")
	return root
}

func manager(t *testing.T) *Manager {
	return NewManager(t.TempDir(), func(rel string) bool { return rel != "secret.py" })
}

func TestExplore(t *testing.T) {
	root := project(t)
	run(t, root, "init", "-q", "-b", "main")
	m := manager(t)

	out := ask(t, m, root, "checkout")
	want(t, out, "== checkout", "function checkout", `return "too much"`, "Usos (", "shop/api.py:4  [pay]", "Testes (", "tests/test_cart.py:4  [test_checkout]", "web/app.js:2")
	if strings.Contains(out, "secret.py") || strings.Contains(out, "ignored") {
		t.Fatal(out)
	}

	want(t, ask(t, m, root, "Cart.total"), "method Cart.total", "@property", "amount += item.price", "shop/cart.py:19  [checkout]")
	want(t, ask(t, m, root, "LIMIT"), "constant LIMIT", "shop/cart.py:19")
	want(t, ask(t, m, root, "items"), "attribute Cart.items")
	want(t, ask(t, m, root, "amount"), "Variável local", "Cart.total")
	want(t, ask(t, m, root, "shop/cart.py"), "class Cart:", "def total(self) -> int:", "def checkout(cart):")
	want(t, ask(t, m, root, "shop"), "shop/cart.py: Cart, checkout")
	want(t, ask(t, m, root, "payNow"), "web/app.js:1", "return checkout(cart);")
	want(t, ask(t, m, root, "nada_disso"), "Não encontrado")
}

func TestFollowsFilesAndBranches(t *testing.T) {
	root := project(t)
	run(t, root, "init", "-q", "-b", "main")
	run(t, root, "add", "-A")
	run(t, root, "commit", "-qm", "one")
	m := manager(t)
	want(t, ask(t, m, root, "checkout"), "function checkout")

	run(t, root, "checkout", "-qb", "other")
	run(t, root, "rm", "-q", "shop/api.py")
	write(t, root, "shop/cart.py", strings.ReplaceAll(cart, "def checkout(", "def finish_order("))
	// Same size and date as before must not hide the change after a branch switch.
	run(t, root, "add", "-A")
	run(t, root, "commit", "-qm", "two")
	out := ask(t, m, root, "finish_order")
	want(t, out, "function finish_order")
	if strings.Contains(ask(t, m, root, "pay"), "shop/api.py") {
		t.Fatal("removed file still indexed")
	}
	run(t, root, "checkout", "-q", "main")
	want(t, ask(t, m, root, "checkout"), "function checkout", "shop/api.py:4")

	// A new process starts from what was saved and still sees the change.
	write(t, root, "shop/new.py", "def brand_new():\n    pass\n")
	again := NewManager(m.dir, nil)
	want(t, ask(t, again, root, "brand_new"), "shop/new.py:1-2")
}

func TestConflictAndPlainFolder(t *testing.T) {
	root := t.TempDir() // not a repository
	write(t, root, "a.py", "<<<<<<< HEAD\ndef one():\n    pass\n=======\ndef two():\n    pass\n>>>>>>> b\n")
	write(t, root, "node_modules/x.py", "def two(): pass\n")
	out := ask(t, manager(t), root, "two")
	want(t, out, "busca aproximada", "a.py:5")
	if strings.Contains(out, "node_modules") {
		t.Fatal(out)
	}
}

func TestWorktreesAreSeparate(t *testing.T) {
	root := project(t)
	run(t, root, "init", "-q", "-b", "main")
	run(t, root, "add", "-A")
	run(t, root, "commit", "-qm", "one")
	tree := filepath.Join(root, ".autopilot", "wt")
	run(t, root, "worktree", "add", "-q", "-b", "task", tree)
	write(t, tree, "shop/task.py", "def only_in_task():\n    pass\n")
	m := manager(t)
	want(t, ask(t, m, tree, "only_in_task"), "function only_in_task")
	want(t, ask(t, m, root, "only_in_task"), "Não encontrado")
	run(t, root, "worktree", "remove", "--force", tree)
	ask(t, m, root, "checkout")
	if _, err := os.Stat(m.cacheOf(tree)); !os.IsNotExist(err) {
		t.Fatal("cache of the removed worktree kept")
	}
}

func TestWatch(t *testing.T) {
	root := project(t)
	m := manager(t)
	defer m.Close()
	if _, _, err := m.Explore(context.Background(), root, []string{"checkout"}, 0, true); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	write(t, root, "shop/extra/later.py", "def later_on():\n    pass\n")
	x := m.open[root].x
	deadline := time.Now().Add(10 * time.Second)
	for {
		x.mu.Lock()
		_, ok := x.names["later_on"]
		x.mu.Unlock()
		if ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the change was not picked up")
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestAnswerIsBounded(t *testing.T) {
	root := t.TempDir()
	var b strings.Builder
	for i := 0; i < 3000; i++ {
		b.WriteString("    common = common + 1\n")
	}
	write(t, root, "big.py", "def common():\n    pass\n\ndef f():\n"+b.String())
	for i := 0; i < 200; i++ {
		write(t, root, filepath.Join("m", strings.Repeat("x", 1+i%5), "f"+strings.Repeat("y", i%7)+".py"), "common()\n")
	}
	m := manager(t)
	text, _, err := m.Explore(context.Background(), root, []string{"common", "f"}, 3000, false)
	if err != nil || len(text) > 3400 {
		t.Fatal(len(text), err)
	}
}
