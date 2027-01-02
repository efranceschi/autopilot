import type { Db } from "./db/db.js";
import type { Relay } from "./relay.js";
import { MachineError } from "./runner/machine.js";
import { audit } from "./steps-repo.js";
import { PendingReleaseError, type AgentBinaries } from "./routes/agent-install.js";

/** How long an agent has to come back on the new version after it took the update. */
const COME_BACK_MS = 5 * 60_000;

type Row = { id: string; hostname: string; info: { agentVersion?: string; platform?: string; arch?: string }; requested_by: string | null };

/** The binary an agent needs, in the names of the download route (Go's). */
export function agentTarget(info: Row["info"]) {
  if (!info.platform || !info.arch) return null;
  return { os: info.platform === "win32" ? "windows" : info.platform, arch: info.arch };
}

/**
 * Updates of agents asked from the server, one agent or all of them. A request
 * stays pending in the database until the agent comes back on the version this
 * server hands out: offline agents take it when they connect, busy ones when
 * nothing runs there (a restart would lose a running command). The agent
 * downloads the binary from this server, checks it against the hash in the
 * signed call, swaps itself and restarts.
 */
export class AgentUpdates {
  private timer: NodeJS.Timeout | undefined;
  /** Agents with a call in flight, and those that took the update and are restarting (since when). */
  private readonly inFlight = new Set<string>();
  private readonly restarting = new Map<string, number>();
  private ticking: Promise<void> | null = null;
  /** The last failure logged of the loop ("") and of each machine: the same one, round after round, is logged once. */
  private readonly lastErrors = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly relay: Relay,
    private readonly bins: AgentBinaries,
    private readonly opts: { everyMs?: number; changed?: () => void; log?: (msg: string) => void } = {},
  ) {}

  start() {
    void this.requestTlsTransition().catch((e) => this.opts.log?.(`transição dos agentes: ${(e as Error).message}`));
    const every = this.opts.everyMs ?? 5000;
    this.timer = setInterval(() => this.poke(), every);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  version() {
    return this.bins.version();
  }

  /**
   * Asks the agents (all active ones when ids is null) that are not on the
   * current version to update. Returns how many were asked.
   */
  async request(ids: string[] | null, userId: string) {
    const version = this.version();
    const asked = await this.db.tx(null, async (c) => {
      const r = await c.query<{ id: string }>(
        `UPDATE machines SET update_requested_at = now(), update_requested_by = $3, update_error = NULL
          WHERE removed_at IS NULL AND revoked_at IS NULL
            AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
            AND coalesce(info->>'agentVersion', '') <> $2
          RETURNING id`,
        [ids, version, userId],
      );
      for (const m of r.rows) await audit(c, null, "machine.update_requested", { userId, target: m.id, detail: { version } });
      return r.rows.map((m) => m.id);
    });
    for (const id of asked) this.restarting.delete(id);
    if (asked.length) this.poke();
    return asked.length;
  }

  /**
   * Agents from before TLS pinning (their hello lacks tlsTrust) are asked once
   * to update, with no one having to click: the new version keeps working if
   * the server moves to a certificate the machine does not trust. An agent
   * that refused (manual updates) or failed is not asked again; an
   * administrator still can.
   */
  async requestTlsTransition() {
    const version = this.version();
    const asked = await this.db.tx(null, async (c) => {
      const r = await c.query<{ id: string }>(
        `UPDATE machines SET update_requested_at = now(), update_requested_by = NULL, update_error = NULL
          WHERE removed_at IS NULL AND revoked_at IS NULL
            AND update_requested_at IS NULL AND update_error IS NULL
            AND coalesce((info->>'tlsTrust')::boolean, false) = false
            AND coalesce(info->>'agentVersion', '') NOT IN ('', $1)
            AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'machine.update_requested' AND a.target = machines.id::text AND a.detail->>'reason' = 'tls')
          RETURNING id`,
        [version],
      );
      for (const m of r.rows) await audit(c, null, "machine.update_requested", { target: m.id, detail: { version, reason: "tls" } });
      return r.rows.map((m) => m.id);
    });
    if (asked.length) {
      this.opts.log?.(`${asked.length} agente(s) de antes da fixação do certificado: atualização pedida`);
      this.poke();
    }
    return asked.length;
  }

  /** Withdraws a pending request (the agent keeps its version). */
  async cancel(id: string, userId: string) {
    const n = await this.db.tx(null, async (c) => {
      const r = await c.query("UPDATE machines SET update_requested_at = NULL, update_error = NULL WHERE id = $1 AND (update_requested_at IS NOT NULL OR update_error IS NOT NULL)", [id]);
      if (r.rowCount) await audit(c, null, "machine.update_cancelled", { userId, target: id });
      return r.rowCount ?? 0;
    });
    this.changed();
    return n;
  }

  /** Moves every pending request one step forward. Runs one at a time. */
  tick(): Promise<void> {
    this.ticking ??= this.step().finally(() => (this.ticking = null));
    return this.ticking;
  }

  /** A round no one waits for: a failure is logged and the next round tries again. */
  private poke() {
    this.guard("", "atualização dos agentes", this.tick());
  }

  /** Work no one waits for: a rejection left alone would take the server down. */
  private guard(key: string, what: string, work: Promise<void>) {
    work.then(
      () => this.lastErrors.delete(key),
      (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg !== this.lastErrors.get(key)) this.opts.log?.(`${what}: ${msg}`);
        this.lastErrors.set(key, msg);
      },
    );
  }

  private changed() {
    this.opts.changed?.();
  }

  private async step() {
    const rows = (
      await this.db.pool.query<Row>(
        `SELECT id, hostname, info, update_requested_by AS requested_by FROM machines
          WHERE update_requested_at IS NOT NULL AND removed_at IS NULL AND revoked_at IS NULL`,
      )
    ).rows;
    const version = this.version();
    for (const m of rows) {
      if (m.info.agentVersion === version && this.relay.isOnline(m.id)) {
        await this.finish(m, null);
        continue;
      }
      const since = this.restarting.get(m.id);
      if (since !== undefined) {
        if (Date.now() - since > COME_BACK_MS) await this.finish(m, "O agente instalou a versão nova, mas não voltou com ela. Veja o log do agente na máquina.");
        continue;
      }
      if (this.inFlight.has(m.id) || !this.relay.isIdle(m.id)) continue;
      this.guard(m.id, `atualização do agente ${m.hostname}`, this.send(m, version));
    }
  }

  private async send(m: Row, version: string) {
    const target = agentTarget(m.info);
    if (!target) return this.finish(m, "Este agente é de uma versão que não se atualiza sozinha. Rode autopilot-agent update na máquina uma vez.");
    this.inFlight.add(m.id);
    try {
      let sha256: string;
      try {
        sha256 = (await this.bins.get(target.os, target.arch)).sha256;
      } catch (e) {
        if (e instanceof PendingReleaseError) return; // published in a few minutes: the next tick tries again
        return await this.finish(m, (e as Error).message);
      }
      const r = await this.relay.call(m.id, null, "agent_update", { version, sha256 }, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!r.updated) {
        // Already on that binary: it only has to say so on its next connection.
        if (r.to === version) return await this.finish(m, null);
        return;
      }
      this.restarting.set(m.id, Date.now());
      this.opts.log?.(`agente ${m.hostname} atualizado de ${r.from} para ${r.to}; reiniciando`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/\bbusy\b/.test(msg) || msg === "cancelled" || /offline/.test(msg)) return; // tries again when it is free and online
      if (/unknown operation|invalid arguments for agent_update/.test(msg)) {
        return await this.finish(m, "Este agente é de uma versão que não se atualiza sozinha. Rode autopilot-agent update na máquina uma vez.");
      }
      if (e instanceof MachineError && e.denied) {
        return await this.finish(m, "A máquina não aceita atualização pelo servidor. Para aceitar, rode lá: autopilot-agent policy --updates server");
      }
      await this.finish(m, msg);
    } finally {
      this.inFlight.delete(m.id);
    }
  }

  /** Ends a request: done (error null) or failed. */
  private async finish(m: Row, error: string | null) {
    this.restarting.delete(m.id);
    await this.db.tx(null, async (c) => {
      const r = await c.query("UPDATE machines SET update_requested_at = NULL, update_error = $2 WHERE id = $1 AND update_requested_at IS NOT NULL", [m.id, error]);
      if (!r.rowCount) return;
      await audit(c, null, error ? "machine.update_failed" : "machine.updated", {
        userId: m.requested_by,
        machineId: m.id,
        target: m.id,
        detail: error ? { error } : { version: m.info.agentVersion },
      });
    });
    if (error) this.opts.log?.(`atualização do agente ${m.hostname} falhou: ${error}`);
    this.changed();
  }
}
