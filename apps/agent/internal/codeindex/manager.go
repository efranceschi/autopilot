package codeindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// An index not asked for in this long stops being watched and leaves memory.
const idleAfter = 30 * time.Minute

// Manager keeps the indexes of the folders being worked on, one per checkout or worktree.
type Manager struct {
	dir   string
	allow func(rel string) bool

	shared *contents
	mu     sync.Mutex
	open   map[string]*watched
}

type watched struct {
	x    *Index
	used time.Time
	stop context.CancelFunc
}

// NewManager keeps saved indexes under dir ("" keeps none); allow refuses files that must not be read.
func NewManager(dir string, allow func(rel string) bool) *Manager {
	return &Manager{dir: dir, allow: allow, shared: newContents(), open: map[string]*watched{}}
}

func (m *Manager) cacheOf(root string) string {
	if m.dir == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(root))
	return filepath.Join(m.dir, hex.EncodeToString(sum[:8])+".gob")
}

// Explore answers queries about root. With watch, the folder is then followed
// so the index stays ready while the work goes on.
func (m *Manager) Explore(ctx context.Context, root string, queries []string, maxBytes int, watch bool) (string, bool, error) {
	m.mu.Lock()
	m.prune()
	w := m.open[root]
	if w == nil {
		w = &watched{x: open(root, m.cacheOf(root), m.allow, m.shared)}
		m.open[root] = w
		if watch {
			wctx, cancel := context.WithCancel(context.Background())
			w.stop = cancel
			go follow(wctx, w.x)
		}
	}
	w.used = time.Now()
	m.mu.Unlock()
	return w.x.Explore(ctx, queries, maxBytes)
}

// prune drops the indexes of removed worktrees (with what they saved) and the idle ones.
func (m *Manager) prune() {
	for root, w := range m.open {
		_, err := os.Stat(root)
		gone := os.IsNotExist(err)
		if !gone && time.Since(w.used) < idleAfter {
			continue
		}
		if w.stop != nil {
			w.stop()
		}
		if gone && w.x.cache != "" {
			os.Remove(w.x.cache)
		}
		delete(m.open, root)
	}
}

// Close stops following every folder.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for root, w := range m.open {
		if w.stop != nil {
			w.stop()
		}
		delete(m.open, root)
	}
}

// PruneCache removes saved indexes not written in age: folders that no longer exist leave them behind.
func (m *Manager) PruneCache(age time.Duration) {
	entries, err := os.ReadDir(m.dir)
	if m.dir == "" || err != nil {
		return
	}
	for _, e := range entries {
		if info, err := e.Info(); err == nil && info.Mode().IsRegular() && time.Since(info.ModTime()) > age {
			os.Remove(filepath.Join(m.dir, e.Name()))
		}
	}
}
