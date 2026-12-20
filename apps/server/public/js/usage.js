// ── Usage (top bar): tokens and money ──
// What this person's steps spent, on every provider: today on the button, details
// in the panel (today, 7 or 30 days; per day, provider, project and model) and the
// month against the reference they set for themselves (it only shows, it never stops
// a step). Money is an estimate: Anthropic's list price, times a gateway's adjustment;
// on the subscription it is what the same work would cost on the API. Uses app.js helpers.
const usage = { data: null, days: 1, everyone: false, editing: false, loading: null, pending: null, timer: null };
const USAGE_PERIODS = [[1, _t("Hoje")], [7, _t("7 dias")], [30, _t("30 dias")]];
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();

/** "~US$ 6.40": every amount here is an estimate. */
const est = (n) => `~${money(n)}`;
/** A whole amount without cents (US$ 1.500), else as money() writes it. */
const moneyRound = (n) => (Number.isInteger(Number(n)) ? `${LANG === "en" ? "$" : "US$ "}${Number(n).toLocaleString(LOCALE)}` : money(n));
/** 2.1 M, 42 k, 900 (the label says they are tokens). */
const tokenCount = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(".", DECIMAL)} M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} k`;
  return String(n);
};
/** 0-100+ → its tone: calm, getting close, past the reference. */
const usageTone = (p) => (p >= 100 ? "danger" : p >= 80 ? "warning" : "ok");
const monthPct = (m) => (m && m.limitUsd ? Math.round((m.costUsd / m.limitUsd) * 100) : null);

async function loadUsage() {
  if (usage.loading) return usage.loading;
  usage.loading = (async () => {
    const q = new URLSearchParams({ days: String(usage.days), tz: TZ });
    if (usage.everyone) q.set("who", "all");
    try { usage.data = await api("GET", `/api/usage?${q}`); } catch { /* keep the last reading */ }
  })();
  await usage.loading;
  usage.loading = null;
  drawUsage();
  if (!$("usagePanel").hidden) drawUsagePanel();
}

function drawUsage() {
  const d = usage.data;
  $("usage").hidden = !d;
  if (!d) return;
  const pct = monthPct(d.month);
  $("usageText").textContent = est(d.today.costUsd);
  const meter = $("usagePct");
  meter.hidden = pct === null;
  if (pct !== null) meter.textContent = `${pct}%`;
  const btn = $("usageBtn");
  btn.dataset.tone = pct === null ? "none" : usageTone(pct);
  const label = pct === null
    ? _t("Uso de hoje: {0}, {1} tokens", est(d.today.costUsd), tokenCount(d.today.tokens))
    : _t("Uso de hoje: {0}, {1} tokens. Mês: {2}% de {3}", est(d.today.costUsd), tokenCount(d.today.tokens), pct, moneyRound(d.month.limitUsd));
  btn.title = label; btn.setAttribute("aria-label", label);
}

/** A list of rows (provider, project, model): name on the left, tokens and money on the right. */
function usageList(title, rows, name) {
  if (!rows.length) return null;
  return h("section", { class: "usage-list" }, h("h3", { class: "usage-eyebrow", text: title }),
    ...rows.map((r) => h("div", { class: "usage-row", title: r.title || "" },
      h("span", { class: "usage-name", text: name(r) }),
      h("span", { class: "usage-val num" }, h("span", { class: "muted", text: `${tokenCount(r.tokens)} · ` }), est(r.costUsd)))));
}

/** Bars per day; today's is the strong one. */
function usageBars(daily) {
  const max = Math.max(...daily.map((x) => x.costUsd), 0);
  const fmt = (day) => new Date(`${day}T12:00:00`).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
  return h("div", { class: "usage-chart" },
    h("div", { class: "usage-bars", role: "img", "aria-label": _t("Custo por dia") },
      ...daily.map((x, i) => h("span", { class: `usage-bar${i === daily.length - 1 ? " is-today" : ""}`, title: `${fmt(x.day)}: ${est(x.costUsd)} · ${tokenCount(x.tokens)} tokens`,
        style: `height:${max ? Math.max(Math.round((x.costUsd / max) * 100), x.costUsd ? 4 : 1) : 1}%` }))),
    h("div", { class: "usage-axis xs muted" }, h("span", { text: fmt(daily[0].day) }), h("span", { text: _t("hoje") })));
}

/** The month against the person's own reference, or the way to set one. */
function usageMonth(m) {
  const pct = monthPct(m);
  const edit = h("button", { type: "button", class: "btn btn-ghost btn-sm btn-icon", title: _t("Limite mensal de referência"), "aria-label": _t("Limite mensal de referência"),
    onclick: () => { usage.editing = true; drawUsagePanel(); const i = $("usagePanel").querySelector(".usage-limit-input"); if (i) i.focus(); } }, icon(m.limitUsd ? "edit" : "plus"));
  if (usage.editing) {
    const input = h("input", { class: "input input-num usage-limit-input", type: "number", min: 1, step: 1, placeholder: _t("Sem limite"), value: m.limitUsd || "", "aria-label": _t("Limite mensal (US$)") });
    const save = btn(_t("Salvar"), null, { variant: "primary", size: "sm", type: "submit" });
    return h("form", { class: "usage-month usage-limit-form", onsubmit: async (e) => {
      e.preventDefault();
      const v = Number(input.value);
      if (await act(save, () => api("PUT", "/api/me/usage-limit", { limitUsd: v > 0 ? v : null }))) { usage.editing = false; loadUsage(); }
    } }, h("label", { class: "small", for: input.id || (input.id = "usageLimit"), text: _t("Limite mensal (US$)") }),
      h("div", { class: "row", style: "gap:var(--space-2)" }, input, save, btn(_t("Cancelar"), () => { usage.editing = false; drawUsagePanel(); }, { size: "sm" })));
  }
  return h("div", { class: "usage-month", "data-tone": pct === null ? "none" : usageTone(pct) },
    h("div", { class: "usage-month-head" },
      h("span", { class: "small", text: _t("Este mês") }),
      h("strong", { class: "small num", text: pct === null ? est(m.costUsd) : _t("{0} de {1} · {2}%", est(m.costUsd), moneyRound(m.limitUsd), pct) }), edit),
    pct === null ? null : h("div", { class: "plan-track", role: "progressbar", "aria-label": _t("Este mês"), "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.min(pct, 100)) },
      h("span", { style: `width:${Math.min(Math.max(pct, 2), 100)}%` })));
}

function drawUsagePanel() {
  const d = usage.data;
  const periods = h("div", { class: "segmented", role: "group", "aria-label": _t("Período") },
    ...USAGE_PERIODS.map(([n, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(usage.days === n), text: label,
      onclick: () => { usage.days = n; drawUsagePanel(); loadUsage(); } })));
  $("usageHead").replaceChildren(h("h2", { id: "usageTitle", text: _t("Uso") }), periods);
  if (!d) { $("usageBody").replaceChildren(h("p", { class: "small muted usage-pad", text: _t("Carregando…") })); return; }
  const cachePct = d.total.tokens ? Math.round((d.total.cacheRead / d.total.tokens) * 100) : 0;
  const before = d.days === 1 ? _t("ontem {0}", est(d.previous)) : _t("{0} dias antes: {1}", d.days, est(d.previous));
  const providers = d.byProvider.map((r) => ({ ...r, title: r.provider === "subscription" ? _t("A assinatura tem valor fixo; isto é quanto o mesmo trabalho custaria na API") : "" }));
  const empty = !d.total.tokens && !d.total.costUsd;
  $("usageBody").replaceChildren(...[
    h("div", { class: "usage-kpis" },
      h("div", { class: "usage-kpi" }, h("span", { class: "small muted", text: _t("Custo estimado") }), h("strong", { class: "num", text: est(d.total.costUsd) }), h("span", { class: "xs muted", text: before })),
      h("div", { class: "usage-kpi" }, h("span", { class: "small muted", text: "Tokens" }), h("strong", { class: "num", text: tokenCount(d.total.tokens) }),
        h("span", { class: "xs muted", text: d.total.tokens ? _t("{0}% lidos do cache", cachePct) : "" }))),
    usageMonth(d.month),
    usageBars(d.daily),
    empty ? h("p", { class: "small muted usage-pad", text: _t("Nenhum passo terminou neste período.") }) : null,
    usageList(_t("Por provedor"), providers, (r) => (r.label ? _tx(r.label) : _t("Antes da medição"))),
    usageList(_t("Por projeto"), d.byProject, (r) => r.name),
    usageList(_t("Por modelo"), d.byModel, (r) => r.family || _t("Outros")),
    d.canSeeEveryone ? usageEveryoneSwitch() : null].filter(Boolean));
}

/** Administrators: everyone's steps instead of only the ones they paid for. */
function usageEveryoneSwitch() {
  const b = h("button", { type: "button", class: "switch plan-switch usage-switch", role: "switch", "aria-checked": String(usage.everyone) },
    h("span", { class: "switch-label", text: _t("De todas as pessoas") }), h("span", { class: "switch-track", "aria-hidden": "true" }, h("span", { class: "switch-knob" })));
  b.addEventListener("click", () => { usage.everyone = !usage.everyone; loadUsage(); });
  return b;
}

function openUsage() {
  closeUserMenu(false);
  if (typeof closeNotif === "function") closeNotif(false);
  if (typeof closePlan === "function") closePlan(false);
  $("usagePanel").hidden = false; $("usageBtn").setAttribute("aria-expanded", "true");
  drawUsagePanel();
  $("usagePanel").focus();
  loadUsage();
}
function closeUsage(returnFocus = true) {
  if ($("usagePanel").hidden) return;
  $("usagePanel").hidden = true; $("usageBtn").setAttribute("aria-expanded", "false");
  usage.editing = false;
  if (returnFocus) $("usageBtn").focus();
}

/** A step ended (it may have spent): read again, at most every few seconds. */
const USAGE_DONE = new Set(["succeeded", "failed", "cancelled", "timed_out"]);
function usagePoke(m) {
  if (m && !(m.type === "step" && (!m.data || !m.data.state || USAGE_DONE.has(m.data.state)))) return;
  if (usage.pending) return;
  usage.pending = setTimeout(() => { usage.pending = null; loadUsage(); }, 3000);
}
function usageStart() {
  loadUsage();
  clearInterval(usage.timer);
  // A new day starts on its own; a few minutes is enough to notice it.
  usage.timer = setInterval(() => { if (!document.hidden) loadUsage(); }, 5 * 60_000);
}

$("usageBtn").addEventListener("click", () => ($("usagePanel").hidden ? openUsage() : closeUsage()));
$("usagePanel").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeUsage(); } });
document.addEventListener("click", (e) => { if (e.target.isConnected && !e.target.closest(".usage")) closeUsage(false); });
document.addEventListener("focusin", (e) => { if (!$("usagePanel").hidden && !e.target.closest(".usage")) closeUsage(false); });
