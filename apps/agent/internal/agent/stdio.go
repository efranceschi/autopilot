package agent

// ServeStdio runs operations read as JSON lines from stdin, without a server
// or signatures: the same policy, for the server's tests and local debugging.
// Each line in: {"id":"1","op":"exec","args":{...}} or {"cancel":"1"}.
// Lines out: {"id":"1","event":"output","stream":"stdout","chunk":"..."}
// and {"id":"1","event":"result","ok":true,"result":{...}}.

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"sync"
)

func ServeStdio(ctx context.Context, ops *Ops, in io.Reader, out io.Writer) error {
	var wmu sync.Mutex
	enc := json.NewEncoder(out)
	write := func(m map[string]any) {
		wmu.Lock()
		defer wmu.Unlock()
		_ = enc.Encode(m)
	}
	var mu sync.Mutex
	running := map[string]context.CancelFunc{}
	var wg sync.WaitGroup
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 0, 1<<20), 64<<20)
	for sc.Scan() {
		var req struct {
			ID      string          `json:"id"`
			Op      string          `json:"op"`
			Args    json.RawMessage `json:"args"`
			Cancel  string          `json:"cancel"`
			Isolate *Isolation      `json:"isolate"`
		}
		if json.Unmarshal(sc.Bytes(), &req) != nil {
			continue
		}
		if req.Cancel != "" {
			mu.Lock()
			if c := running[req.Cancel]; c != nil {
				c()
			}
			mu.Unlock()
			continue
		}
		cctx, cancel := context.WithCancel(ctx)
		mu.Lock()
		running[req.ID] = cancel
		mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() {
				cancel()
				mu.Lock()
				delete(running, req.ID)
				mu.Unlock()
			}()
			r, err := ops.RunIsolated(cctx, req.Isolate, req.Op, req.Args, nil, func(stream, chunk string) {
				write(map[string]any{"id": req.ID, "event": "output", "stream": stream, "chunk": chunk})
			})
			if err != nil {
				write(map[string]any{"id": req.ID, "event": "result", "ok": false, "error": err.Error(), "denied": IsDenied(err)})
				return
			}
			write(map[string]any{"id": req.ID, "event": "result", "ok": true, "result": r})
		}()
	}
	wg.Wait()
	ops.KillJobs()
	return sc.Err()
}
