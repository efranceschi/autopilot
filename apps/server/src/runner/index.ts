import type { StepType } from "@auto-pilot/protocol";
import { constructionExecutors, deployExecutor } from "./construction-executors.js";
import { echoExecutor, type Executor } from "./executor.js";
import { lifecycleExecutors, writePrdExecutor } from "./lifecycle-executors.js";

export type Executors = Partial<Record<StepType, Executor>>;

/** The executors that run each step type on the server. */
export function defaultExecutors(): Executors {
  return {
    echo: echoExecutor,
    write_prd: writePrdExecutor,
    ...lifecycleExecutors,
    ...constructionExecutors(),
    deploy_release: deployExecutor,
  };
}
