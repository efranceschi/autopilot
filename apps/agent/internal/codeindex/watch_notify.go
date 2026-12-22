//go:build !darwin

package codeindex

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"time"

	"github.com/fsnotify/fsnotify"
)

// follow refreshes the index shortly after files change, until ctx ends.
// Following is only to have the index ready: every query refreshes it anyway,
// so a change the system did not report is still seen.
func follow(ctx context.Context, x *Index) {
	w, err := fsnotify.NewWatcher()
	if err != nil {
		poll(ctx, x)
		return
	}
	defer w.Close()
	watching := map[string]bool{}
	add := func(dir string) {
		if !watching[dir] && len(watching) < 4000 && w.Add(dir) == nil {
			watching[dir] = true
		}
	}
	addFolders := func() {
		add(x.Root)
		x.mu.Lock()
		dirs := map[string]bool{}
		for rel := range x.files {
			for d := path.Dir(rel); d != "."; d = path.Dir(d) {
				dirs[d] = true
			}
		}
		x.mu.Unlock()
		for d := range dirs {
			add(filepath.Join(x.Root, filepath.FromSlash(d)))
		}
	}
	var due <-chan time.Time = time.After(0)
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-w.Events:
			if !ok {
				return
			}
			if ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename) {
				delete(watching, ev.Name)
			}
			if skipDirs[filepath.Base(ev.Name)] {
				continue
			}
			// A burst (a checkout, a build) is one refresh, after it settles.
			due = time.After(500 * time.Millisecond)
		case <-w.Errors:
			due = time.After(500 * time.Millisecond) // events were lost: look at everything
		case <-due:
			due = nil
			if _, err := os.Stat(x.Root); err != nil {
				return
			}
			_ = x.Refresh(ctx)
			addFolders()
		}
	}
}
