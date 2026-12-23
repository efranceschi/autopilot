/** Waiting for something by sleeping, instead of following what runs. */

/** Waits for a service to answer, which has no process to follow. */
const ASKS_SERVICE = /\b(curl|wget|nc|pg_isready|redis-cli|mysqladmin)\b/;
/** Below this a pause gives something time to happen; from here on it is a guess of how long a thing takes. */
const LONG_SLEEP_SEC = 10;

/** The command waits by sleeping (a loop that looks again, or a long sleep) instead of following what runs. */
export function waitsBySleeping(cmd: string) {
  // What a heredoc writes or a quoted text says is not what runs.
  const line = cmd.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1(?=\n|$)/g, " ").replace(/'[^']*'|"[^"]*"/g, '""').replace(/(^|\s)#.*$/gm, "$1");
  for (const [loop] of line.matchAll(/\b(?:while|until|for)\b[\s\S]*?[\s;]done(?=\s*(?:$|[;&|)>\n]))/g)) if (/(^|[\s;(])sleep\s/.test(loop) && !ASKS_SERVICE.test(loop)) return true;
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
  const alone = line.replace(/\b(?:while|until|for)\b[\s\S]*?[\s;]done(?=\s*(?:$|[;&|)>\n]))/g, " ");
  return [...alone.matchAll(/(?:^|[;&|(\n]|\b(?:do|then|else)\s)\s*sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?!\s*&(?!&))(?![\d.\w])/g)].some((m) => Number(m[1]) * units[m[2] || "s"]! >= LONG_SLEEP_SEC);
}
export const NO_SLEEP =
  "Não executado: do not wait with sleep. Run the long command directly, without nohup, & or a log file: the answer comes the moment it ends, however long it takes, and if it goes on you get its job id for process with action wait. For something already running on its own (a script that detached itself), use process with action wait and file, the file it writes when it ends, plus log to see the end of its output. For a service that is starting, a short loop that asks it with curl is fine.";
