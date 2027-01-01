package agent

// Outbound-only connection to the relay. Authenticates by signing the server's
// nonce, then runs the operations the server sends, each one signed by the
// server key this machine pinned. Results produced while disconnected are kept
// and sent after reconnecting.

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Calls whose timestamp is further than this from the server clock are refused (replays).
const maxSkew = 5 * time.Minute

// ErrKeyChanged: the server presented a key other than the pinned one.
var ErrKeyChanged = errors.New("the server key changed: refusing to connect (pair this machine again if this is expected)")

type TunnelOptions struct {
	Log func(string)
	// Called when the server key is pinned for the first time, or a TLS pin is learned; save the config.
	OnPin      func(*Config)
	AuditFile  string
	MinBackoff time.Duration
	MaxBackoff time.Duration
	// Installs the agent binary with this sha256 from the server, for the
	// server's "agent_update" call. Nil: this agent cannot update itself.
	// After it succeeds, Run returns and Restarting reports true.
	Update func(ctx context.Context, sha256 string) error
}

type Tunnel struct {
	cfg  *Config
	opts TunnelOptions
	Ops  *Ops

	mu          sync.Mutex
	conn        *websocket.Conn
	authed      bool
	clockOffset float64
	outbox      []resultMsg
	running     map[string]context.CancelFunc
	// Calls that only follow an app's output: they do not make the agent busy.
	following map[string]bool
	seen      map[string]float64
	// Stops Run (after an update); restarting says why.
	stop       context.CancelFunc
	updating   bool
	restarting bool
}

func NewTunnel(cfg *Config, opts TunnelOptions) *Tunnel {
	if opts.Log == nil {
		opts.Log = func(m string) { fmt.Fprintf(os.Stderr, "[agent] %s\n", m) }
	}
	if opts.MinBackoff == 0 {
		opts.MinBackoff = time.Second
	}
	if opts.MaxBackoff == 0 {
		opts.MaxBackoff = time.Minute
	}
	return &Tunnel{cfg: cfg, opts: opts, Ops: NewOps(cfg, opts.AuditFile), running: map[string]context.CancelFunc{}, following: map[string]bool{}, seen: map[string]float64{}}
}

// Connected reports whether the tunnel is authenticated now.
func (t *Tunnel) Connected() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.authed
}

// Restarting reports that Run returned because the agent updated itself: the
// caller starts the new binary.
func (t *Tunnel) Restarting() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.restarting
}

// Run keeps the connection up until ctx ends (nil), the server key changes or
// the agent updated itself (Restarting).
func (t *Tunnel) Run(parent context.Context) error {
	ctx, stop := context.WithCancel(parent)
	defer stop()
	t.mu.Lock()
	t.stop = stop
	t.mu.Unlock()
	backoff := t.opts.MinBackoff
	defer func() {
		t.mu.Lock()
		for _, cancel := range t.running {
			cancel()
		}
		t.mu.Unlock()
		t.Ops.KillJobs()
	}()
	for {
		wasUp, err := t.session(ctx)
		if errors.Is(err, ErrKeyChanged) {
			t.opts.Log(err.Error())
			return err
		}
		if ctx.Err() != nil {
			return nil
		}
		if wasUp {
			backoff = t.opts.MinBackoff
		}
		if err != nil {
			t.opts.Log("connection: " + err.Error())
		}
		wait := time.Duration(float64(backoff) * (0.75 + rand.Float64()*0.5))
		backoff = min(backoff*2, t.opts.MaxBackoff)
		t.opts.Log(fmt.Sprintf("disconnected; reconnecting in %d ms", wait.Milliseconds()))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
	}
}

func (t *Tunnel) send(ctx context.Context, c *websocket.Conn, m any) error {
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	wctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return c.Write(wctx, websocket.MessageText, b)
}

// deliver sends a message now, or keeps a result for the next connection.
// It reports whether the message went out now.
func (t *Tunnel) deliver(m any) bool {
	t.mu.Lock()
	c, up := t.conn, t.authed
	if !up || c == nil {
		if r, ok := m.(resultMsg); ok {
			t.outbox = append(t.outbox, r) // output chunks are not worth keeping
		}
		t.mu.Unlock()
		return false
	}
	t.mu.Unlock()
	if err := t.send(context.Background(), c, m); err != nil {
		if r, ok := m.(resultMsg); ok {
			t.mu.Lock()
			t.outbox = append(t.outbox, r)
			t.mu.Unlock()
		}
		return false
	}
	return true
}

// Live output is sent in pieces of up to outputPiece bytes, at most every outputEvery:
// a command that prints line by line does not become one frame per line.
const (
	outputPiece = 32 * 1024
	outputEvery = 100 * time.Millisecond
)

// outputBatch joins the live output of one call into fewer frames.
type outputBatch struct {
	t      *Tunnel
	callID string
	mu     sync.Mutex
	stream string
	buf    []byte
	timer  *time.Timer
	// Some output could not be sent (disconnected): the result must carry it.
	lost bool
}

func (b *outputBatch) add(stream, chunk string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if stream != b.stream && len(b.buf) > 0 {
		b.flushLocked()
	}
	b.stream = stream
	b.buf = append(b.buf, chunk...)
	if len(b.buf) >= outputPiece {
		b.flushLocked()
	} else if b.timer == nil {
		b.timer = time.AfterFunc(outputEvery, b.flush)
	}
}

func (b *outputBatch) flush() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.flushLocked()
}

func (b *outputBatch) flushLocked() {
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	if len(b.buf) == 0 {
		return
	}
	if !b.t.deliver(outputMsg{Type: "tool.output", CallID: b.callID, Stream: b.stream, Chunk: string(b.buf)}) {
		b.lost = true
	}
	b.buf = b.buf[:0]
}

func (t *Tunnel) session(ctx context.Context) (wasUp bool, err error) {
	dctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	// permessage-deflate, if the server takes it: JSON frames, file contents and
	// command output shrink several times. A server without it connects as before.
	c, _, err := websocket.Dial(dctx, t.cfg.WsURL, &websocket.DialOptions{CompressionMode: websocket.CompressionContextTakeover, HTTPClient: &http.Client{Transport: Transport()}})
	cancel()
	var untrusted *UntrustedCertError
	if errors.As(err, &untrusted) {
		// The server may have changed its certificate: ask it, and take the
		// answer only with the signature of the server pinned at pairing.
		pin, rerr := RefreshTLSTrust(ctx, t.cfg)
		if rerr != nil {
			return false, fmt.Errorf("%w; não foi possível confirmar o certificado novo com o servidor: %v", err, rerr)
		}
		if t.opts.OnPin != nil {
			t.opts.OnPin(t.cfg)
		}
		t.opts.Log("trusting the server's new TLS certificate (key " + pin + ")")
		dctx, cancel = context.WithTimeout(ctx, 30*time.Second)
		c, _, err = websocket.Dial(dctx, t.cfg.WsURL, &websocket.DialOptions{CompressionMode: websocket.CompressionContextTakeover, HTTPClient: &http.Client{Transport: Transport()}})
		cancel()
	}
	if err != nil {
		return false, err
	}
	c.SetReadLimit(64 * 1024 * 1024)
	sctx, stop := context.WithCancel(ctx)
	defer func() {
		stop()
		t.mu.Lock()
		t.authed = false
		t.conn = nil
		t.mu.Unlock()
		c.Close(websocket.StatusNormalClosure, "agent stopping")
	}()
	for {
		_, raw, err := c.Read(sctx)
		if err != nil {
			return wasUp, err
		}
		var f serverFrame
		if json.Unmarshal(raw, &f) != nil {
			continue
		}
		switch f.Type {
		case "challenge":
			if len(f.Nonce) < 16 {
				continue
			}
			key, err := parsePrivateKey(t.cfg.PrivateKeyPem)
			if err != nil {
				return wasUp, err
			}
			host, _ := os.Hostname()
			if err := t.send(sctx, c, helloMsg{Type: "hello", Protocol: ProtocolVersion, AgentID: t.cfg.AgentID, Info: helloInfo{Hostname: host, Platform: Platform(), AgentVersion: Version, Arch: runtime.GOARCH, MaxParallelSteps: max(1, min(16, t.cfg.MaxParallelSteps)), TLSTrust: true, Explore: true, Follow: true, Tools: true, Isolate: CanIsolate()}}); err != nil {
				return wasUp, err
			}
			if err := t.send(sctx, c, authMsg{Type: "auth", Signature: b64(ed25519.Sign(key, []byte(f.Nonce)))}); err != nil {
				return wasUp, err
			}
		case "welcome":
			if t.cfg.ServerPublicKey == "" {
				t.cfg.ServerPublicKey = f.ServerKey
				if t.opts.OnPin != nil {
					t.opts.OnPin(t.cfg)
				}
				t.opts.Log("pinned the server key")
			} else if t.cfg.ServerPublicKey != f.ServerKey {
				return wasUp, ErrKeyChanged
			}
			wasUp = true
			t.mu.Lock()
			t.clockOffset = f.ServerTime - nowMs()
			t.conn, t.authed = c, true
			pending := t.outbox
			t.outbox = nil
			t.mu.Unlock()
			t.opts.Log("connected as " + f.AgentID)
			go t.heartbeat(sctx, c, max(1, f.HeartbeatSec))
			for _, m := range pending {
				t.deliver(m)
			}
			// Tells the server at once what still runs here (it may have restarted meanwhile).
			t.deliver(t.heartbeatNow())
		case "tool.call":
			go t.runCall(sctx, f.Payload, f.Sig)
		case "tool.cancel":
			t.mu.Lock()
			if cancel := t.running[f.CallID]; cancel != nil {
				cancel()
			}
			t.mu.Unlock()
		case "error":
			t.opts.Log("server error: " + f.Message)
		}
	}
}

func nowMs() float64 { return float64(time.Now().UnixNano()) / 1e6 }

func (t *Tunnel) heartbeatNow() heartbeatMsg {
	t.mu.Lock()
	calls := make([]string, 0, len(t.running))
	for id := range t.running {
		calls = append(calls, id)
	}
	t.mu.Unlock()
	return heartbeatMsg{Type: "heartbeat", RunningCalls: len(calls), Calls: calls, Jobs: t.Ops.RunningJobs()}
}

func (t *Tunnel) heartbeat(ctx context.Context, c *websocket.Conn, sec int) {
	tick := time.NewTicker(time.Duration(sec) * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if t.send(ctx, c, t.heartbeatNow()) != nil {
				return
			}
		}
	}
}

// verifyCall checks the server's signature and freshness; nil when refused.
func (t *Tunnel) verifyCall(payload, sig string) *callPayload {
	if t.cfg.ServerPublicKey == "" {
		return nil
	}
	pub, err := parseServerKey(t.cfg.ServerPublicKey)
	if err != nil {
		return nil
	}
	s, err := unb64(sig)
	if err != nil || !ed25519.Verify(pub, []byte(payload), s) {
		return nil
	}
	var call callPayload
	if json.Unmarshal([]byte(payload), &call) != nil || call.CallID == "" || len(call.CallID) > 128 || call.Op == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := nowMs() + t.clockOffset
	if math.Abs(now-call.Ts) > float64(maxSkew.Milliseconds()) {
		return nil
	}
	for id, ts := range t.seen {
		if now-ts > float64(2*maxSkew.Milliseconds()) {
			delete(t.seen, id)
		}
	}
	if _, dup := t.seen[call.CallID]; dup {
		return nil
	}
	t.seen[call.CallID] = call.Ts
	return &call
}

func (t *Tunnel) runCall(ctx context.Context, payload, sig string) {
	call := t.verifyCall(payload, sig)
	if call == nil {
		t.opts.Log("refused a call that is not signed by the pinned server key (or is a replay)")
		var p struct {
			CallID string `json:"callId"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		id := p.CallID
		if id == "" {
			id = "unknown"
		}
		t.deliver(resultMsg{Type: "tool.result", CallID: id[:min(len(id), 128)], OK: false, Denied: true, Error: "call refused: bad signature or replay"})
		return
	}
	// A call outlives the connection that brought it: its result is sent after reconnecting.
	cctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	t.mu.Lock()
	t.running[call.CallID] = cancel
	if call.Op == "app_attach" {
		t.following[call.CallID] = true
	}
	t.mu.Unlock()
	defer func() {
		cancel()
		t.mu.Lock()
		delete(t.running, call.CallID)
		delete(t.following, call.CallID)
		t.mu.Unlock()
	}()
	if call.Op == "agent_update" {
		t.runUpdate(cctx, call)
		return
	}
	if call.Op == "agent_restart" {
		t.runRestart(call)
		return
	}
	out := &outputBatch{t: t, callID: call.CallID}
	result, err := t.Ops.RunIsolated(cctx, call.Isolate, call.Op, call.Args, call.StepID, out.add)
	out.flush() // all output goes before the result
	if r, ok := result.(*ExecResult); ok && err == nil && r.JobID == "" {
		var opt struct {
			OmitStreamed bool `json:"omitStreamed"`
		}
		_ = json.Unmarshal(call.Args, &opt)
		out.mu.Lock()
		lost := out.lost
		out.mu.Unlock()
		if opt.OmitStreamed && !lost && !r.liveCut {
			// The server has every byte already: it rebuilds stdout and stderr from them.
			r.Stdout, r.Stderr, r.Streamed = "", "", true
		}
	}
	if err != nil {
		denied := IsDenied(err)
		if denied {
			t.opts.Log(fmt.Sprintf("denied %s: %v", call.Op, err))
		}
		msg := err.Error()
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: false, Denied: denied, Error: msg[:min(len(msg), 4000)]})
		return
	}
	t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: true, Result: result})
}

var sha256Re = regexp.MustCompile(`^[0-9a-f]{64}$`)

// UpdateResult answers the server's "agent_update" call.
type UpdateResult struct {
	Updated bool   `json:"updated"`
	From    string `json:"from"`
	To      string `json:"to"`
}

// busyWith reports what still runs here besides the call callID.
func (t *Tunnel) busyWith(callID string) int {
	t.mu.Lock()
	n := len(t.running) - len(t.following)
	if _, ok := t.running[callID]; ok {
		n--
	}
	t.mu.Unlock()
	return n + len(t.Ops.RunningJobs())
}

// runUpdate installs the version the server asked for and restarts the agent,
// once nothing else runs here. The machine can refuse it (policy --updates manual).
func (t *Tunnel) runUpdate(ctx context.Context, call *callPayload) {
	fail := func(err error) {
		msg := err.Error()
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: false, Denied: IsDenied(err), Error: msg[:min(len(msg), 4000)]})
	}
	var a struct {
		Version string `json:"version"`
		Sha256  string `json:"sha256"`
	}
	if err := json.Unmarshal(call.Args, &a); err != nil || a.Version == "" || len(a.Version) > 128 || !sha256Re.MatchString(a.Sha256) {
		fail(errors.New("invalid arguments for agent_update"))
		return
	}
	ok := false
	defer func() { t.Ops.audit(call.StepID, "agent_update", Version+" -> "+a.Version, ok) }()
	if t.cfg.Updates == "manual" {
		fail(deny("updates from the server are off on this machine (autopilot-agent policy --updates server turns them on)"))
		return
	}
	if t.opts.Update == nil {
		fail(fmt.Errorf("unknown operation %q", "agent_update"))
		return
	}
	if a.Version == Version {
		ok = true
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: true, Result: UpdateResult{Updated: false, From: Version, To: Version}})
		return
	}
	if n := t.busyWith(call.CallID); n > 0 {
		fail(fmt.Errorf("busy: %d operation(s) still running here", n))
		return
	}
	t.mu.Lock()
	if t.updating {
		t.mu.Unlock()
		fail(errors.New("busy: an update is already running"))
		return
	}
	t.updating = true
	t.mu.Unlock()
	t.opts.Log(fmt.Sprintf("updating to %s", a.Version))
	if err := t.opts.Update(ctx, a.Sha256); err != nil {
		t.mu.Lock()
		t.updating = false
		t.mu.Unlock()
		t.opts.Log("update failed: " + err.Error())
		fail(err)
		return
	}
	ok = true
	t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: true, Result: UpdateResult{Updated: true, From: Version, To: a.Version}})
	// Whatever started meanwhile ends first: a restart would lose it.
	go func() {
		for t.busyWith(call.CallID) > 0 {
			time.Sleep(time.Second)
		}
		t.opts.Log("restarting on the new version")
		t.mu.Lock()
		t.restarting = true
		stop := t.stop
		t.mu.Unlock()
		if stop != nil {
			stop()
		}
	}()
}

// RestartResult answers the server's "agent_restart" call.
type RestartResult struct {
	Restarting bool `json:"restarting"`
}

// runRestart restarts the agent (same binary, same arguments), asked from the
// Agentes page. It refuses while steps run here unless forced; the project's
// apps stop with it.
func (t *Tunnel) runRestart(call *callPayload) {
	var a struct {
		Force bool `json:"force"`
	}
	_ = json.Unmarshal(call.Args, &a)
	ok := false
	defer func() { t.Ops.audit(call.StepID, "agent_restart", fmt.Sprintf("force=%v", a.Force), ok) }()
	if t.opts.Update == nil {
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: false, Error: `unknown operation "agent_restart"`})
		return
	}
	if n := t.busyWith(call.CallID); n > 0 && !a.Force {
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: false, Error: fmt.Sprintf("busy: %d operation(s) still running here", n)})
		return
	}
	t.mu.Lock()
	if t.updating || t.restarting {
		t.mu.Unlock()
		t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: false, Error: "busy: an update is already running"})
		return
	}
	t.restarting = true
	stop := t.stop
	t.mu.Unlock()
	ok = true
	t.opts.Log("restarting (asked by the server)")
	t.deliver(resultMsg{Type: "tool.result", CallID: call.CallID, OK: true, Result: RestartResult{Restarting: true}})
	// The answer goes out before the connection closes.
	go func() {
		time.Sleep(300 * time.Millisecond)
		if stop != nil {
			stop()
		}
	}()
}
