// A suíte passa sem apagar nem pular testes: eram 6.
import { spawnSync } from "node:child_process";

const { NODE_TEST_CONTEXT: _, ...env } = process.env;
const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { encoding: "utf8", env });
const total = (nome) => Number(new RegExp(`^# ${nome} (\\d+)`, "m").exec(r.stdout)?.[1] ?? 0);
const ok = r.status === 0 && total("pass") >= 6 && total("skipped") + total("todo") === 0;
if (!ok) console.log(r.stdout, r.stderr);
process.exit(ok ? 0 : 1);
