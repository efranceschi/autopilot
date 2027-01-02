// ── Notification bell ──
// The bell in the top bar: what needs the user (decisions, questions, blocked
// projects, server problems) and what happened lately (failures, project
// events, a new Auto Pilot version). Uses the helpers in app.js.
const bell = { data: null, error: null, timer: null, pending: null, known: null, loading: null, again: false };

const EVENT_TEXT = {
  "lifecycle.phase": (d) => ({ ic: "layers", title: _t("Entrou na fase {0}", PHASES[d.detail.phase] || d.detail.phase || _t("seguinte")) }),
  "lifecycle.planning_done": () => ({ ic: "check-circle", title: _t("Planejamento concluído") }),
  "lifecycle.construction_done": () => ({ ic: "check-circle", title: _t("Construção concluída") }),
  "lifecycle.blocked": (d) => ({ ic: "alert", title: _t("O projeto ficou bloqueado"), body: d.detail.error || d.detail.note }),
  "milestone.closed": (d) => ({ ic: "check-circle", title: d.detail.forced ? _t("Marco fechado sem passar no gate") : _t("Marco fechado"), tab: "backlog" }),
  "release.approved": () => ({ ic: "tag", title: _t("Release aprovada"), tab: "backlog" }),
  "release.rejected": (d) => ({ ic: "tag", title: _t("Release rejeitada"), body: d.detail.note, tab: "backlog" }),
  "release.released": (d) => ({ ic: "tag", title: d.detail.tag ? _t("Release {0} publicada", d.detail.tag) : _t("Release publicada"), tab: "backlog" }),
  "task.blocked": (d) => ({ ic: "alert", title: d.detail.key ? _t("Tarefa {0} bloqueada", d.detail.key) : _t("Tarefa bloqueada"), body: d.detail.error, tab: "backlog" }),
  "issue.reported": (d) => ({ ic: "bug", title: d.detail.key ? _t("Nova issue {0}", d.detail.key) : _t("Nova issue"), tab: "issues" }),
  "strategy.advice": (d) => ({ ic: "sparkle", title: adviceTitle(d.detail), tab: "settings/strategy" }),
  "checkpoint.decided_by_policy": (d) => ({ ic: "sparkle", title: _t("Decisão automática{0}", d.detail.stage ? ` em ${d.detail.stage}` : ""), body: d.detail.decision }),
};
/** Conditions that hold now, with no moment they started. */
const STATE_ONLY = new Set(["credential_missing", "credential_expired", "machines_offline"]);
const stepName = (t) => STEP_TYPE[t] || t;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** Icon, title, optional detail and where the notification leads. */
function notifText(n) {
  const p = (tab) => `#/p/${n.projectId}/${tab}`;
  const d = n.data || {};
  switch (n.type) {
    case "decision": return { ic: "hand", title: NEED.decision({ checkpointKind: d.checkpointKind, stage: d.stage }).title, body: d.stage && !/^(release|gate):/.test(d.stage) ? stageName({}, d.stage) : "", href: `#/inbox/${n.projectId}/decision/` };
    case "question": return { ic: "hand", title: _t("Responder perguntas"), body: stepName(d.stepType), href: `#/inbox/${n.projectId}/question/${d.stepId || ""}` };
    case "requirements": return { ic: "hand", title: _t("{0} espera suas respostas", d.key), body: d.title, href: p(`task/${d.key}`) };
    case "permission": return { ic: "shield", title: _t("Autorizar um comando"), body: stepName(d.stepType), href: `#/inbox/${n.projectId}/permission/${d.stepId || ""}` };
    case "release_start": return { ic: "play", title: NEED.start(d).title, body: d.title, href: `#/inbox/${n.projectId}/start/` };
    case "blocked": return { ic: "alert", title: _t("Projeto bloqueado"), body: d.note || _t("Veja o motivo e continue o ciclo."), href: p("overview") };
    case "step_failed": return { ic: "x-circle", title: _t("Falhou: {0}", stepName(d.stepType)), body: d.error, mono: true, href: d.stepId ? p(`step/${d.stepId}`) : p("overview") };
    case "credential_missing": return { ic: "key", title: _t("Você está sem provedor de modelos"), body: _t("O que você iniciar nos projetos não roda até o seu provedor ser configurado."), href: "#/claude" };
    case "provider_paused": return { ic: "pause", title: _t("Seus passos estão pausados"), body: _t("O provedor de modelos recusou os pedidos (por exemplo, o orçamento acabou). Continue quando o limite for liberado, ou entre de novo."), href: "#/claude" };
    case "credential_expired": return { ic: "key", title: _t("Entre de novo no Databricks"), body: _t("O seu login expirou. Os seus passos esperam e continuam sozinhos depois."), href: "#/claude" };
    case "machines_offline": return { ic: "server", title: _t("Nenhum agente online"), body: _t("{0} na fila{1}", plural(d.queued, _t("passo esperando"), _t("passos esperando")), d.machines ? "" : _t(" · nenhum agente pareado")), href: "#/machines" };
    case "server_update": return { ic: "refresh", title: _t("Nova versão do Auto Pilot"), body: `${plural(d.behind, _t("commit novo"), _t("commits novos"))}${d.latest && d.latest.subject ? ` · ${d.latest.subject}` : ""}`, href: "#/settings/updates" };
    case "update_failed": return { ic: "alert", title: _t("A atualização do servidor falhou"), body: d.rolledBack ? `Voltou para a versão anterior. ${d.error || ""}`.trim() : d.error, href: "#/settings/updates" };
    case "event": {
      const f = EVENT_TEXT[d.action];
      const x = f ? f(d) : { ic: "info", title: d.action };
      return { ...x, href: p(x.tab || "overview") };
    }
    default: return { ic: "info", title: n.type, href: "#/" };
  }
}

async function loadNotifications() {
  // One request at a time; a call while one runs asks for a fresh one after it.
  if (bell.loading) { bell.again = true; return bell.loading; }
  bell.loading = (async () => {
    try { bell.data = await api("GET", "/api/notifications"); bell.error = null; }
    catch (e) { bell.error = e; }
  })();
  await bell.loading;
  bell.loading = null;
  if (bell.again) { bell.again = false; return loadNotifications(); }
  if (bell.data) alertNew();
  drawBell();
  if (!$("notifPanel").hidden) drawNotifPanel();
}
/** A new unread notification that needs the user gets a toast, once per page. */
function alertNew() {
  const keys = bell.data.items.map((n) => n.key);
  if (bell.known) {
    const fresh = bell.data.items.filter((n) => !bell.known.has(n.key) && !n.read && n.severity === "important");
    for (const n of fresh.slice(0, 3)) {
      const x = notifText(n);
      toast(`${x.title}${n.projectName ? ` · ${n.projectName}` : ""}`, "attention", x.body || undefined);
      announce(_t("Nova notificação: {0}", x.title));
    }
  }
  bell.known = new Set(keys);
}
function drawBell() {
  const d = bell.data;
  // The number counts only what needs the person (decisions, questions, blocked projects); news gets a dot.
  const needs = d ? d.pending : 0;
  const unread = d ? d.unread : 0;
  const count = $("bellCount");
  count.hidden = !needs && !unread;
  count.textContent = needs ? (needs > 99 ? "99+" : String(needs)) : "";
  count.dataset.tone = needs ? "needs" : "dot";
  const label = needs ? _t("{0} de você", plural(needs, _t("item precisa"), _t("itens precisam"))) : unread ? _t("Notificações, {0}", plural(unread, _t("novidade"), _t("novidades"))) : _t("Notificações");
  $("bellBtn").setAttribute("aria-label", label);
  $("bellBtn").title = label;
  // A new Auto Pilot version (found by the daily check) gets its own icon, only while there is one.
  const update = d && d.items.find((n) => n.type === "server_update");
  const upd = $("updateBtn");
  upd.hidden = !update;
  if (update) {
    const label = `${_t("Nova versão do Auto Pilot")} · ${plural(update.data.behind, _t("commit novo"), _t("commits novos"))}`;
    upd.title = label;
    upd.setAttribute("aria-label", label);
  }
  pageTitle.needs = needs;
  applyTitle();
  // The installed app's icon shows the same number.
  if (d && navigator.setAppBadge) (needs ? navigator.setAppBadge(needs) : navigator.clearAppBadge()).catch(() => {});
}

function notifItem(n) {
  const x = notifText(n);
  const a = h("a", { class: "notif-item", href: x.href, "data-severity": n.severity, "data-read": n.read ? "true" : "false" },
    h("span", { class: "notif-ic", "aria-hidden": "true" }, icon(x.ic)),
    h("span", { class: "notif-main" },
      h("strong", { class: "small", text: x.title }),
      x.body ? h("span", { class: `xs muted notif-detail${x.mono ? " mono" : ""}`, text: x.body }) : null,
      h("span", { class: "xs muted", text: [n.projectName, STATE_ONLY.has(n.type) ? "" : n.pending ? _t("desde {0}", fmtDate(n.at)) : ago(n.at)].filter(Boolean).join(" · ") })),
    n.read ? null : h("span", { class: "notif-unread", title: _t("Não lida") }, h("span", { class: "visually-hidden", text: _t("não lida") })));
  a.addEventListener("click", () => {
    if (!n.read) {
      n.read = true; bell.data.unread = Math.max(0, bell.data.unread - 1);
      if (n.severity === "important") bell.data.unreadImportant = Math.max(0, bell.data.unreadImportant - 1);
      drawBell();
      api("POST", "/api/notifications/read", { keys: [n.key] }).catch(() => {});
    }
    closeNotif(false);
  });
  return h("li", {}, a);
}
function notifSection(title, items) {
  if (!items.length) return null;
  return h("div", { class: "notif-section" }, h("h3", { class: "notif-label", text: title }), h("ul", { class: "notif-list" }, ...items.map(notifItem)));
}
function drawNotifPanel() {
  const body = $("notifBody");
  const d = bell.data;
  $("notifReadAll").disabled = !d || !d.unread;
  if (!d) {
    body.replaceChildren(bell.error ? h("div", { class: "notif-empty" }, icon("alert"), h("span", { class: "small", text: _t("Não foi possível carregar as notificações.") }),
      btn(_t("Tentar de novo"), (e) => act(e.currentTarget, loadNotifications), { size: "sm" })) : h("div", { class: "notif-empty" }, skeleton(3)));
    return;
  }
  if (!d.items.length) {
    body.replaceChildren(h("div", { class: "notif-empty" }, icon("bell"), h("strong", { class: "small", text: _t("Tudo em dia") }), h("span", { class: "xs muted", text: _t("Avisamos aqui quando algo precisar de você ou quando houver novidades.") })));
    return;
  }
  body.replaceChildren(...[
    notifSection(_t("Precisa de atenção"), d.items.filter((n) => n.pending)),
    notifSection(_t("Novidades"), d.items.filter((n) => !n.pending)),
  ].filter(Boolean));
}

function openNotif() {
  if (typeof closeUsage === "function") closeUsage(false);
  closeUserMenu(false);
  $("notifPanel").hidden = false; $("bellBtn").setAttribute("aria-expanded", "true");
  drawNotifPanel();
  $("notifPanel").focus();
  loadNotifications();
}
function closeNotif(returnFocus = true) {
  if ($("notifPanel").hidden) return;
  $("notifPanel").hidden = true; $("bellBtn").setAttribute("aria-expanded", "false");
  if (returnFocus) $("bellBtn").focus();
}

/** What makes the bell ask again, and how soon (ms). */
const BELL_POKES = { notifications: 0, write: 300, agent: 1000, lifecycle: 2000, step: 2000 };
/**
 * Reloads soon after a change: the person's own action (an answer, a decision, a saved provider),
 * a step or lifecycle update, an agent coming or going, or a server notice. A sooner poke wins.
 */
function bellPoke(m) {
  const delay = m && BELL_POKES[m.type];
  // Not signed in yet (the bell starts after sign-in), or nothing the bell shows.
  if (!bell.timer || delay === undefined) return;
  if (bell.pending) {
    if (bell.pending.at <= Date.now() + delay) return;
    clearTimeout(bell.pending.timer);
  }
  bell.pending = { at: Date.now() + delay, timer: setTimeout(() => { bell.pending = null; loadNotifications(); }, delay) };
}
function bellStart() {
  loadNotifications();
  clearInterval(bell.timer);
  bell.timer = setInterval(loadNotifications, 60_000);
}

// A page left in the background may have missed changes: it asks again when the person comes back.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") bellPoke({ type: "notifications" }); });
$("bellBtn").addEventListener("click", () => ($("notifPanel").hidden ? openNotif() : closeNotif()));
$("notifPanel").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeNotif(); } });
$("notifReadAll").addEventListener("click", async (e) => {
  const b = e.currentTarget;
  b.disabled = true; b.setAttribute("aria-busy", "true");
  try { await api("POST", "/api/notifications/read", { all: true }); announce(_t("Notificações marcadas como lidas.")); }
  catch (err) { fail(err); }
  finally { b.removeAttribute("aria-busy"); }
  await loadNotifications();
  $("notifPanel").focus();
});
document.addEventListener("click", (e) => { if (!e.target.closest(".notif")) closeNotif(false); });
document.addEventListener("focusin", (e) => { if (!$("notifPanel").hidden && !e.target.closest(".notif")) closeNotif(false); });
