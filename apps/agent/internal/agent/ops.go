package agent

// The operations this machine runs for the server. Every call is checked here,
// against the configuration of this machine, whatever the server says: paths
// must be inside an allowed folder, secret files are never read, risky
// commands need a person's approval (or are always refused).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/efranceschi/autopilot/apps/agent/internal/codeindex"
)

// Denied is a refusal by this machine's policy (as opposed to an operation failing).
type Denied struct{ msg string }

func (d *Denied) Error() string { return d.msg }

func deny(format string, a ...any) error { return &Denied{fmt.Sprintf(format, a...)} }

// IsDenied reports whether err is a policy refusal.
func IsDenied(err error) bool {
	var d *Denied
	return errors.As(err, &d)
}

// OutputFunc receives command output while it runs.
type OutputFunc func(stream, chunk string)

type Ops struct {
	cfg       *Config
	auditFile string
	deny      []*regexp.Regexp
	shell     string
	rg        bool
	bwrap     bool

	// Set on a view limited to one project (isolate.go).
	fence *fence

	mu   *sync.Mutex
	jobs map[string]*job
	apps map[string]*app

	indexes *codeindex.Manager
}

// NewOps prepares the operations for a configuration. auditFile "" turns the audit log off.
func NewOps(cfg *Config, auditFile string) *Ops {
	o := &Ops{cfg: cfg, auditFile: auditFile, mu: &sync.Mutex{}, jobs: map[string]*job{}, apps: map[string]*app{}}
	patterns := cfg.DenyRead
	if patterns == nil {
		patterns = DefaultDenyRead
	}
	for _, g := range patterns {
		o.deny = append(o.deny, globToRegexp(g))
	}
	switch {
	case runtime.GOOS == "windows":
		o.shell = "cmd"
	case has("bash"):
		o.shell = "bash"
	default:
		o.shell = "sh"
	}
	o.rg = has("rg")
	o.bwrap = runtime.GOOS == "linux" && has("bwrap")
	o.indexes = o.newIndexes()
	usePathConfig(cfg)
	go commandPATH() // works the PATH out now, not on the first command
	return o
}

func has(bin string) bool {
	_, err := exec.LookPath(bin)
	return err == nil
}

func globToRegexp(g string) *regexp.Regexp {
	q := regexp.QuoteMeta(g)
	q = strings.ReplaceAll(q, `\*`, ".*")
	q = strings.ReplaceAll(q, `\?`, ".")
	return regexp.MustCompile("(?i)^" + q + "$")
}

func sha(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func (o *Ops) roots() []string { return o.cfg.AllowedRoots }

func (o *Ops) sandboxMode() string {
	if o.cfg.Sandbox == "bwrap" && o.bwrap {
		return "bwrap"
	}
	return "none"
}

// RunIsolated runs one operation limited to what isolate says; nil: as Run.
func (o *Ops) RunIsolated(ctx context.Context, isolate *Isolation, op string, raw json.RawMessage, stepID *string, onOutput OutputFunc) (any, error) {
	if isolate == nil {
		return o.Run(ctx, op, raw, stepID, onOutput)
	}
	v, err := o.view(isolate)
	if err != nil {
		o.audit(stepID, op, "isolated: "+isolate.Root, false)
		return nil, err
	}
	return v.Run(ctx, op, raw, stepID, onOutput)
}

// Run validates the arguments of one operation and runs it.
func (o *Ops) Run(ctx context.Context, op string, raw json.RawMessage, stepID *string, onOutput OutputFunc) (result any, err error) {
	var what string
	defer func() { o.audit(stepID, op, what, err == nil) }()
	parse := func(a opArgs) error {
		if err := parseArgs(raw, a); err != nil {
			return fmt.Errorf("invalid arguments for %s: %w", op, err)
		}
		return nil
	}
	switch op {
	case "explore":
		var a ExploreArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = strings.Join(a.Queries, " ")
		if len(what) > 500 {
			what = what[:500]
		}
		return o.explore(ctx, &a, true)
	case "exec":
		var a ExecArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.commandText()
		if len(what) > 500 {
			what = what[:500]
		}
		return o.exec(ctx, &a, stepID, onOutput)
	case "job_output":
		var a JobArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.JobID
		return o.jobOutput(&a, stepID)
	case "job_wait":
		var a JobWaitArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.JobID
		return o.jobWait(ctx, &a, stepID)
	case "job_list":
		var a noArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		return o.jobList(stepID), nil
	case "job_kill":
		var a JobArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.JobID
		return o.jobKill(&a), nil
	case "read_file":
		var a ReadFileArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.readFile(&a)
	case "write_file":
		var a WriteFileArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.writeFile(&a)
	case "edit_file":
		var a EditFileArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.editFile(&a)
	case "edit_files":
		var a EditFilesArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = fmt.Sprintf("%s (%d)", a.Changes[0].Path, len(a.Changes))
		return o.editFiles(&a)
	case "port":
		var a PortArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		return o.port(&a)
	case "port_wait":
		var a PortWaitArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = fmt.Sprintf("%s %d", a.JobID, a.Port)
		return o.portWait(ctx, &a, stepID)
	case "http":
		var a HTTPArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		// Without the query: it may carry a secret.
		u, _, _ := strings.Cut(a.Requests[0].URL, "?")
		what = fmt.Sprintf("%s %s (%d)", a.Requests[0].Method, u, len(a.Requests))
		return o.http(ctx, &a)
	case "glob":
		var a GlobArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.glob(ctx, &a)
	case "grep":
		var a GrepArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.grep(ctx, &a)
	case "stat":
		var a PathArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.stat(&a)
	case "mkdir":
		var a PathArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		real, err := o.checkPath(a.Path)
		if err != nil {
			return nil, err
		}
		return struct{}{}, os.MkdirAll(real, 0o755)
	case "remove":
		var a PathArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.remove(&a)
	case "workspace":
		var a WorkspaceArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.ProjectKey
		if a.Path != "" {
			what += " " + a.Path
		}
		return o.workspaceAt(a.ProjectKey, a.Path)
	case "folders":
		var a FoldersArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		return o.folders(&a)
	case "list_dir":
		var a ListDirArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path
		if a.Ref != "" {
			what += " " + a.Ref + ":" + a.Sub
		}
		return o.listDir(ctx, &a)
	case "read_ref":
		var a ReadRefArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path + " " + a.Ref + ":" + a.Sub
		return o.readRef(ctx, &a)
	case "grep_ref":
		var a GrepRefArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Path + " " + a.Ref
		return o.grepRef(ctx, &a)
	case "deploy":
		var a DeployArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.ProjectKey
		return o.deploy(ctx, &a)
	case "terminal_run":
		var a TerminalArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Command
		return o.terminalRun(ctx, &a, onOutput)
	case "app_start":
		var a AppStartArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Key + " " + a.Command
		return o.appStart(&a)
	case "app_stop":
		var a AppKeyArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Key
		return o.appStop(&a), nil
	case "app_status":
		var a noArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		return o.appStatus(), nil
	case "app_attach":
		var a AppKeyArgs
		if err = parse(&a); err != nil {
			return nil, err
		}
		what = a.Key
		return o.appAttach(ctx, &a, onOutput)
	}
	return nil, fmt.Errorf("unknown operation %q", op)
}

func (o *Ops) audit(stepID *string, op, what string, ok bool) {
	if o.auditFile == "" {
		return
	}
	line, _ := json.Marshal(map[string]any{"ts": time.Now().UTC().Format(time.RFC3339Nano), "stepId": stepID, "op": op, "what": what, "ok": ok})
	f, err := os.OpenFile(o.auditFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(line, '\n'))
}

// ---- policy ------------------------------------------------------------------------

// checkPath resolves a path (symlinks included, also for a file not created yet)
// and requires it inside an allowed folder.
func (o *Ops) checkPath(p string) (string, error) {
	if !filepath.IsAbs(p) {
		return "", deny("path must be absolute: %s", p)
	}
	probe := filepath.Clean(p)
	var rest []string
	for {
		if _, err := os.Lstat(probe); err == nil {
			break
		}
		up := filepath.Dir(probe)
		if up == probe {
			break
		}
		rest = append([]string{filepath.Base(probe)}, rest...)
		probe = up
	}
	real, err := filepath.EvalSymlinks(probe)
	if err != nil {
		return "", deny("cannot resolve %s: %v", p, err)
	}
	real = filepath.Join(append([]string{real}, rest...)...)
	for _, r := range o.roots() {
		if isInside(r, real) {
			return real, nil
		}
	}
	if o.fence != nil {
		return "", deny("outside this project's folder, and its commands are isolated: %s (a person can free a folder in the project's settings)", p)
	}
	return "", deny("outside the folders allowed on this machine: %s", p)
}

func (o *Ops) unreadable(name string) bool {
	for _, r := range o.deny {
		if r.MatchString(name) {
			return true
		}
	}
	return false
}

func (o *Ops) checkReadable(real string) error {
	if name := filepath.Base(real); o.unreadable(name) {
		return deny("this machine does not let files named %s be read", name)
	}
	return nil
}

// checkTyped checks a command a person wrote and started (the terminal, the
// app): reading another address is theirs to do.
func (o *Ops) checkTyped(text string, approved bool) error {
	r := RiskOf(text, o.roots()...)
	if r != nil && r.ID == "http_read" {
		return nil
	}
	return o.checkRisk(r, approved)
}

// checkRisk refuses a risky command unless a person approved it, and names
// the command, so whoever reads the refusal knows what to look at.
func (o *Ops) checkRisk(r *CommandRisk, approved bool) error {
	if r == nil {
		return nil
	}
	if o.cfg.RiskyCommands == "deny" {
		return deny("risky commands are refused on this machine (%s)", r.Command)
	}
	if !approved {
		return deny("risky command needs a person's approval in Auto Pilot: %s", r.Command)
	}
	return nil
}

// Variables that look like credentials are not passed to commands.
var secretEnv = regexp.MustCompile(`(?i)(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH)`)

// Passed although their names look like credentials: the path of the ssh-agent's
// socket holds no secret, and without it git can't reach a remote over SSH with
// the keys loaded on this machine.
var keepEnv = map[string]bool{"SSH_AUTH_SOCK": true}

func commandEnv(extra map[string]string) []string {
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if (secretEnv.MatchString(k) && !keepEnv[k]) || strings.HasPrefix(k, "AUTOPILOT_") || k == "GIT_TERMINAL_PROMPT" {
			continue
		}
		if _, over := extra[k]; over {
			continue
		}
		if k == "PATH" && runtime.GOOS != "windows" {
			continue // the full PATH comes below
		}
		env = append(env, kv)
	}
	if _, over := extra["PATH"]; !over && runtime.GOOS != "windows" {
		env = append(env, "PATH="+commandPATH())
	}
	env = append(env, "GIT_TERMINAL_PROMPT=0")
	for k, v := range extra {
		env = append(env, k+"="+v)
	}
	return env
}

// ---- files ---------------------------------------------------------------------------

func (o *Ops) readFile(a *ReadFileArgs) (*ReadFileResult, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if err := o.checkReadable(real); err != nil {
		return nil, err
	}
	st, err := os.Stat(real)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("not a file: %s", a.Path)
	}
	if st.Size() > a.MaxBytes {
		return nil, fmt.Errorf("file too large (%d bytes)", st.Size())
	}
	buf, err := os.ReadFile(real)
	if err != nil {
		return nil, err
	}
	r := &ReadFileResult{Sha256: sha(buf), Size: int64(len(buf))}
	if a.IfSha256 != "" && a.IfSha256 == r.Sha256 {
		r.Unchanged = true // the server has this content already
		return r, nil
	}
	if a.Encoding == "base64" {
		if a.MaxImageEdge > 0 {
			if img := shrinkImage(buf, a.MaxImageEdge); img != nil {
				r.Content, r.MimeType, r.Width, r.Height = b64(img.data), img.mime, img.width, img.height
				return r, nil
			}
			if len(buf) > maxImageBytes {
				return nil, fmt.Errorf("image too large to send (%d bytes) and not shrinkable here (PNG, JPEG and GIF are)", len(buf))
			}
		}
		r.Content = b64(buf)
		return r, nil
	}
	if isBinary(buf) {
		return nil, errors.New("binary file: read it with encoding base64")
	}
	lines := strings.Split(string(buf), "\n")
	total := len(lines)
	from := 0
	if a.Offset > 0 {
		from = min(a.Offset-1, total)
	}
	to := total
	if a.Limit > 0 {
		to = min(from+a.Limit, total)
	}
	shown := lines[from:to]
	if a.MaxLineChars > 0 {
		for i, l := range shown {
			if len(l) > a.MaxLineChars && utf8.RuneCountInString(l) > a.MaxLineChars {
				shown[i] = string([]rune(l)[:a.MaxLineChars]) + "…"
			}
		}
	}
	if a.MaxContentBytes > 0 {
		// Whole lines up to the limit (at least one): the rest is read with offset.
		size := 0
		for i, l := range shown {
			if size += len(l) + 1; size > a.MaxContentBytes && i > 0 {
				shown = shown[:i]
				break
			}
		}
	}
	r.Content = strings.Join(shown, "\n")
	r.TotalLines = &total
	return r, nil
}

func isBinary(b []byte) bool {
	n := min(len(b), 8000)
	for _, c := range b[:n] {
		if c == 0 {
			return true
		}
	}
	return false
}

func currentHash(real string) (*string, error) {
	b, err := os.ReadFile(real)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	h := sha(b)
	return &h, nil
}

func atomicWrite(real string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(real), 0o755); err != nil {
		return err
	}
	mode := os.FileMode(0o644)
	if st, err := os.Stat(real); err == nil {
		mode = st.Mode().Perm()
	}
	tmp := fmt.Sprintf("%s.autopilot-%d.tmp", real, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, real); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func (o *Ops) writeFile(a *WriteFileArgs) (*WriteFileResult, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if len(a.ExpectedSha256) > 0 {
		now, err := currentHash(real)
		if err != nil {
			return nil, err
		}
		if string(a.ExpectedSha256) == "null" {
			if now != nil {
				return nil, errors.New("the file already exists: read it before writing it")
			}
		} else {
			var want string
			if err := json.Unmarshal(a.ExpectedSha256, &want); err != nil {
				return nil, argError("expectedSha256 must be a string or null")
			}
			if now == nil || *now != want {
				return nil, errors.New("the file changed since it was read: read it again")
			}
		}
	}
	data := []byte(a.Content)
	if a.Encoding == "base64" {
		if data, err = unb64(a.Content); err != nil {
			return nil, argError("content is not valid base64")
		}
	}
	if err := atomicWrite(real, data); err != nil {
		return nil, err
	}
	return &WriteFileResult{Sha256: sha(data), Size: len(data)}, nil
}

func (o *Ops) editFile(a *EditFileArgs) (*EditFileResult, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	if err := o.checkReadable(real); err != nil {
		return nil, err
	}
	buf, err := os.ReadFile(real)
	if err != nil {
		return nil, err
	}
	if a.ExpectedSha256 != "" && sha(buf) != a.ExpectedSha256 {
		return nil, errors.New("the file changed since it was read: read it again")
	}
	text := string(buf)
	count := strings.Count(text, a.OldString)
	if count == 0 {
		return nil, errors.New("old_string not found in the file")
	}
	if count > 1 && !a.ReplaceAll {
		return nil, fmt.Errorf("old_string found %d times: give more context or use replace_all", count)
	}
	n := 1
	if a.ReplaceAll {
		n = -1
	}
	data := []byte(strings.Replace(text, a.OldString, a.NewString, n))
	if err := atomicWrite(real, data); err != nil {
		return nil, err
	}
	reps := 1
	if a.ReplaceAll {
		reps = count
	}
	return &EditFileResult{Sha256: sha(data), Replacements: reps}, nil
}

func (o *Ops) stat(a *PathArgs) (*StatResult, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(real)
	if err != nil {
		return &StatResult{Exists: false}, nil
	}
	t := "other"
	if st.Mode().IsRegular() {
		t = "file"
	} else if st.IsDir() {
		t = "dir"
	}
	size := st.Size()
	mt := float64(st.ModTime().UnixNano()) / 1e6
	return &StatResult{Exists: true, Type: t, Size: &size, MtimeMs: &mt}, nil
}

func (o *Ops) remove(a *PathArgs) (struct{}, error) {
	real, err := o.checkPath(a.Path)
	if err != nil {
		return struct{}{}, err
	}
	for _, r := range o.roots() {
		if r == real {
			return struct{}{}, deny("an allowed folder itself cannot be removed")
		}
	}
	if a.Recursive {
		return struct{}{}, os.RemoveAll(real)
	}
	err = os.Remove(real)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	return struct{}{}, err
}

func (o *Ops) workspace(projectKey string) (*WorkspaceResult, error) {
	return o.workspaceAt(projectKey, "")
}

// workspaceAt is the project's folder: path (relative to the first allowed
// folder, or absolute inside an allowed one) or <first allowed>/<projectKey>.
// It is created when missing.
func (o *Ops) workspaceAt(projectKey, path string) (*WorkspaceResult, error) {
	if len(o.roots()) == 0 {
		return nil, deny("no allowed folder configured on this machine (run: autopilot-agent allow <dir>)")
	}
	root := o.roots()[0]
	dir := filepath.Join(root, projectKey)
	if path != "" {
		dir = filepath.FromSlash(path)
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(root, dir)
		}
		if _, err := o.checkPath(dir); err != nil {
			return nil, deny("the project's folder %s is outside the folders allowed on this agent (%s)", path, strings.Join(o.roots(), ", "))
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	inside := false
	for _, r := range o.roots() {
		if isInside(r, real) {
			inside = true
		}
	}
	if !inside || (path == "" && !isInside(root, real)) {
		return nil, deny("workspace escapes the allowed folder")
	}
	return &WorkspaceResult{Path: real, Platform: Platform(), Shell: o.shell, Sandbox: o.sandboxMode()}, nil
}

// maxFolders caps the subfolders listed by "folders".
const maxFolders = 500

// folders resolves a project folder the way workspaceAt does, lists its
// subfolders and, with create, makes it. Nothing outside the allowed folders.
func (o *Ops) folders(a *FoldersArgs) (*FoldersResult, error) {
	if len(o.roots()) == 0 {
		return nil, deny("no allowed folder configured on this machine (run: autopilot-agent allow <dir>)")
	}
	root := o.roots()[0]
	dir := root
	if a.Path != "" {
		dir = filepath.FromSlash(a.Path)
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(root, dir)
		}
	}
	real, err := o.checkPath(dir)
	if err != nil {
		return nil, deny("the folder %s is outside the folders allowed on this agent (%s)", a.Path, strings.Join(o.roots(), ", "))
	}
	res := &FoldersResult{Root: root, Path: real, Folders: []string{}}
	st, err := os.Stat(real)
	switch {
	case err == nil && !st.IsDir():
		res.NotFolder = true
		return res, nil
	case err != nil && !errors.Is(err, os.ErrNotExist):
		return nil, err
	case err != nil:
		if !a.Create {
			return res, nil
		}
		if err := os.MkdirAll(real, 0o755); err != nil {
			return nil, err
		}
		res.Created = true
	}
	res.Exists = true
	entries, err := os.ReadDir(real)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		isDir := e.IsDir()
		if !isDir && e.Type()&os.ModeSymlink != 0 {
			if t, err := os.Stat(filepath.Join(real, name)); err == nil && t.IsDir() {
				isDir = true
			}
		}
		if !isDir {
			continue
		}
		if len(res.Folders) == maxFolders {
			res.Truncated = true
			break
		}
		res.Folders = append(res.Folders, name)
	}
	return res, nil
}

func (o *Ops) deploy(ctx context.Context, a *DeployArgs) (*DeployResult, error) {
	target, ok := o.cfg.Deploy[a.ProjectKey]
	if !ok {
		return &DeployResult{Skipped: true, Log: fmt.Sprintf("Nenhum deploy configurado nesta máquina para %s (autopilot-agent deploy %s --command ...).", a.ProjectKey, a.ProjectKey)}, nil
	}
	ws, err := o.workspaceAt(a.ProjectKey, a.Path)
	if err != nil {
		return nil, err
	}
	prev := ""
	if a.PreviousTag != nil {
		prev = *a.PreviousTag
	}
	return Deploy(ctx, ws.Path, target, a.Version, a.Tag, prev)
}
