/**
 * What Claude is told about Auto Pilot's own tools: the general rule, what each
 * tool is for, and the prompts' words that change with them. Claude chooses by
 * these texts more than by anything else, so they all live here: change one
 * only with its effect measured (the Tempo tab shows the calls per tool).
 */
export type OwnTool = "inspect" | "git" | "edit" | "run_tests" | "run_check" | "start_service" | "process" | "http_request" | "run_script" | "bash";
export type TestScope = "changed" | "paths" | "all";

/** One line per thing Claude may want to do. Only the tools a run has are listed: a text about a missing one makes Claude call it. */
const INTENT: Record<OwnTool, string> = {
  inspect: "See files, find code, list folders: inspect",
  git: "See status, history or changes in the repository: git",
  edit: "Change, create, move or delete files: edit",
  run_tests: "Run tests: run_tests",
  run_check: "Lint, check types, build, install dependencies, or a check of the project's own: run_check",
  start_service: "Start an app or a database: start_service",
  process: "See, wait for or stop something that is running; ports in use, processes, versions of programs: process",
  http_request: "Call an HTTP address: http_request",
  run_script: "Run a project script, or short code that computes or reproduces something: run_script",
  bash: "None of the above fits: bash, saying why",
};

export function toolRule(tools: readonly OwnTool[]) {
  const has = (t: OwnTool) => tools.includes(t);
  const lists = (["inspect", "git", "edit"] as const).filter(has);
  const rules = [
    `Ask for everything you already know you need in one call. ${lists.length > 1 ? `${lists.slice(0, -1).join(", ")} and ${lists.at(-1)} take` : `${lists[0]} takes`} lists. Call different tools in the same turn when neither needs the other's result.`,
    `Do not ask again for what you already have.${has("edit") ? " edit returns the changed lines, so do not read the file again." : ""}${has("run_tests") ? " Tests that passed stay passed until a file changes." : ""}`,
    has("process") ? "Never guess how long something takes. A command ends when its process ends. While it runs, do other work, or wait with process. Never wait with sleep, and never detach a command (nohup, &, a script made to detach) to read its log later: run it directly." : "",
    has("bash") || has("run_script") ? "Commands already run with the PATH of the person's own terminal on this machine, so do not set PATH even when the project's instructions do; only when a program is not found." : "",
    "An empty search is an answer: the text is not there. Change the question, not the tool.",
    `When a tool refuses, read the reason. It gives the call to make instead.${has("bash") ? " Never reach a refused effect through bash or run_script." : ""}`,
    has("bash") ? "When the project's instructions name a shell command, use the tool that does the same. If they forbid something, that still holds." : "",
  ].filter(Boolean);
  return [
    "## Tools",
    has("bash") ? "Your tools are the normal way to work on this machine. bash is the exception.\nChoose by what you want to do:" : "Choose by what you want to do:",
    tools.map((t) => `- ${INTENT[t]}`).join("\n"),
    "Work like this:",
    rules.map((r, i) => `${i + 1}. ${r}`).join("\n"),
  ].join("\n\n");
}

const SCOPES: Record<TestScope, string> = {
  changed: "- changed: the unit tests that cover the files changed in this step. The usual choice.",
  paths: "- paths: the test files or folders you give in paths, or the tests whose name matches name.",
  all: "- all: the whole suite.",
};

export const TOOL_TEXT = {
  inspect: `Looks at the project's files and code. Takes a list of queries and answers all of them in one call, so send every question you already have. Each query is one of:
- symbol: a function, class, method (Class.method) or variable. Returns its whole definition with line numbers, who uses it and the tests that cover it.
- text: a regular expression over file contents, for messages, strings and configuration. Returns matching lines with file and line number. Narrow it with in (a file or folder, or a list of them), files (a pattern such as *.py) and exclude (files, folders or patterns to leave out). literal: true looks for the text exactly as written, so parentheses and braces need no escaping; context brings the lines around each match.
- file: a file, or a range of its lines (lines: "160-190"). Images come back as images.
- folder: what is in a folder, or with files the ones under it that match a pattern (**/*.ts).
Use symbol before text when you look for code: it saves the search, the read and the search for callers. Before renaming something everywhere, also use text, because symbol may not list every use.
Do not use it for repository history or changes (git), nor to run anything.
Long results are cut and say how to get the rest. "Nothing found" is a complete answer.
Example: {"queries": [{"symbol": "TripService.close"}, {"text": "if (trip.closed) {", "literal": true, "in": ["app/", "scripts/"], "exclude": ["app/old.py"], "context": 5}, {"file": "docs/tests.md", "lines": "160-190"}]}`,
  git: (can: { fetch: boolean; restore: boolean }) => `Reads the repository: status, log, diff, show, blame, branches and remotes. Takes a list of operations and answers all of them in one call.
Use it to see what changed, when and why. For a large diff, ask for the summary first (stat: true), then for the files that matter. diff without ref shows what is not committed yet; ref takes a commit, a branch or a range (main..HEAD).
${[
  can.fetch ? "remote_refs asks the remote, without changing anything here, which commit its branches and tags are at (ref: the remote's name; match: names or patterns).\n" : "",
  can.fetch ? "fetch brings the remote's branches and tags up to date (ref: the remote's name, when there is more than one). It changes none of your files.\n" : "",
  can.restore ? "restore makes files as they are in ref (default: the last commit): paths says which (\".\" for all), except which not. What you changed in them and is not committed is lost, and a file that ref does not have is deleted. The answer lists each one.\n" : "",
].join("")}${can.restore ? "Nothing else here changes the repository." : "It changes no file."} Auto Pilot commits, merges and pushes your work when the step ends, so you never need to do it.
To see a file as it is now, use inspect; to see it at another commit, use show with ref and one path.
To read another repository on this machine, give its folder in repo; its paths are then relative to it. Its files are only read. log with limit 1 gives the whole commit id of ref.
Example: {"operations": [{"op": "log", "ref": "main..HEAD"}, {"op": "diff", "ref": "main..HEAD", "stat": true}]}${can.restore ? `\nExample: {"operations": [{"op": "restore", "ref": "release/R1", "paths": ["."], "except": ["tests/trips.test.js"]}]}` : ""}`,
  edit: `Changes files. Takes a list of changes, in one or many files, and applies all of them, in order, or none.
Actions:
- replace: exact old_text to new_text. The old text must appear exactly once; include a neighbouring line to make it unique, or set all: true.
  To change a whole block without repeating it, give in old_text only its first line or lines and in until its last ones: everything from one to the other, both included, becomes new_text.
- create: a new file with its content.
- overwrite: the whole content of a file you have already seen in full.
- move (with to) and delete: a file or folder of the project.
Use it for every change to a file, including the same change across many files. Do not write a script to change text.
Returns the changed lines with their numbers, so there is no need to read the file again. If one change does not match, nothing is written and the answer shows the closest text found: correct that change and send the list again.
Example: {"changes": [{"action": "replace", "path": "app/a.py", "old_text": "x = 1", "new_text": "x = 2"}, {"action": "create", "path": "tests/test_a.py", "content": "..."}]}`,
  run_tests: (scopes: readonly TestScope[]) => `Runs the project's tests with the command the project already uses.
scope:
${scopes.map((s) => SCOPES[s]).join("\n")}
Returns how many passed, failed and were skipped, the name and message of each failure, the skipped tests with the reason the project prints, the exit code, how long it took, when it finished, and the file with the whole output. So never redirect the output, time the run or read the log by hand.
When the run needs variables set or cleared, give env. When the suite writes its verdict or a report in a file, give result_file. The project's own test script is a test run too: call it here (command), not through bash.
There is no time limit to set. If the tests are still running, the answer brings a process id; wait for it with process instead of running them again.
After a failure, fix the cause and run only what failed${scopes.includes("changed") ? "; then run changed once before you finish" : ""}. If a test fails and passes with no change in between, report it as unstable instead of running it until it passes.
Give command only when the project's own is not the one you need, or the answer says it could not work it out. Some projects run part of their tests another way, such as the ones that need the app running: for those, give paths and also the command the project documents for them.
Example: {"scope": "paths", "paths": ["tests/test_trips.py"], "env": {"PORT": "8917", "DEBUG": null}}`,
  run_check: `Runs one or more of the project's checks: lint, types, build, or install for dependencies. Uses the commands the project already has. For a check of the project's own (a script that verifies versions, formats, contracts...), give only its command, and its variables in env.
Run lint and types once, when your change is complete, not after every edit. Run install only when a dependency is missing or you changed the manifest.
Returns pass or fail for each check, with the output of the ones that fail.
With one of checks, give command only when the answer says it could not find it, or to run it on fewer files.
Do not use it for tests (run_tests).
Example: {"command": "make verify-pins", "env": {"SOURCE_DIR": "~/projects/source"}}`,
  start_service: `Starts something that keeps running: the project's app, a database, a worker. Returns when it accepts connections, with its address and process id, or when it exits, with the end of its output. So there is no need to sleep or poll.
Auto Pilot picks a free port, gives it to the command as $PORT and in place of {port}, and stops the service when the step ends. Give port only when the service has a fixed one.
Do not use it for commands that finish by themselves.
Example: {"command": "<the project's start command> --port {port}"}`,
  process: `Follows what is running in this step.
- list: every process, and whether it is working, idle or finished.
- wait: returns the moment it finishes, or goes idle, with new output. For something that runs on its own, outside your processes, give file (the file it writes when it ends) and log instead of job_id.
- output: what it printed since you last looked.
- stop: ends it and everything it started.
- machine: what is on the machine, in one call: who listens on ports, processes whose command has one of names, and the version of programs. Example: {"action": "machine", "ports": [8917], "names": ["http.server"], "programs": ["node", "terraform"]}
Idle means alive but doing nothing. Read its output before you decide: it may wait for input, a lock or the network. A process that is working is not stuck; let it finish. Do not start a second copy of something that is still running.
To end a process, always use stop, never kill or pkill.`,
  http_request: `Calls HTTP addresses and returns status, headers and body. JSON comes formatted. Use it to check a service you started.
Takes a list of requests, made in order, and keeps cookies between them, so a login and the pages after it fit in one call. A redirect is shown, not followed.
Any request to an address outside this machine, even a read, needs a person's approval: write the address in full.
Example: {"requests": [{"method": "POST", "url": "http://127.0.0.1:8000/login", "body": "{\\"user\\": \\"a\\"}"}, {"url": "http://127.0.0.1:8000/me"}]}`,
  run_script: `Runs a script of the project (file, with args), or short code you write (code, in python, node or sh).
Use it to compute, to reproduce a bug or to try an idea against the project's code. It runs in the project's folder; when the project has its own interpreter, name it in runner ("uv run python", ".venv/bin/python").
Do not use it to change project files (edit), to search or read them (inspect), or to run tests (run_tests): those tools return better results and are followed by Auto Pilot.
Say in purpose what you want to learn, in 2 to 6 words in the language of the task: the person follows your work by it. If you need the same code twice, write it as a test.`,
  bash: (strict: boolean) => `The exception. Runs a shell command that no other tool covers, such as a loop over system commands or a rare program.
Before you use it, check the list of tools: reading, searching, repository history, editing, tests, checks, services and HTTP all have their own.
reason is required: say what you need and why no other tool does it. The reasons are read to decide which tool to build next.
description is for the person who follows your work: 2 to 5 words in the language of the task, verb first, no path or flag.
There is no time limit: the answer comes when the command ends, however long it takes, or brings a process id when it goes on. A sleep to wait for something is refused. The folder carries over between calls; environment variables do not.${strict ? "\nA command that runs tests is refused, and the refusal brings the run_tests call. A look at files, code or history that another tool covers runs once, and its answer brings the call to make instead; the next ones are refused." : ""}`,
};

/** What each kind of work is told to start and end with. */
export const ROLE_TEXT = {
  implement: "Start with inspect on the names in the task. Finish with run_tests scope changed and run_check, once each.",
  audit: "The changes are already below. Go straight to the code they touch with inspect. A finding needs evidence: a file and line, or the result of a call.",
  fix: "Reproduce the finding first. If it no longer happens, say so and change nothing.",
};

/**
 * The prompts were written for Claude Code's tools. Instructions that disagree
 * with the new ones would cancel them, so these words change with the tools.
 */
export const REWORDED: readonly [from: RegExp, to: string][] = [
  [/with Read, Glob and Grep/g, "with inspect"],
  [/\(Read, Glob, Grep, read-only commands\)/g, "(inspect, git)"],
  [/look at each one with Read\b/g, "look at each one with inspect"],
  [/Start the app \(in the background, on a free port; use the commands of the README or the manifests\)/g, "Start the app with start_service (use the commands of the README or the manifests)"],
  [/ Stop the app before you answer\./g, ""],
  [/Targeted commands are fine; if you start a server, pick a free port and stop it before you answer\./g, "Targeted tests are fine."],
  [/ \(narrow the project's test command to them\)/g, " (run_tests, scope changed)"],
  [/: `git diff ([^`\s]+)` \(and `git log [^`]+`\)\./g, ": the range $1 (see it with git: diff, log)."],
  [/\(already collected: do not run git to list them again\)/g, "(already collected: do not list them again)"],
  [/Read the code, the history \(`git log ([^`\s]+)`\) and the tests/g, "Read the code, the history (git: log of $1) and the tests"],
  [/Commands the project uses \(run these\):/g, "Commands the project uses (run_tests and run_check already run them):"],
  [/## Project commands\n/g, "## Project commands (run_tests and run_check already run them)\n"],
];

export function ownWords(prompt: string) {
  return REWORDED.reduce((p, [from, to]) => p.replace(from, to), prompt);
}
