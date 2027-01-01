package agent

// Wire protocol 2 (packages/protocol/src/index.ts and tools.ts are the
// reference): JSON frames with a "type" field over the WebSocket, and
// operations whose arguments are checked here before anything runs.

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

const ProtocolVersion = 2

type serverFrame struct {
	Type         string  `json:"type"`
	Nonce        string  `json:"nonce,omitempty"`
	AgentID      string  `json:"agentId,omitempty"`
	HeartbeatSec int     `json:"heartbeatSec,omitempty"`
	ServerKey    string  `json:"serverKey,omitempty"`
	ServerTime   float64 `json:"serverTime,omitempty"`
	Payload      string  `json:"payload,omitempty"`
	Sig          string  `json:"sig,omitempty"`
	CallID       string  `json:"callId,omitempty"`
	Message      string  `json:"message,omitempty"`
}

type helloInfo struct {
	Hostname         string `json:"hostname"`
	Platform         string `json:"platform"`
	AgentVersion     string `json:"agentVersion"`
	Arch             string `json:"arch"`
	MaxParallelSteps int    `json:"maxParallelSteps"`
	// This agent accepts a pinned TLS certificate and learns a new one from a signed statement.
	TLSTrust bool `json:"tlsTrust"`
	// This agent has the explore operation (the code index).
	Explore bool `json:"explore"`
	// This agent follows commands without a time limit (exec follow, job_wait, job_list).
	Follow bool `json:"follow"`
	// This agent has the operations behind Auto Pilot's own tools (edit_files, port, port_wait, http).
	Tools bool `json:"tools"`
	// This agent can limit what a command sees to the project (isolate in a call).
	Isolate bool `json:"isolate"`
}

type helloMsg struct {
	Type     string    `json:"type"`
	Protocol int       `json:"protocol"`
	AgentID  string    `json:"agentId"`
	Info     helloInfo `json:"info"`
}

type authMsg struct {
	Type      string `json:"type"`
	Signature string `json:"signature"`
}

type heartbeatMsg struct {
	Type         string `json:"type"`
	RunningCalls int    `json:"runningCalls"`
	// What still runs here, so the server can stop what it no longer knows
	// (calls of a server that restarted, background commands of a finished step).
	Calls []string  `json:"calls"`
	Jobs  []jobInfo `json:"jobs"`
}

type jobInfo struct {
	JobID  string  `json:"jobId"`
	StepID *string `json:"stepId"`
}

type outputMsg struct {
	Type   string `json:"type"`
	CallID string `json:"callId"`
	Stream string `json:"stream"`
	Chunk  string `json:"chunk"`
}

type resultMsg struct {
	Type   string `json:"type"`
	CallID string `json:"callId"`
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Denied bool   `json:"denied,omitempty"`
}

// callPayload is what the server signs.
type callPayload struct {
	CallID string          `json:"callId"`
	StepID *string         `json:"stepId"`
	Op     string          `json:"op"`
	Args   json.RawMessage `json:"args"`
	Ts     float64         `json:"ts"`
	// Limits the call to one project (isolate.go); absent: this machine's allowed folders.
	Isolate *Isolation `json:"isolate"`
}

// ---- operation arguments ------------------------------------------------------

const maxPath = 4096

var projectKeyRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type argError string

func (e argError) Error() string { return string(e) }

func checkPathArg(name, p string) error {
	if p == "" || len(p) > maxPath {
		return argError(name + " must be a path of 1 to 4096 characters")
	}
	return nil
}

func between(name string, v, lo, hi int) error {
	if v < lo || v > hi {
		return argError(fmt.Sprintf("%s must be between %d and %d", name, lo, hi))
	}
	return nil
}

type ExecArgs struct {
	Command    *string           `json:"command"`
	Argv       []string          `json:"argv"`
	Cwd        string            `json:"cwd"`
	TimeoutMs  int               `json:"timeoutMs"`
	Env        map[string]string `json:"env"`
	Stdin      *string           `json:"stdin"`
	TrackCwd   bool              `json:"trackCwd"`
	Background bool              `json:"background"`
	Approved   bool              `json:"approved"`
	MaxOutput  int               `json:"maxOutput"`
	// Bytes of output sent live while the command runs (both streams); past it
	// the live view says so and only the result carries the head and the tail.
	MaxStream int `json:"maxStream"`
	// The server rebuilds the output from what it received live: when nothing
	// was lost or cut, the result does not carry it a second time.
	OmitStreamed bool `json:"omitStreamed"`
	// When the result has to cut the output, the whole of it (stdout and
	// stderr, as they came, up to 50 MB) stays in this file on the machine.
	SaveFullTo string `json:"saveFullTo"`
	// Set by the terminal (terminal_run): the command runs in the terminal's
	// sandbox, which shows it only the allowed folders and /tmp.
	Terminal bool `json:"terminal,omitempty"`
	// No time limit: the call lasts as long as the command. When the command
	// does nothing for idleMs, or still works after remindMs, the call returns
	// and the command goes on in the background (state and jobId in the result).
	Follow   bool `json:"follow"`
	IdleMs   int  `json:"idleMs"`
	RemindMs int  `json:"remindMs"`
	// What the command leaves running when it ends is reported and followed,
	// so it can be stopped with the step.
	TrackLeft bool `json:"trackLeft"`
}

// How long a followed command may do nothing, or go on working, before the caller hears of it.
const (
	DefaultIdleMs   = 60_000
	DefaultRemindMs = 10 * 60_000
)

func checkFollow(idleMs, remindMs int) error {
	if err := between("idleMs", idleMs, 100, 24*3600*1000); err != nil {
		return err
	}
	return between("remindMs", remindMs, 100, 24*3600*1000)
}

// DefaultMaxStream is the live output of one command (the server keeps at most 2 MB per step).
const DefaultMaxStream = 1 << 20

func (a *ExecArgs) defaults() {
	a.TimeoutMs, a.MaxOutput, a.MaxStream = 120_000, 30_000, DefaultMaxStream
	a.IdleMs, a.RemindMs = DefaultIdleMs, DefaultRemindMs
}
func (a *ExecArgs) validate() error {
	if (a.Command != nil && *a.Command != "") == (len(a.Argv) > 0) {
		return argError("give either command or argv")
	}
	if err := checkPathArg("cwd", a.Cwd); err != nil {
		return err
	}
	if err := between("timeoutMs", a.TimeoutMs, 100, 2*3600*1000); err != nil {
		return err
	}
	if err := checkFollow(a.IdleMs, a.RemindMs); err != nil {
		return err
	}
	if len(a.SaveFullTo) > maxPath {
		return argError("saveFullTo is too long")
	}
	if err := between("maxStream", a.MaxStream, 0, 100_000_000); err != nil {
		return err
	}
	return between("maxOutput", a.MaxOutput, 1000, 10_000_000)
}

type JobArgs struct {
	JobID string `json:"jobId"`
}

func (a *JobArgs) defaults() {}
func (a *JobArgs) validate() error {
	if a.JobID == "" || len(a.JobID) > 128 {
		return argError("jobId is required")
	}
	return nil
}

// JobWaitArgs waits for a background command to end, go idle, or for remindMs.
type JobWaitArgs struct {
	JobID    string `json:"jobId"`
	IdleMs   int    `json:"idleMs"`
	RemindMs int    `json:"remindMs"`
}

func (a *JobWaitArgs) defaults() { a.IdleMs, a.RemindMs = DefaultIdleMs, DefaultRemindMs }
func (a *JobWaitArgs) validate() error {
	if err := (&JobArgs{JobID: a.JobID}).validate(); err != nil {
		return err
	}
	return checkFollow(a.IdleMs, a.RemindMs)
}

type ReadFileArgs struct {
	Path     string `json:"path"`
	Offset   int    `json:"offset"`
	Limit    int    `json:"limit"`
	Encoding string `json:"encoding"`
	MaxBytes int64  `json:"maxBytes"`
	// The hash the server already holds the content for: if the file still has
	// it, only the hash comes back (unchanged), not the content again.
	IfSha256 string `json:"ifSha256"`
	// Lines longer than this are cut here (minified files), not after the trip.
	MaxLineChars int `json:"maxLineChars"`
	// Text: bytes of content at most; the lines past it are left for a read
	// with offset (the model takes no more than this in one answer).
	MaxContentBytes int `json:"maxContentBytes"`
	// base64: images larger than this many pixels on a side are shrunk here.
	MaxImageEdge int `json:"maxImageEdge"`
}

func (a *ReadFileArgs) defaults() { a.Encoding, a.MaxBytes = "utf8", 10*1024*1024 }
func (a *ReadFileArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.Encoding != "utf8" && a.Encoding != "base64" {
		return argError("encoding must be utf8 or base64")
	}
	if a.Offset < 0 || a.Limit < 0 || a.Limit > 100_000 {
		return argError("offset and limit must be positive")
	}
	if a.MaxBytes < 1 || a.MaxBytes > 50*1024*1024 {
		return argError("maxBytes out of range")
	}
	if len(a.IfSha256) > 128 {
		return argError("ifSha256 is too long")
	}
	if err := between("maxContentBytes", a.MaxContentBytes, 0, 50*1024*1024); err != nil {
		return err
	}
	if err := between("maxImageEdge", a.MaxImageEdge, 0, 100_000); err != nil {
		return err
	}
	return between("maxLineChars", a.MaxLineChars, 0, 10_000_000)
}

type WriteFileArgs struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
	// Hash the file must have now. JSON null: must not exist. Absent: no check.
	ExpectedSha256 json.RawMessage `json:"expectedSha256"`
}

func (a *WriteFileArgs) defaults() { a.Encoding = "utf8" }
func (a *WriteFileArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.Encoding != "utf8" && a.Encoding != "base64" {
		return argError("encoding must be utf8 or base64")
	}
	return nil
}

type EditFileArgs struct {
	Path           string `json:"path"`
	OldString      string `json:"oldString"`
	NewString      string `json:"newString"`
	ReplaceAll     bool   `json:"replaceAll"`
	ExpectedSha256 string `json:"expectedSha256"`
}

func (a *EditFileArgs) defaults() {}
func (a *EditFileArgs) validate() error {
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.OldString == "" {
		return argError("oldString is required")
	}
	return nil
}

type GlobArgs struct {
	Pattern string `json:"pattern"`
	Path    string `json:"path"`
	Limit   int    `json:"limit"`
	// Leaves out hidden files and does not walk into hidden folders (.cache, .venv...).
	SkipHidden bool `json:"skipHidden"`
	// Bytes of result at most (the model gets no more than this anyway).
	MaxBytes int `json:"maxBytes"`
}

// DefaultSearchBytes caps a glob or grep answer: past it the model would not see more.
const DefaultSearchBytes = 100_000

func (a *GlobArgs) defaults() { a.Limit, a.MaxBytes = 1000, DefaultSearchBytes }
func (a *GlobArgs) validate() error {
	if a.Pattern == "" || len(a.Pattern) > 1000 {
		return argError("pattern is required")
	}
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if err := between("maxBytes", a.MaxBytes, 1000, 50_000_000); err != nil {
		return err
	}
	return between("limit", a.Limit, 1, 10_000)
}

type GrepArgs struct {
	Pattern    string `json:"pattern"`
	Path       string `json:"path"`
	Glob       string `json:"glob"`
	IgnoreCase bool   `json:"ignoreCase"`
	Mode       string `json:"mode"`
	Context    int    `json:"context"`
	Limit      int    `json:"limit"`
	MaxBytes   int    `json:"maxBytes"`
}

func (a *GrepArgs) defaults() { a.Mode, a.Limit, a.MaxBytes = "files", 500, DefaultSearchBytes }
func (a *GrepArgs) validate() error {
	if a.Pattern == "" || len(a.Pattern) > 10_000 {
		return argError("pattern is required")
	}
	if err := checkPathArg("path", a.Path); err != nil {
		return err
	}
	if a.Mode != "files" && a.Mode != "content" && a.Mode != "count" {
		return argError("mode must be files, content or count")
	}
	if err := between("context", a.Context, 0, 20); err != nil {
		return err
	}
	if err := between("maxBytes", a.MaxBytes, 1000, 50_000_000); err != nil {
		return err
	}
	return between("limit", a.Limit, 1, 10_000)
}

type PathArgs struct {
	Path      string `json:"path"`
	Recursive bool   `json:"recursive"`
}

func (a *PathArgs) defaults()       {}
func (a *PathArgs) validate() error { return checkPathArg("path", a.Path) }

type WorkspaceArgs struct {
	ProjectKey string `json:"projectKey"`
	// The project's folder on this agent: relative to the first allowed folder,
	// or absolute inside an allowed folder. Empty: <first allowed>/<projectKey>.
	Path string `json:"path"`
}

// FoldersArgs lists (or creates) a folder named like a project's folder:
// relative to the first allowed folder, or absolute inside an allowed one.
// Empty: the first allowed folder itself.
type FoldersArgs struct {
	Path   string `json:"path"`
	Create bool   `json:"create"`
}

func (a *FoldersArgs) defaults() {}
func (a *FoldersArgs) validate() error {
	if len(a.Path) > maxPath {
		return argError("path too long")
	}
	return nil
}

func (a *WorkspaceArgs) defaults() {}
func (a *WorkspaceArgs) validate() error {
	if !projectKeyRe.MatchString(a.ProjectKey) {
		return argError("invalid projectKey")
	}
	if len(a.Path) > maxPath {
		return argError("path too long")
	}
	return nil
}

type DeployArgs struct {
	ProjectKey  string  `json:"projectKey"`
	Version     string  `json:"version"`
	Tag         string  `json:"tag"`
	PreviousTag *string `json:"previousTag"`
	// The project's folder, as in workspace. Empty: <first allowed>/<projectKey>.
	Path string `json:"path"`
}

func (a *DeployArgs) defaults() {}
func (a *DeployArgs) validate() error {
	if !projectKeyRe.MatchString(a.ProjectKey) {
		return argError("invalid projectKey")
	}
	if a.Tag == "" {
		return argError("tag is required")
	}
	return nil
}

// AppStartArgs starts the project's app (one per key) with its command, in its folder.
type AppStartArgs struct {
	Key      string `json:"key"`
	Cwd      string `json:"cwd"`
	Command  string `json:"command"`
	Approved bool   `json:"approved"`
}

func (a *AppStartArgs) defaults() {}
func (a *AppStartArgs) validate() error {
	if !projectKeyRe.MatchString(a.Key) {
		return argError("invalid key")
	}
	if err := checkPathArg("cwd", a.Cwd); err != nil {
		return err
	}
	if strings.TrimSpace(a.Command) == "" || len(a.Command) > 10_000 {
		return argError("command must have 1 to 10000 characters")
	}
	return nil
}

// AppKeyArgs names one app (app_stop, app_attach).
type AppKeyArgs struct {
	Key string `json:"key"`
}

func (a *AppKeyArgs) defaults() {}
func (a *AppKeyArgs) validate() error {
	if !projectKeyRe.MatchString(a.Key) {
		return argError("invalid key")
	}
	return nil
}

type noArgs struct{}

func (a *noArgs) defaults()       {}
func (a *noArgs) validate() error { return nil }

type opArgs interface {
	defaults()
	validate() error
}

func parseArgs(raw json.RawMessage, a opArgs) error {
	a.defaults()
	if len(raw) == 0 || string(raw) == "null" {
		raw = []byte("{}")
	}
	if err := json.Unmarshal(raw, a); err != nil {
		return argError("invalid arguments: " + err.Error())
	}
	return a.validate()
}

// ---- results ------------------------------------------------------------------

// AppInfo is how an app is now. Times are Unix ms.
type AppInfo struct {
	Key       string  `json:"key"`
	Command   string  `json:"command"`
	Running   bool    `json:"running"`
	Stopped   bool    `json:"stopped"`
	StartedAt int64   `json:"startedAt"`
	EndedAt   *int64  `json:"endedAt"`
	Code      *int    `json:"code"`
	Signal    *string `json:"signal"`
}

type AppStartResult struct {
	Already bool    `json:"already"`
	App     AppInfo `json:"app"`
}

type AppStopResult struct {
	Stopped bool     `json:"stopped"`
	App     *AppInfo `json:"app"`
}

type AppStatusResult struct {
	Apps []AppInfo `json:"apps"`
}

type ExecResult struct {
	Code       *int    `json:"code"`
	Signal     *string `json:"signal"`
	Stdout     string  `json:"stdout"`
	Stderr     string  `json:"stderr"`
	Truncated  bool    `json:"truncated"`
	DurationMs int64   `json:"durationMs"`
	TimedOut   bool    `json:"timedOut"`
	Cwd        string  `json:"cwd,omitempty"`
	JobID      string  `json:"jobId,omitempty"`
	// The output was sent live in full and is left out here (omitStreamed).
	Streamed bool `json:"streamed,omitempty"`
	// The file with the whole output, when the result cut it (saveFullTo).
	FullOutput string `json:"fullOutput,omitempty"`
	// "idle" or "working" when a followed command went on in the background.
	State string `json:"state,omitempty"`
	// The command ended and left something running, followed as jobId.
	Left bool `json:"left,omitempty"`
	// Some live output was not sent (past maxStream): the result must carry it.
	liveCut bool
}

type JobOutputResult struct {
	Running bool   `json:"running"`
	Code    *int   `json:"code"`
	Stdout  string `json:"stdout"`
	Stderr  string `json:"stderr"`
	// "done", "idle" or "working".
	State string `json:"state"`
	// The file with the whole output, when this answer had to cut it.
	FullOutput string `json:"fullOutput,omitempty"`
}

// JobStatus is one background command of a step.
type JobStatus struct {
	JobID   string `json:"jobId"`
	Command string `json:"command"`
	State   string `json:"state"`
	Code    *int   `json:"code"`
	// Milliseconds since it started, and since it last did something.
	AgeMs  int64 `json:"ageMs"`
	IdleMs int64 `json:"idleMs"`
}

type JobListResult struct {
	Jobs []JobStatus `json:"jobs"`
}

type ReadFileResult struct {
	Content    string `json:"content"`
	Sha256     string `json:"sha256"`
	Size       int64  `json:"size"`
	TotalLines *int   `json:"totalLines,omitempty"`
	// The file still has the hash given in ifSha256: content is left out.
	Unchanged bool `json:"unchanged,omitempty"`
	// Set when an image was shrunk (maxImageEdge): its type and size now.
	MimeType string `json:"mimeType,omitempty"`
	Width    int    `json:"width,omitempty"`
	Height   int    `json:"height,omitempty"`
}

type WriteFileResult struct {
	Sha256 string `json:"sha256"`
	Size   int    `json:"size"`
}

type EditFileResult struct {
	Sha256       string `json:"sha256"`
	Replacements int    `json:"replacements"`
}

type GlobResult struct {
	Files     []string `json:"files"`
	Truncated bool     `json:"truncated"`
}

type GrepResult struct {
	Output    string `json:"output"`
	Truncated bool   `json:"truncated"`
}

type StatResult struct {
	Exists  bool     `json:"exists"`
	Type    string   `json:"type,omitempty"`
	Size    *int64   `json:"size,omitempty"`
	MtimeMs *float64 `json:"mtimeMs,omitempty"`
}

// FoldersResult answers "folders": where a project's folder would be and the
// folders next to it, for choosing or creating it from the server's UI.
type FoldersResult struct {
	// The first allowed folder (relative paths start there).
	Root string `json:"root"`
	// The asked folder, resolved.
	Path string `json:"path"`
	// It exists and is a folder.
	Exists bool `json:"exists"`
	// It exists but is not a folder.
	NotFolder bool `json:"notFolder,omitempty"`
	// Created by this call (create: true).
	Created bool `json:"created,omitempty"`
	// Its subfolders (names, hidden ones left out), when it exists.
	Folders   []string `json:"folders"`
	Truncated bool     `json:"truncated,omitempty"`
}

type WorkspaceResult struct {
	Path     string `json:"path"`
	Platform string `json:"platform"`
	Shell    string `json:"shell"`
	Sandbox  string `json:"sandbox"`
}

type DeployResult struct {
	Deployed   bool   `json:"deployed"`
	Skipped    bool   `json:"skipped"`
	Healthy    *bool  `json:"healthy,omitempty"`
	RolledBack bool   `json:"rolledBack"`
	Log        string `json:"log"`
}

// `cat > f <<'EOF'` (or tee): the start of a heredoc that only writes text to a file.
var writeHeredoc = regexp.MustCompile(`\b(?:cat|tee)\b[^<|]*<<-?\s*(?:'(\w+)'|"(\w+)"|(\w+))([^\n]*)$`)

// withoutWrittenText drops the text a command only writes to files: the body
// of a heredoc fed to cat or tee. That text is a document, not something the
// shell runs. A body the shell expands ($(…) or backticks with an unquoted
// delimiter) is kept, and so is one piped onwards. Same rule as the server's.
func withoutWrittenText(cmd string) string {
	lines := strings.Split(cmd, "\n")
	out := make([]string, 0, len(lines))
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		out = append(out, line)
		m := writeHeredoc.FindStringSubmatchIndex(line)
		if m == nil {
			continue
		}
		group := func(n int) (string, bool) {
			if m[2*n] < 0 {
				return "", false
			}
			return line[m[2*n]:m[2*n+1]], true
		}
		if rest, _ := group(4); strings.Contains(rest, "|") {
			continue
		}
		delim, quoted := group(1)
		if !quoted {
			delim, quoted = group(2)
		}
		if !quoted {
			delim, _ = group(3)
		}
		end := -1
		for j := i + 1; j < len(lines); j++ {
			if strings.TrimSpace(lines[j]) == delim {
				end = j
				break
			}
		}
		if end < 0 {
			continue
		}
		if !quoted {
			expands := false
			for _, l := range lines[i+1 : end] {
				if strings.Contains(l, "$(") || strings.Contains(l, "`") {
					expands = true
					break
				}
			}
			if expands {
				continue
			}
		}
		out = append(out, lines[end])
		i = end
	}
	return strings.Join(out, "\n")
}
