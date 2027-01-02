/**
 * Notices on the phone (Web Push). When something starts needing a person (a decision, a question,
 * a command to authorize, a blocked project...), each device where they turned notices on gets one,
 * once per item, and again while it still waits (REMIND_AFTER_MIN). The items are the bell's own (notifications.ts): nothing new is derived here.
 *
 * The server's VAPID key pair is made on first use and kept in server_settings.
 */
import { generateVAPIDKeys, sendNotification } from "web-push";
import type { SessionUser } from "./app.js";
import type { Db } from "./db/db.js";
import { needsFor, onNotificationsChanged, type Notification, type Sources } from "./notifications.js";

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
/** What the service worker shows (public/sw.js). */
export interface PushMessage {
  title: string;
  body: string;
  /** Where a tap leads, inside the app. */
  url: string;
  /** Same tag: a newer notice replaces the older one on the device. */
  tag: string;
  /** How many items need the person: the app icon's badge. */
  count: number;
}
/** Sends one message; resolves with the push service's status. Tests pass a fake. */
export type PushSender = (sub: PushSubscriptionJson, payload: string, vapid: { subject: string; publicKey: string; privateKey: string }) => Promise<number>;

const realSender: PushSender = async (sub, payload, vapid) => {
  const r = await sendNotification(sub, payload, { TTL: 24 * 3600, urgency: "high", vapidDetails: vapid });
  return r.statusCode;
};

type Lang = "en" | "pt-BR";

/** Minutes after the first notice when what still waits is told again. Then it stops: the app has it. */
export const REMIND_AFTER_MIN = [30, 120, 480];
/** What stops work until a person answers. */
const REMINDED = new Set(["decision", "release_start", "question", "permission", "blocked"]);
const reminderKey = (key: string, i: number) => `${key}|lembrete${i + 1}`;
const TEXT: Record<string, Record<Lang, string>> = {
  decision: { "pt-BR": "Uma decisão espera por você", en: "A decision is waiting for you" },
  release: { "pt-BR": "Uma release espera a sua aprovação", en: "A release is waiting for your approval" },
  release_start: { "pt-BR": "A próxima release espera você começar", en: "The next release is waiting for you to start it" },
  mockup: { "pt-BR": "O mockup está pronto para você ver", en: "The mockup is ready for you to see" },
  question: { "pt-BR": "Responder perguntas", en: "Answer questions" },
  requirements: { "pt-BR": "Um pedido espera suas respostas", en: "A request is waiting for your answers" },
  permission: { "pt-BR": "Autorizar um comando", en: "Authorize a command" },
  blocked: { "pt-BR": "Projeto bloqueado", en: "Project blocked" },
  credential_missing: { "pt-BR": "Você está sem provedor de modelos", en: "You have no model provider" },
  credential_expired: { "pt-BR": "Entre de novo no Databricks", en: "Sign in to Databricks again" },
  provider_paused: { "pt-BR": "Seus passos estão pausados", en: "Your steps are paused" },
  machines_offline: { "pt-BR": "Nenhum agente online", en: "No agent online" },
  hello: { "pt-BR": "Avisos ligados", en: "Notices are on" },
  helloBody: { "pt-BR": "Você será avisado aqui quando algo precisar de você.", en: "You'll be told here when something needs you." },
  still: { "pt-BR": "Ainda espera: {0}", en: "Still waiting: {0}" },
  stopped: { "pt-BR": "o projeto está parado", en: "the project is stopped" },
  stepStopped: { "pt-BR": "um passo está parado", en: "a step is stopped" },
  other: { "pt-BR": "Algo precisa de você", en: "Something needs you" },
};

/** The notice for one of the bell's items, in the device's language. */
export function pushMessage(n: Omit<Notification, "read">, lang: string, count: number, reminder = false): PushMessage {
  const l: Lang = lang === "pt-BR" ? "pt-BR" : "en";
  const d = n.data as Record<string, string | undefined>;
  const kind = n.type === "decision" && d.checkpointKind === "release" ? "release" : n.type === "decision" && d.stage === "mockup_checkpoint" ? "mockup" : n.type;
  const what = (TEXT[kind] ?? TEXT.other!)[l];
  const title = reminder ? TEXT.still![l].replace("{0}", () => what) : what;
  const pid = n.projectId ?? "";
  const url =
    n.type === "decision" ? `/#/inbox/${pid}/decision/`
    : n.type === "question" || n.type === "permission" ? `/#/inbox/${pid}/${n.type}/${d.stepId ?? ""}`
    : n.type === "requirements" ? `/#/p/${pid}/task/${d.key}`
    : n.type === "blocked" || n.type === "release_start" ? `/#/p/${pid}/overview`
    : n.type === "machines_offline" ? "/#/machines"
    : n.type.startsWith("credential") || n.type === "provider_paused" ? "/#/claude"
    : "/#/";
  const note = n.type === "blocked" && typeof d.note === "string" ? d.note.split("\n")[0]!.slice(0, 140) : "";
  const stopped = !reminder ? "" : (n.type === "decision" || n.type === "release_start" ? TEXT.stopped! : n.type === "blocked" ? null : TEXT.stepStopped!)?.[l];
  const body = [n.projectName, stopped, note].filter(Boolean).join(" · ");
  return { title, body, url, tag: n.key, count };
}

export class PushNotifier {
  private vapid: { subject: string; publicKey: string; privateKey: string } | null = null;
  private timer: NodeJS.Timeout | undefined;
  private sweep: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private stopListening: () => void = () => {};

  constructor(
    private readonly db: Db,
    private readonly src: Sources,
    private readonly opts: { publicUrl: () => string; send?: PushSender; debounceMs?: number; everyMs?: number; log?: (e: unknown) => void },
  ) {}

  /** Loads (or makes) the key pair and starts listening for changes. */
  async start() {
    const row = await this.db.one<{ value: { publicKey: string; privateKey: string } }>("SELECT value FROM server_settings WHERE key = 'vapid'");
    let keys = row?.value;
    if (!keys?.publicKey || !keys?.privateKey) {
      const fresh = generateVAPIDKeys();
      // Two servers starting together keep the same pair: the first one written wins.
      const saved = await this.db.one<{ value: { publicKey: string; privateKey: string } }>(
        `INSERT INTO server_settings(key, value) VALUES ('vapid', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET key = excluded.key RETURNING value`,
        [JSON.stringify(fresh)],
      );
      keys = saved?.value ?? fresh;
    }
    this.vapid = { subject: "", ...keys };
    this.stopListening = onNotificationsChanged(() => this.poke());
    // Conditions without an event (an agent that stayed offline, a sign-in that expired) are looked at now and then.
    const every = this.opts.everyMs ?? 60_000;
    if (every > 0) {
      this.sweep = setInterval(() => this.poke(), every);
      this.sweep.unref();
    }
  }

  stop() {
    this.stopListening();
    clearTimeout(this.timer);
    clearInterval(this.sweep);
  }

  get publicKey() {
    return this.vapid?.publicKey ?? "";
  }

  /** Who the push services may contact about this server: its https address, or a mailto otherwise. */
  private details() {
    const url = this.opts.publicUrl();
    const subject = url.startsWith("https://") ? new URL(url).origin : `mailto:autopilot@${new URL(url).hostname || "localhost"}`;
    return { ...this.vapid!, subject };
  }

  /** Something changed: look again shortly (many changes in a row make one look). */
  poke() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), this.opts.debounceMs ?? 1500);
    this.timer.unref();
  }

  /** Sends what started needing each subscribed person since the last look. One look at a time. */
  async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.look().catch((e) => this.opts.log?.(e));
    await this.running;
    this.running = null;
    if (this.again) {
      this.again = false;
      return this.run();
    }
  }

  private async look() {
    if (!this.vapid) return;
    const users = (
      await this.db.pool.query<SessionUser>(
        `SELECT DISTINCT u.id, u.email, u.name, u.is_admin AS "isAdmin", u.guest
           FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE u.disabled_at IS NULL`,
      )
    ).rows;
    for (const user of users) {
      const needs = await needsFor(this.src, user);
      if (!needs.length) continue;
      const keys = needs.flatMap((n) => [n.key, ...REMIND_AFTER_MIN.map((_, i) => reminderKey(n.key, i))]);
      const sent = new Map(
        (await this.db.pool.query("SELECT key, sent_at FROM push_sent WHERE user_id = $1 AND key = ANY($2)", [user.id, keys])).rows.map((r) => [r.key as string, +new Date(r.sent_at)]),
      );
      const fresh = needs.filter((n) => !sent.has(n.key));
      // What was told a while ago and still waits. A server that was off sends one reminder, not each one it missed.
      const late = needs.flatMap((n) => {
        const first = sent.get(n.key);
        if (first === undefined || !REMINDED.has(n.type)) return [];
        const due = REMIND_AFTER_MIN.map((min, i) => ({ min, key: reminderKey(n.key, i) })).filter((r) => Date.now() - first >= r.min * 60_000);
        return due.length && !sent.has(due.at(-1)!.key) ? [{ n, keys: due.map((r) => r.key) }] : [];
      });
      if (!fresh.length && !late.length) continue;
      // Marked first: a slow push service never makes the same notice go twice.
      await this.markSent(user.id, [...fresh.map((n) => n.key), ...late.flatMap((x) => x.keys)]);
      for (const { n } of late.slice(-3)) await this.sendToUser(user.id, (lang) => pushMessage(n, lang, needs.length, true));
      // At most three notices at once; the rest are in the app.
      for (const n of fresh.slice(0, 3).reverse()) await this.sendToUser(user.id, (lang) => pushMessage(n, lang, needs.length));
    }
    await this.db.pool.query("DELETE FROM push_sent WHERE sent_at < now() - interval '30 days'");
  }

  private async markSent(userId: string, keys: string[]) {
    await this.db.pool.query(
      "INSERT INTO push_sent(user_id, key) SELECT $1, k FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING",
      [userId, keys],
    );
  }

  private async sendToUser(userId: string, message: (lang: string) => PushMessage, endpoint?: string) {
    const subs = (
      await this.db.pool.query<{ endpoint: string; p256dh: string; auth: string; lang: string }>(
        `SELECT endpoint, p256dh, auth, lang FROM push_subscriptions WHERE user_id = $1 ${endpoint ? "AND endpoint = $2" : ""}`,
        endpoint ? [userId, endpoint] : [userId],
      )
    ).rows;
    let ok = 0;
    for (const s of subs) {
      const sub = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
      try {
        await (this.opts.send ?? realSender)(sub, JSON.stringify(message(s.lang)), this.details());
        ok++;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        // The browser dropped the subscription (app removed, notices turned off): forget it.
        if (status === 404 || status === 410) await this.db.pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [s.endpoint]);
        else this.opts.log?.(e);
      }
    }
    return ok;
  }

  /**
   * Saves a device's subscription. What already needs the person is taken as told (they are looking at
   * the app now); the device gets one notice saying that notices are on.
   */
  async subscribe(user: SessionUser, sub: PushSubscriptionJson, lang: string, userAgent: string) {
    await this.db.pool.query(
      `INSERT INTO push_subscriptions(endpoint, user_id, p256dh, auth, lang, user_agent) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
         lang = excluded.lang, user_agent = excluded.user_agent`,
      [sub.endpoint, user.id, sub.keys.p256dh, sub.keys.auth, lang === "pt-BR" ? "pt-BR" : "en", userAgent.slice(0, 300)],
    );
    const needs = await needsFor(this.src, user);
    if (needs.length) await this.markSent(user.id, needs.map((n) => n.key));
    const sent = await this.sendToUser(
      user.id,
      (l) => {
        const k: Lang = l === "pt-BR" ? "pt-BR" : "en";
        return { title: TEXT.hello![k], body: TEXT.helloBody![k], url: "/#/", tag: "hello", count: needs.length };
      },
      sub.endpoint,
    );
    return { sent: sent > 0 };
  }

  async unsubscribe(user: SessionUser, endpoint: string) {
    await this.db.pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2", [endpoint, user.id]);
  }
}
