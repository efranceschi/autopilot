import type { Isolation, OpArgs, OpResult, ToolOp } from "@auto-pilot/protocol";

/** A failed operation. `denied`: the machine's own policy refused it. */
export class MachineError extends Error {
  constructor(
    message: string,
    readonly denied = false,
  ) {
    super(message);
  }
}

export interface CallOptions {
  signal?: AbortSignal;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Limits the call to one project (isolation.ts); set by the relay. */
  isolate?: Isolation;
}

/** One machine, as the step runner sees it: a set of operations it can run there. */
export interface Machine {
  readonly id: string;
  call<O extends ToolOp>(op: O, args: OpArgs<O>, opts?: CallOptions): Promise<OpResult<O>>;
}
