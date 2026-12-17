// ── Plan usage (top bar) ──
// How much of the Claude subscription is used: the 5-hour session and the
// week. The ring shows the fuller of the two; the panel shows both and when
// each starts over. Uses the helpers in app.js.
const plan = { data: null, timer: null, loading: null, pending: null };

const PLAN_WINDOWS = [["fiveHour", "Sessão de 5 horas"], ["sevenDay", "Semana"]];
/** 0-100 → its tone: calm, getting close, at the limit. */
const planTone = (p, limited) => (limited || p >= 90 ? "danger" : p >= 70 ? "warning" : "ok");
function planReset(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() < Date.now()) return "";
  const sameDay = d.toDateString() === new Date().toDateString();
  const when = sameDay ? d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString("pt-BR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `Renova ${sameDay ? "às " : ""}${when}`;
}
/** The fuller window of all organizations, the one that would stop the runs first. */
function planPeak(orgs) {
  let peak = null;
  for (const o of orgs) {
    const u = o.usage;
    if (!u) continue;
    for (const [k] of PLAN_WINDOWS) {
      const w = u[k];
      if (w && (!peak || w.utilization > peak.p)) peak = { p: w.utilization, limited: u.limited };
    }
    if (u.limited && (!peak || !peak.limited)) peak = { p: 100, limited: true };
  }
  return peak;
}

async function loadPlan() {
  if (plan.loading) return plan.loading;
  plan.loading = (async () => {
    try { plan.data = await api("GET", "/api/plan-usage"); } catch { /* keep the last reading */ }
  })();
  await plan.loading;
  plan.loading = null;
  drawPlan();
  if (!$("planPanel").hidden) drawPlanPanel();
}

function drawPlan() {
  const orgs = plan.data ? plan.data.organizations : [];
  const peak = orgs.length ? planPeak(orgs) : null;
  // No reading yet: the ring would only say "–", so it stays out of the bar until there is one.
  $("plan").hidden = !peak;
  if (!peak) { closePlan(false); return; }
  const btn = $("planBtn");
  const pct = peak ? Math.round(peak.p) : null;
  $("planPct").textContent = pct === null ? "–" : `${pct}%`;
  // Outer ring: the 5-hour session; inner ring: the week. Both start at the top.
  const one = orgs.length === 1 ? orgs[0].usage : null;
  const win = (k) => (one ? one[k] : orgs.reduce((best, o) => (o.usage && o.usage[k] && (!best || o.usage[k].utilization > best.utilization) ? o.usage[k] : best), null));
  for (const [id, k] of [["planRing", "fiveHour"], ["planRingWeek", "sevenDay"]]) {
    const w = win(k);
    const ring = $(id);
    ring.setAttribute("stroke-dasharray", `${w ? Math.round(w.utilization) : 0} 100`);
    ring.dataset.tone = w && Math.round(w.utilization) > 0 ? planTone(w.utilization, w.utilization >= 100) : "none";
  }
  btn.dataset.tone = peak ? planTone(peak.p, peak.limited) : "none";
  const parts = [];
  for (const [k, label] of PLAN_WINDOWS) if (win(k)) parts.push(`${label.toLowerCase()} ${Math.round(win(k).utilization)}%`);
  const label = peak && peak.limited ? "Plano Claude no limite" : parts.length ? `Plano Claude: ${parts.join(", ")}` : pct === null ? "Uso do plano Claude" : `Plano Claude: ${pct}% usado`;
  btn.title = label; btn.setAttribute("aria-label", label);
}

function planMeter(label, w) {
  const p = Math.round(w.utilization);
  return h("div", { class: "plan-meter", "data-tone": planTone(w.utilization) },
    h("div", { class: "plan-meter-head" }, h("span", { class: "small", text: label }), h("strong", { class: "small num", text: `${p}%` })),
    h("div", { class: "plan-track", role: "progressbar", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(p) },
      h("span", { style: `width:${Math.max(p, 2)}%` })),
    planReset(w.resetsAt) ? h("span", { class: "xs muted", text: planReset(w.resetsAt) }) : null);
}

/** "Retomar sozinho": after the plan's limit resets, the steps go on where they stopped. Only the organization's administrators switch it. */
function planResumeSwitch(o) {
  const b = h("button", { type: "button", class: "switch plan-switch", role: "switch", "aria-checked": String(!!o.autoResume), disabled: !o.canManage,
    title: o.canManage ? "Quando o plano renovar, os passos continuam de onde pararam" : "Só um administrador da organização muda" },
    h("span", { class: "switch-label", text: "Retomar sozinho" }), h("span", { class: "switch-track", "aria-hidden": "true" }, h("span", { class: "switch-knob" })));
  b.addEventListener("click", async () => {
    const on = !o.autoResume;
    b.disabled = true;
    try {
      await api("PUT", `/api/organizations/${o.id}/plan-auto-resume`, { on });
      o.autoResume = on;
      announce(on ? "Retomar sozinho ligado." : "Retomar sozinho desligado.");
    } catch (e) { fail(e); }
    drawPlanPanel();
    const again = $("planBody").querySelector(`.plan-org-block:nth-child(${[...plan.data.organizations].indexOf(o) + 1}) .plan-switch`);
    if (again) again.focus();
  });
  return b;
}

function drawPlanPanel() {
  const orgs = plan.data ? plan.data.organizations : [];
  const many = orgs.length > 1;
  $("planBody").replaceChildren(...orgs.map((o) => {
    const u = o.usage;
    const kids = [];
    if (many) kids.push(h("h3", { class: "plan-org", text: o.name }));
    if (!u) kids.push(h("p", { class: "small muted plan-empty", text: "Aparece depois do próximo passo com Claude." }));
    else {
      if (u.limited) kids.push(h("p", { class: "plan-limited small" }, icon("alert", "icon-sm"), o.autoResume ? "Limite atingido. Os passos com Claude esperam a renovação." : "Limite atingido. Os passos com Claude param até serem rodados de novo."));
      for (const [k, label] of PLAN_WINDOWS) if (u[k]) kids.push(planMeter(label, u[k]));
      kids.push(h("span", { class: "xs muted", text: `Atualizado ${ago(u.updatedAt)}` }));
    }
    kids.push(planResumeSwitch(o));
    return h("section", { class: "plan-org-block" }, ...kids);
  }));
}

function openPlan() {
  closeUserMenu(false);
  if (typeof closeNotif === "function") closeNotif(false);
  $("planPanel").hidden = false; $("planBtn").setAttribute("aria-expanded", "true");
  drawPlanPanel();
  $("planPanel").focus();
  loadPlan();
}
function closePlan(returnFocus = true) {
  if ($("planPanel").hidden) return;
  $("planPanel").hidden = true; $("planBtn").setAttribute("aria-expanded", "false");
  if (returnFocus) $("planBtn").focus();
}

/** The server got a new reading: ask for it. */
function planPoke(m) {
  if (!m || m.type !== "plan_usage" || plan.pending) return;
  plan.pending = setTimeout(() => { plan.pending = null; loadPlan(); }, 300);
}
function planStart() {
  loadPlan();
  clearInterval(plan.timer);
  // The server asks Anthropic at most every few minutes; this keeps the reset times and "Atualizado" honest.
  plan.timer = setInterval(() => { if (!document.hidden) loadPlan(); }, 5 * 60_000);
}

$("planBtn").addEventListener("click", () => ($("planPanel").hidden ? openPlan() : closePlan()));
$("planPanel").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closePlan(); } });
document.addEventListener("click", (e) => { if (!e.target.closest(".plan")) closePlan(false); });
document.addEventListener("focusin", (e) => { if (!$("planPanel").hidden && !e.target.closest(".plan")) closePlan(false); });
