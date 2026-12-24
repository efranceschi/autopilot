/**
 * What Claude does between two lines of a step's log: it thinks, or it writes its
 * answer. A document is written in one go, with nothing in the log for minutes, so
 * the pages show this meanwhile. It is never stored.
 */
export interface StepProgress {
  phase: "thinking" | "writing";
  /** Words written so far (writing only, about). */
  words: number;
  /** When the phase started (epoch ms). */
  since: number;
}

/** The parts of a streaming event that matter here. */
interface StreamEvent {
  type: string;
  content_block?: { type: string; name?: string };
  delta?: object;
}

/** Counts words in text that comes in pieces; `json` when it is the inside of a JSON value (\n and \" part words). */
export class WordCount {
  words = 0;
  private inWord = false;
  private escaped = false;
  add(piece: string, json = false) {
    for (const c of piece) {
      if (this.escaped) {
        this.escaped = false;
        this.inWord = false;
      } else if (json && c === "\\") this.escaped = true;
      else if (/\s/.test(c)) this.inWord = false;
      else if (!this.inWord && /[\p{L}\p{N}]/u.test(c)) {
        this.inWord = true;
        this.words++;
      }
    }
  }
}

/** Follows the streaming events of one run (its main agent) and tells each change; null: a tool works now, or the run ended. */
export class ProgressTracker {
  private now: StepProgress | null = null;
  private count = new WordCount();
  constructor(private readonly tell: (p: StepProgress | null) => void) {}
  thinking() {
    if (this.now?.phase !== "thinking") this.set({ phase: "thinking", words: 0, since: Date.now() });
  }
  clear() {
    if (this.now) this.set(null);
  }
  onEvent(e: StreamEvent) {
    if (e.type === "message_start") return this.thinking();
    if (e.type === "message_stop") return this.clear();
    if (e.type === "content_block_start") {
      const b = e.content_block;
      if (b?.type !== "text" && !(b?.type === "tool_use" && b.name === "StructuredOutput")) return this.thinking();
      this.count = new WordCount();
      return this.set({ phase: "writing", words: 0, since: Date.now() });
    }
    if (e.type !== "content_block_delta" || this.now?.phase !== "writing") return;
    const d = (e.delta ?? {}) as { type?: string; text?: string; partial_json?: string };
    if (d.type === "text_delta") this.count.add(d.text ?? "");
    else if (d.type === "input_json_delta") this.count.add(d.partial_json ?? "", true);
    else return;
    if (this.count.words !== this.now.words) this.set({ ...this.now, words: this.count.words });
  }
  private set(p: StepProgress | null) {
    this.now = p;
    this.tell(p);
  }
}
