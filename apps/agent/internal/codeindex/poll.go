package codeindex

import (
	"context"
	"os"
	"time"
)

const sweepEvery = 5 * time.Second

func poll(ctx context.Context, x *Index) {
	t := time.NewTicker(sweepEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if _, err := os.Stat(x.Root); err != nil {
				return
			}
			_ = x.Refresh(ctx)
		}
	}
}
