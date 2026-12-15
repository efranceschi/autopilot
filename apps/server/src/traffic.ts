/**
 * What goes over a machine's tunnel: counted per step and per operation, so a
 * step shows how many bytes and how much waiting its calls cost; and the
 * small savings the relay makes on its own (re-reads, output sent twice).
 */
import type { OpResult } from "@auto-pilot/protocol";

export interface OpTraffic {
  calls: number;
  /** Bytes of the calls sent to the machine (JSON, before compression). */
  sent: number;
  /** Bytes the machine sent back for them: live output and results (JSON, before compression). */
  received: number;
  /** Time from sending a call to its answer, summed. */
  ms: number;
  /** Bytes that did not travel: files read again unchanged, output not sent twice. */
  saved: number;
}

export interface StepTraffic extends OpTraffic {
  /** Every call of the step went over a compressed connection (permessage-deflate). */
  compressed: boolean;
  ops: Record<string, OpTraffic>;
}

const zero = (): OpTraffic => ({ calls: 0, sent: 0, received: 0, ms: 0, saved: 0 });

/** The traffic of one step. */
export class TrafficMeter {
  private readonly total = zero();
  private readonly ops = new Map<string, OpTraffic>();
  private compressed: boolean | null = null;

  /** Starts counting one call; returns what to add to as its answer arrives. */
  start(op: string, sentBytes: number, compressed: boolean) {
    const started = Date.now();
    this.compressed = (this.compressed ?? true) && compressed;
    const call = { received: 0, saved: 0 };
    let ended = false;
    return {
      add: (bytes: number) => {
        call.received += bytes;
      },
      save: (bytes: number) => {
        call.saved += bytes;
      },
      end: () => {
        if (ended) return;
        ended = true;
        const ms = Date.now() - started;
        let o = this.ops.get(op);
        if (!o) this.ops.set(op, (o = zero()));
        for (const t of [o, this.total]) {
          t.calls++;
          t.sent += sentBytes;
          t.received += call.received;
          t.saved += call.saved;
          t.ms += ms;
        }
      },
    };
  }

  summary(): StepTraffic {
    return { ...this.total, compressed: this.compressed ?? false, ops: Object.fromEntries([...this.ops].sort((a, b) => b[1].received + b[1].sent - (a[1].received + a[1].sent))) };
  }

  get empty() {
    return this.total.calls === 0;
  }
}

/** One counting call, as TrafficMeter.start returns it. */
export type CallMeter = ReturnType<TrafficMeter["start"]>;

type ReadResult = OpResult<"read_file">;

/**
 * Contents read from machines, by machine and by the exact read asked. A
 * re-read sends the hash it holds; the machine answers "unchanged" instead of
 * the content when the file still has it, and the content comes from here.
 */
export class ReadCache {
  private readonly entries = new Map<string, { result: ReadResult; bytes: number }>();
  private bytes = 0;
  constructor(
    private readonly maxBytes = 64 * 1024 * 1024,
    private readonly maxEntry = 8 * 1024 * 1024,
  ) {}

  static key(machineId: string, args: Record<string, unknown>) {
    return JSON.stringify([machineId, args.path, args.offset ?? null, args.limit ?? null, args.encoding ?? "utf8", args.maxLineChars ?? null, args.maxBytes ?? null, args.maxContentBytes ?? null, args.maxImageEdge ?? null]);
  }

  get(key: string) {
    const e = this.entries.get(key);
    if (!e) return undefined;
    // Most recently used last.
    this.entries.delete(key);
    this.entries.set(key, e);
    return e.result;
  }

  set(key: string, result: ReadResult) {
    this.delete(key);
    const bytes = result.content.length;
    if (bytes > this.maxEntry) return;
    this.entries.set(key, { result, bytes });
    this.bytes += bytes;
    for (const [k] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.delete(k);
    }
  }

  delete(key: string) {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    this.bytes -= e.bytes;
  }

  get size() {
    return this.bytes;
  }
}

/** Keeps the head and the tail of a long output (as the agent does). */
export function clipOutput(text: string, max: number) {
  if (text.length <= max) return { text, cut: false };
  const half = Math.floor(max / 2);
  return { text: `${text.slice(0, half)}\n\n[... ${text.length - max} caracteres omitidos ...]\n\n${text.slice(text.length - half)}`, cut: true };
}
