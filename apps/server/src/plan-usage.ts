/**
 * How much of each organization's Claude subscription is used: the 5-hour
 * session window and the weekly window, as the top bar shows them.
 *
 * Two sources, both free:
 * - every Claude Code run the server starts reports the plan's rate-limit
 *   state (`rate_limit_event`), and the server keeps the latest per window;
 * - Anthropic's usage endpoint (the one behind Claude Code's /usage), asked
 *   now and then while someone looks at a page. It answers only for tokens
 *   with the profile scope; a `claude setup-token` token usually lacks it, so
 *   after a refusal the endpoint is left alone until the token changes.
 *
 * Kept in memory: after a restart the readings come back with the next run.
 */
import type { SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

export interface UsageWindow {
  /** Percentage of the window used, 0-100. */
  utilization: number;
  /** When the window starts over (ISO), when known. */
  resetsAt: string | null;
}

export interface PlanUsageReading {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /** The plan refused requests: a window is at its limit. */
  limited: boolean;
  /** When the last reading arrived (ISO). */
  updatedAt: string;
}

type Entry = PlanUsageReading & {
  /** When the plan last refused a request (epoch ms). */
  limitedAt?: number;
  /** Token the endpoint refused, by hint: not asked again for it. */
  deniedFor?: string;
  lastAskAt?: number;
};

/** How often the usage endpoint is asked, at most, per organization. */
const ASK_EVERY_MS = 5 * 60_000;
const ASK_TIMEOUT_MS = 8_000;
/** A refusal with no known reset time counts for this long. */
const UNKNOWN_RESET_MS = 15 * 60_000;

/** A window's use as a percentage; rate_limit_event reports it as a fraction (that can pass 1). */
function percent(v: unknown, fraction: boolean) {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, fraction ? n * 100 : n));
}
/** Which of our two windows a name of Claude Code's is ("five_hour", "seven_day", "5h", "7d"); per-model weeks are left out. */
function windowKey(name: unknown): "fiveHour" | "sevenDay" | null {
  const n = String(name ?? "").toLowerCase();
  if (n === "five_hour" || n === "5h" || n === "fivehour" || n === "session") return "fiveHour";
  if (n === "seven_day" || n === "7d" || n === "sevenday" || n === "weekly") return "sevenDay";
  return null;
}
type RawWindow = { utilization?: unknown; resetsAt?: unknown; resets_at?: unknown; status?: unknown };
/**
 * The per-window readings of a rate-limit event. Claude Code sends every window
 * it tracks in `unifiedWindows` (not in the SDK's public types yet), keyed by
 * window, or as a list of windows that name themselves.
 */
function unifiedWindows(info: Record<string, unknown>): [string, RawWindow][] {
  const w = info.unifiedWindows ?? info.unified_windows ?? info.windows;
  if (Array.isArray(w)) return w.filter((x) => x && typeof x === "object").map((x) => [String(x.rateLimitType ?? x.type ?? x.window ?? x.name ?? ""), x as RawWindow]);
  if (w && typeof w === "object") return Object.entries(w as Record<string, RawWindow>).filter(([, x]) => x && typeof x === "object");
  return [];
}
function isoFromSeconds(v: unknown) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? new Date(v * 1000).toISOString() : null;
}

export class PlanUsage {
  private readonly byOrg = new Map<string, Entry>();
  /** Called when an organization's reading changed. */
  onChange?: (organizationId: string) => void;

  constructor(
    private readonly opts: {
      /** Anthropic API base URL (tests point it at a fake). */
      baseUrl?: string;
      fetch?: typeof fetch;
      now?: () => number;
    } = {},
  ) {}

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  get(organizationId: string): PlanUsageReading | null {
    const e = this.byOrg.get(organizationId);
    if (!e || (!e.fiveHour && !e.sevenDay && !e.limited)) return null;
    // A window past its reset time has started over, whether or not a run has said so yet.
    const now = this.now();
    const fresh = (w: UsageWindow | null) => (w && w.resetsAt && Date.parse(w.resetsAt) <= now ? { utilization: 0, resetsAt: null } : w);
    return { fiveHour: fresh(e.fiveHour), sevenDay: fresh(e.sevenDay), limited: e.limited && this.limitedUntil(organizationId) !== 0, updatedAt: e.updatedAt };
  }

  /**
   * While the plan refuses requests: when it takes them again (epoch ms), or
   * null when that time is not known. 0 when the plan is not at its limit.
   */
  limitedUntil(organizationId: string): number | null {
    const e = this.byOrg.get(organizationId);
    if (!e?.limited) return 0;
    const now = this.now();
    const full = [e.fiveHour, e.sevenDay].filter((w): w is UsageWindow => !!w && w.utilization >= 100);
    const resets = full.map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN)).filter((t) => Number.isFinite(t));
    if (!resets.length) return e.limitedAt && now - e.limitedAt < UNKNOWN_RESET_MS ? null : 0;
    const until = Math.max(...resets);
    return until > now ? until : 0;
  }

  private entry(organizationId: string) {
    let e = this.byOrg.get(organizationId);
    if (!e) {
      e = { fiveHour: null, sevenDay: null, limited: false, updatedAt: new Date(this.now()).toISOString() };
      this.byOrg.set(organizationId, e);
    }
    return e;
  }

  /** A message of a Claude Code run of the organization: keeps the plan's state when it is a rate-limit event. */
  observe(organizationId: string, msg: SDKMessage) {
    if (msg.type === "rate_limit_event") this.observeInfo(organizationId, msg.rate_limit_info);
  }

  observeInfo(organizationId: string, info: SDKRateLimitInfo) {
    if (!info || typeof info !== "object") return;
    const e = this.entry(organizationId);
    const before = JSON.stringify([e.fiveHour, e.sevenDay, e.limited]);
    const keep = (key: "fiveHour" | "sevenDay" | null, raw: RawWindow) => {
      if (!key) return;
      const utilization = percent(raw.utilization, true);
      if (utilization === null) return;
      const resetsAt = isoFromSeconds(typeof raw.resetsAt === "string" ? Number(raw.resetsAt) : raw.resetsAt) ?? (typeof raw.resets_at === "string" ? raw.resets_at : null);
      e[key] = { utilization: raw.status === "rejected" ? 100 : utilization, resetsAt: resetsAt ?? e[key]?.resetsAt ?? null };
    };
    // The window that limits now, then every window Claude Code tracks (which wins: it is the fuller account).
    keep(windowKey(info.rateLimitType), info as RawWindow);
    for (const [name, raw] of unifiedWindows(info as unknown as Record<string, unknown>)) keep(windowKey(name), raw);
    // A refusal stops at the reset; a later allowed answer clears it.
    e.limited = info.status === "rejected";
    if (e.limited) e.limitedAt = this.now();
    const limiting = windowKey(info.rateLimitType);
    if (limiting && e.limited && e[limiting]) e[limiting] = { ...e[limiting]!, utilization: 100 };
    e.updatedAt = new Date(this.now()).toISOString();
    if (JSON.stringify([e.fiveHour, e.sevenDay, e.limited]) !== before) this.onChange?.(organizationId);
  }

  /** A body of the usage endpoint (utilization already 0-100). */
  observeUsageApi(organizationId: string, body: unknown) {
    const b = body as Record<string, { utilization?: unknown; resets_at?: unknown } | null | undefined>;
    const win = (w: { utilization?: unknown; resets_at?: unknown } | null | undefined): UsageWindow | null => {
      const u = percent(w?.utilization, false);
      return u === null ? null : { utilization: u, resetsAt: typeof w?.resets_at === "string" ? w.resets_at : null };
    };
    const fiveHour = win(b?.five_hour);
    const sevenDay = win(b?.seven_day);
    if (!fiveHour && !sevenDay) return false;
    const e = this.entry(organizationId);
    const before = JSON.stringify([e.fiveHour, e.sevenDay, e.limited]);
    if (fiveHour) e.fiveHour = fiveHour;
    if (sevenDay) e.sevenDay = sevenDay;
    e.limited = [fiveHour, sevenDay].some((w) => w && w.utilization >= 100);
    if (e.limited) e.limitedAt = this.now();
    e.updatedAt = new Date(this.now()).toISOString();
    if (JSON.stringify([e.fiveHour, e.sevenDay, e.limited]) !== before) this.onChange?.(organizationId);
    return true;
  }

  /**
   * Asks the usage endpoint for a fresh reading, at most once every few
   * minutes, and never again for a token it refused. Errors are swallowed:
   * the reading from the runs stays.
   */
  async refresh(organizationId: string, token: string, tokenHint: string) {
    const e = this.entry(organizationId);
    if (e.deniedFor === tokenHint) return;
    const now = this.now();
    if (e.lastAskAt && now - e.lastAskAt < ASK_EVERY_MS) return;
    e.lastAskAt = now;
    const f = this.opts.fetch ?? fetch;
    try {
      const res = await f(`${(this.opts.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "")}/api/oauth/usage`, {
        headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        e.deniedFor = tokenHint;
        return;
      }
      if (res.ok) this.observeUsageApi(organizationId, await res.json());
    } catch {
      /* offline or slow: keep what there is */
    }
  }
}
