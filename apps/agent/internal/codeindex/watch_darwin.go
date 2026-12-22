package codeindex

import "context"

// follow sweeps the folder every few seconds: macOS's notification reachable
// without cgo (kqueue) costs one open file per watched file.
func follow(ctx context.Context, x *Index) { poll(ctx, x) }
