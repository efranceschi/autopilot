"use strict";
/*
 * First steps: Capt. Tom's welcome, the pre-flight checklist on an empty Painel and the first-time tips.
 * What a person has already seen is kept on their account (GET /api/me → tips, POST /api/me/tips), not in
 * the browser, so a tip shows once per person wherever they sign in.
 */

const PILOT_FACE = "/brand/pilot.webp";
const tipSeen = (k) => !!(state.me && state.me.tips && state.me.tips[k]);
/** Marks tips as seen: right away on the page, then on the server. */
async function markTip(...keys) {
  if (!state.me) return;
  state.me.tips = { ...(state.me.tips || {}), ...Object.fromEntries(keys.map((k) => [k, new Date().toISOString()])) };
  try { state.me.tips = (await api("POST", "/api/me/tips", { seen: keys })).tips; } catch { /* shown again next time */ }
}
/** Shows every tip again (account menu › Rever as dicas). */
async function resetTips() {
  if (!state.me) return;
  await act(null, async () => { state.me.tips = (await api("POST", "/api/me/tips", { reset: true })).tips; }, _t("As dicas vão aparecer de novo."));
  route();
}
/** Capt. Tom's face; a mood (thinking, celebrating, concerned, working) when the moment has one. */
function pilotFace(size = "md", mood = null) {
  const px = size === "lg" ? 72 : size === "sm" ? 36 : 56;
  return h("img", { class: `pilot-face pilot-face-${size}`, src: mood ? ill(`tom-${mood}`) : PILOT_FACE, alt: "", width: px, height: px });
}
/** The app's illustrations (public/brand/ill); decorative, so no alt text. */
const ill = (name) => `/brand/ill/${name}.webp`;
function illImg(name, cls = "", width = null, height = null) {
  return h("img", { class: `ill ${cls}`.trim(), src: ill(name), alt: "", width, height, decoding: "async", loading: "lazy" });
}
const firstName = () => _tx((state.me && state.me.user.name) || "").split(/\s+/)[0];
/** "Bom dia", "Boa tarde" or "Boa noite", by the person's own clock. */
function greeting() {
  const hr = new Date().getHours();
  const g = hr < 5 ? _t("Boa noite") : hr < 12 ? _t("Bom dia") : hr < 18 ? _t("Boa tarde") : _t("Boa noite");
  return firstName() ? _t("{0}, {1}", g, firstName()) : g;
}

// ── O1: welcome ──
/** Capt. Tom introduces the product once, on the person's first visit. */
function maybeWelcome() {
  if (!state.me || tipSeen("welcome")) return;
  const fresh = isAdmin() && !(state.projects || []).length;
  const d = h("dialog", { class: "dialog dialog-wide welcome-dialog", "aria-labelledby": "welcomeTitle" });
  const step = (n, title, text) => h("li", { class: "welcome-step" }, h("span", { class: "welcome-num num", text: String(n) }),
    h("div", {}, h("strong", { text: title }), h("div", { class: "small muted", text })));
  const go = btn(fresh ? _t("Preparar o primeiro voo") : _t("Vamos lá"), () => d.close(), { variant: "primary" });
  d.append(
    h("div", { class: "welcome-art" }, illImg("welcome", "welcome-ill", 623, 540)),
    h("div", { class: "dialog-body welcome-body" },
      h("div", { class: "welcome-head" }, h("div", {}, h("span", { class: "eyebrow", text: _t("Cap. Tom") }),
        h("h2", { id: "welcomeTitle", text: firstName() ? _t("Bem-vindo a bordo, {0}.", firstName()) : _t("Bem-vindo a bordo.") }))),
      h("p", { class: "muted", text: _t("Eu conduzo seus projetos da ideia até a entrega. Você só decide nos pontos que importam.") }),
      h("ol", { class: "welcome-steps" },
        step(1, _t("Você descreve a ideia"), _t("Eu faço as perguntas certas e escrevo os requisitos.")),
        step(2, _t("Eu planejo e construo"), _t("Cada tarefa usa o modelo certo e passa por revisão com nota.")),
        step(3, _t("Você aprova cada marco"), _t("E vê o que mudou, quanto custou e por quê."))),
      h("div", { class: "row" }, go, fresh ? h("span", { class: "small muted", text: _t("Leva uns 5 minutos.") }) : null)));
  d.addEventListener("close", () => { markTip("welcome"); d.remove(); if (fresh && location.hash !== "#/") location.hash = "#/"; });
  document.body.append(d);
  d.showModal();
  go.focus();
}

// ── O2: pre-flight checklist ──
/**
 * What an empty Painel shows instead of "no projects": the three things a first flight needs, in order.
 * Each is done right here (model provider in a dialog, the machine's install command inline); the
 * project item opens once the other two are ready.
 */
function preflightCard(t) {
  const providerOk = !!(state.me && state.me.provider);
  const machinesOk = !!t.machinesOnline;
  const admin = isAdmin();
  const items = [
    { key: "provider", ok: providerOk, ic: "key", title: _t("Conectar o modelo"),
      done: _t("Seu provedor está salvo e testado."), todo: _t("A assinatura ou a chave que paga o trabalho dos agentes."),
      action: () => btn(_t("Conectar"), () => providerDialog(), { variant: "primary" }) },
    admin ? { key: "machine", ok: machinesOk, ic: "server", title: _t("Ligar uma máquina"),
      done: t.machinesOnline === 1 ? _t("Uma máquina conectada.") : _t("{0} máquinas conectadas.", t.machinesOnline),
      todo: t.machines ? _t("A máquina pareada está desligada. Ligue o agente nela.") : _t("É onde o código fica e os comandos rodam. Só precisa de git."),
      action: (slot) => btn(_t("Gerar o comando"), (e) => pairInline(e.currentTarget, slot), { variant: providerOk ? "primary" : "secondary" }) } : null,
    admin ? { key: "project", ok: false, ic: "folder", title: _t("Criar o primeiro projeto"),
      done: "", todo: providerOk && machinesOk ? _t("Conte o que você quer construir.") : _t("Libera quando o modelo e a máquina estiverem prontos."),
      locked: !(providerOk && machinesOk),
      action: () => h("a", { class: "btn btn-primary", href: "#/projects/new" }, icon("plus"), _t("Novo projeto")) } : null,
  ].filter(Boolean);
  const doneCount = items.filter((x) => x.ok).length;
  const firstOpen = items.find((x) => !x.ok && !x.locked);
  const rows = items.map((x) => {
    const slot = h("div", { class: "preflight-slot" });
    const state_ = x.ok ? "done" : x.locked ? "locked" : x === firstOpen ? "current" : "todo";
    return h("li", { class: "preflight-item", "data-state": state_ },
      h("span", { class: "preflight-mark", "aria-hidden": "true" }, icon(x.ok ? "check" : x.locked ? "lock" : x.ic)),
      h("div", { class: "preflight-main" },
        h("strong", { text: x.title }),
        h("span", { class: "small muted", text: x.ok ? x.done : x.todo }),
        slot),
      x.ok ? h("span", { class: "badge badge-success" }, icon("check-circle"), _t("Pronto")) : x.locked ? null : x.action(slot));
  });
  const pct = Math.round((doneCount / items.length) * 100);
  return h("section", { class: "card preflight", "aria-labelledby": "preflightTitle" },
    h("div", { class: "preflight-head" },
      h("div", { class: "stack-sm", style: "gap:0" }, h("span", { class: "eyebrow", text: _t("Checklist de pré-voo") }), h("h2", { id: "preflightTitle", text: admin ? _t("Vamos preparar a decolagem") : _t("Antes de começar") })),
      h("span", { class: "small muted num preflight-count", text: _t("{0} de {1}", doneCount, items.length) }),
      illImg("preflight", "preflight-ill", 424, 320)),
    h("div", { class: "progress preflight-progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": _t("Pré-voo") }, h("span", { style: `width:${pct}%` })),
    h("ol", { class: "preflight-list" }, ...rows),
    admin ? null : h("p", { class: "small muted", text: _t("Quando alguém adicionar você a um projeto, o andamento aparece aqui.") }));
}

/** The person's model provider, saved and tested without leaving the Painel. */
function providerDialog() {
  const d = h("dialog", { class: "dialog dialog-wide", "aria-labelledby": "providerDlgTitle" });
  const { head } = dialogHead(d, { title: _t("Conectar o modelo"), id: "providerDlgTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(4));
  const fill = async (lastTest) => {
    try { body.replaceChildren(...(await claudeCredentialCards(lastTest, fill))); }
    catch (e) { body.replaceChildren(errorCard(e, () => fill())); }
    try { state.me = await api("GET", "/api/me"); } catch { /* keeps the old answer */ }
  };
  d.append(head, body);
  d.addEventListener("close", () => { d.remove(); if (state.route && state.route.page === "dashboard") loadDashboard(); });
  document.body.append(d);
  d.showModal();
  fill();
}

/** A pairing code and its install command right in the checklist, then a live wait for the machine. */
async function pairInline(button, slot) {
  let known;
  await act(button, async () => {
    known = new Set((await api("GET", "/api/machines")).map((m) => m.id));
    const c = await api("POST", "/api/pairing-codes", {});
    const status = h("div", { class: "small preflight-wait", role: "status", "aria-live": "polite" }, tomWait(h("p", { text: _t("Esperando a máquina conectar…") }), { mood: "tom-thinking", live: false }));
    slot.replaceChildren(...pairingSteps(c).slice(1), status);
    button.hidden = true;
    const until = (Date.parse(c.expiresAt) || Date.now() + 600_000) + 60_000;
    (async () => {
      while (slot.isConnected && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 3000));
        let list;
        try { list = await api("GET", "/api/machines"); } catch { continue; }
        const fresh = list.find((m) => !known.has(m.id) && m.online);
        if (fresh) { toast(_t("Máquina {0} conectada.", fresh.hostname)); loadDashboard(); return; }
      }
      if (slot.isConnected) status.replaceChildren(badge("failed", _t("Código expirado")), " ", btn(_t("Gerar outro"), (e) => pairInline(e.currentTarget, slot), { size: "sm" }));
    })();
  });
}

// ── V3: logbook of a milestone ("Pouso") ──
const MODEL_TONE = { Opus: "var(--accent)", Fable: "var(--accent)", Sonnet: "var(--info)", Haiku: "var(--success)" };
/** Models of a milestone's steps, by family, with their share of the runs. */
function modelShares(models) {
  const by = new Map();
  for (const m of models || []) by.set(modelName(m.model), (by.get(modelName(m.model)) || 0) + m.steps);
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  return [...by.entries()].map(([name, n]) => ({ name, pct: total ? Math.round((n / total) * 100) : 0 })).sort((a, b) => b.pct - a.pct);
}
const durationText = (ms) => {
  const min = Math.max(1, Math.round(ms / 60000));
  return min < 60 ? _t("{0} min", min) : _t("{0} h {1} min", Math.floor(min / 60), min % 60);
};
function logbookMarkdown(lb) {
  const m = lb.milestone, shares = modelShares(lb.models);
  const lines = [
    `## ${_t("Diário de bordo")}: ${m.label || `M${m.releaseSeq}.${m.seq}`} · ${m.title}`, "",
    `- ${_t("Tarefas entregues")}: ${lb.tasks.done}/${lb.tasks.total}`,
    `- ${_t("Correções sozinho")}: ${lb.corrections}`,
    `- ${_t("Suas decisões")}: ${lb.decisions}`,
    `- ${_t("Custo")}: ${money(lb.costUsd)}`,
    lb.startedAt && lb.finishedAt ? `- ${_t("Tempo de voo")}: ${durationText(new Date(lb.finishedAt) - new Date(lb.startedAt))}` : null,
    shares.length ? `- ${_t("Modelos")}: ${shares.map((x) => `${x.name} ${x.pct}%`).join(", ")}` : null,
    lb.gate ? `- ${_t("Testes do marco")}: ${_t("nota {0} (mínimo {1})", lb.gate.overall, lb.gate.cutoff)}${Object.keys(lb.gate.scores || {}).length ? " · " + Object.entries(lb.gate.scores).map(([d, v]) => `${dimLabel(d)} ${v}`).join(", ") : ""}` : null,
  ];
  return lines.filter((x) => x !== null).join("\n");
}
function logbookView(lb) {
  const m = lb.milestone, shares = modelShares(lb.models);
  const kpi = (label, value) => h("div", { class: "lb-kpi" }, h("span", { class: "small muted", text: label }), h("strong", { class: "num", text: String(value) }));
  const flight = lb.startedAt && lb.finishedAt ? durationText(new Date(lb.finishedAt) - new Date(lb.startedAt)) : null;
  const strong = shares.filter((x) => /Opus|Fable/.test(x.name)).reduce((a, x) => a + x.pct, 0);
  const modelsBox = shares.length ? h("div", { class: "stack-sm" }, h("h3", { text: _t("Modelos usados") }),
    h("div", { class: "lb-bar", role: "img", "aria-label": shares.map((x) => `${x.name} ${x.pct}%`).join(", ") },
      ...shares.map((x) => h("span", { style: `width:${x.pct}%;background:${MODEL_TONE[x.name] || "var(--secondary)"}` }))),
    h("div", { class: "lb-legend xs muted" }, ...shares.map((x) => h("span", {}, h("i", { style: `background:${MODEL_TONE[x.name] || "var(--secondary)"}` }), `${x.name} ${x.pct}%`))),
    lb.corrections && strong ? h("p", { class: "small muted", text: _t("O modelo mais forte entrou só em {0}% dos passos.", strong) }) : null) : null;
  const scores = lb.gate && lb.gate.scores ? Object.entries(lb.gate.scores) : [];
  const gateBox = lb.gate ? h("div", { class: "stack-sm" }, h("h3", { text: _t("Notas dos testes do marco") }),
    h("div", { class: "lb-scores" }, ...scores.map(([d, v]) => h("div", { class: "lb-score" }, h("span", { class: "small", text: dimLabel(d) }),
      h("span", { class: "lb-track" }, h("i", { style: `width:${Math.max(0, Math.min(100, v))}%` })), h("strong", { class: "num small", text: String(v) }))),
      h("div", { class: "lb-score lb-overall" }, h("span", { class: "small", text: _t("Geral") }), h("span", { class: "lb-track" }, h("i", { style: `width:${lb.gate.overall}%` })), h("strong", { class: "num small", text: String(lb.gate.overall) })))) : null;
  return h("div", { class: "logbook stack" },
    h("div", { class: "lb-head" }, illImg("landing", "lb-ill", 384, 320), h("div", { class: "stack-sm", style: "gap:0" },
      h("span", { class: "eyebrow", text: _t("Pouso do marco {0}", m.label || `M${m.releaseSeq}.${m.seq}`) }),
      h("h2", { text: m.title }),
      h("span", { class: "small muted", text: [m.release, flight ? _t("{0} de voo", flight) : null].filter(Boolean).join(" · ") }))),
    h("div", { class: "lb-kpis" }, kpi(_t("Tarefas entregues"), lb.tasks.done), kpi(_t("Correções sozinho"), lb.corrections), kpi(_t("Suas decisões"), lb.decisions), kpi(_t("Custo"), money(lb.costUsd))),
    h("div", { class: "lb-two" }, modelsBox, gateBox));
}
/** Opens the logbook of a milestone (release seq, milestone seq). */
async function logbookDialog(rel, ms, pid = state.project && state.project.id) {
  const d = h("dialog", { class: "dialog dialog-wide", "aria-labelledby": "lbTitle" });
  const { head } = dialogHead(d, { title: _t("Diário de bordo"), id: "lbTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(5));
  const copy = btn(_t("Copiar resumo"), null, { ic: "copy" });
  copy.disabled = true;
  const copyText = async (text, ok) => { try { await navigator.clipboard.writeText(text); toast(ok); } catch { toast(_t("Não deu para copiar."), "error"); } };
  d.append(head, body, h("div", { class: "dialog-actions" }, copy, btn(_t("Fechar"), () => d.close(), { variant: "primary" })));
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  try {
    const lb = await api("GET", `/api/projects/${pid}/logbook/${rel}/${ms}`);
    body.replaceChildren(logbookView(lb));
    copy.onclick = () => copyText(logbookMarkdown(lb), _t("Resumo copiado."));
  } catch (e) {
    body.replaceChildren(errorCard(e, () => { d.close(); logbookDialog(rel, ms, pid); }));
    // Without a logbook there is no summary: the button copies what failed, to report it.
    const [msg, detail] = humanError(e);
    copy.replaceChildren(icon("copy"), _t("Copiar erro"));
    copy.onclick = () => copyText([`${_t("Diário de bordo")} M${rel}.${ms}`, `GET /api/projects/${pid}/logbook/${rel}/${ms}`, e.status ? `HTTP ${e.status}` : null, msg, detail].filter(Boolean).join("\n"), _t("Erro copiado."));
  }
  copy.disabled = false;
}
/**
 * The landing of the last milestone closed in the board's release, once per person: one line with its score
 * and a button for the logbook.
 */
function landingBanner(l) {
  const rows = (l.plan || []).filter((t) => t.milestoneStatus === "closed" && t.key);
  if (!rows.length || !state.project) return null;
  const last = rows.reduce((a, t) => (t.releaseSeq > a.releaseSeq || (t.releaseSeq === a.releaseSeq && t.milestoneSeq > a.milestoneSeq) ? t : a), rows[0]);
  const key = `lb.${state.project.id.slice(0, 8)}.${last.releaseSeq}.${last.milestoneSeq}`;
  if (tipSeen(key)) return null;
  const done = rows.filter((t) => t.releaseSeq === last.releaseSeq && t.milestoneSeq === last.milestoneSeq && t.status === "done").length;
  const el = h("div", { class: "card landing", role: "status" }, illImg("landing", "landing-ill", 384, 320),
    h("div", { class: "grow stack-sm", style: "gap:0" },
      h("strong", { text: _t("Pouso: {0} entregue", `${last.label || `M${last.releaseSeq}.${last.milestoneSeq}`} · ${last.milestone}`) }),
      h("span", { class: "small muted", text: [done === 1 ? _t("1 tarefa") : _t("{0} tarefas", done), last.gateScore != null ? _t("nota {0} nos testes", last.gateScore) : null].filter(Boolean).join(" · ") })),
    btn(_t("Diário de bordo"), () => { markTip(key); el.remove(); logbookDialog(last.releaseSeq, last.milestoneSeq); }, { variant: "primary" }),
    btn("", () => { markTip(key); el.remove(); }, { variant: "ghost", ic: "x", ariaLabel: _t("Dispensar"), title: _t("Dispensar") }));
  return el;
}

// ── O5: first times ──
/**
 * A short note from Capt. Tom the first time something important happens, once per person, with a link to the
 * real thing. It stays until closed (or 12 s), above the other toasts.
 */
function firstTime(key, text, action, mood = "thinking") {
  if (!state.me || tipSeen(key)) return;
  markTip(key);
  const t = h("div", { class: "toast toast-pilot", role: "status" }, pilotFace("sm", mood),
    h("div", { class: "toast-body" }, h("span", { class: "eyebrow", text: _t("Primeira vez") }), h("div", { text }),
      action ? h("button", { type: "button", class: "link-btn", onclick: () => { t.remove(); action.onclick ? action.onclick() : (location.hash = action.href); } }, action.label) : null),
    btn("", () => t.remove(), { variant: "ghost", size: "sm", ic: "x", ariaLabel: _t("Fechar aviso") }));
  $("toasts").append(t);
  setTimeout(() => t.remove(), 12_000);
}
/** What the project's state shows for the first time: a decision waiting, a passing test, files changed. */
function firstTimes(l) {
  if (!l || !state.project) return;
  if (l.openCheckpoint) firstTime("first.decision", _t("Preciso de você aqui. O resto do projeto continua andando enquanto você decide."));
  const passed = l.plan.find((t) => t.gateScore != null);
  if (passed) firstTime("first.gate", _t("O marco {0} passou nos testes com nota {1}.", passed.label || `M${passed.releaseSeq}.${passed.milestoneSeq}`, passed.gateScore), { label: _t("Ver o diário de bordo"), onclick: () => logbookDialog(passed.releaseSeq, passed.milestoneSeq) }, "celebrating");
  const changed = l.plan.find((t) => t.key && t.changed && t.changed.files);
  if (changed) firstTime("first.changes", _t("A tarefa “{0}” mudou arquivos. Dá para ver cada linha.", changed.title), { label: _t("Ver o que mudou"), onclick: () => taskChanges(changed) }, "working");
}

// ── V5: Capt. Tom introduces himself in an empty chat ──
/** Suggestions taken from the project's state; a click writes them in the box, the person sends. */
/** `box`: the field the examples write in (the box's own, or the Prompt tab's). */
function pilotIntro(box = $("pilotText")) {
  const l = state.lifecycle;
  const blocked = l ? (l.plan || []).find((t) => t.key && t.status === "blocked") : null;
  const ideas = [
    _t("O que mudou hoje?"),
    blocked ? _t("Por que a tarefa {0} parou?", blocked.key) : _t("Resuma o andamento do projeto."),
    _t("Rode os testes e me diga o resultado."),
  ];
  const write = (text) => { if (!box) return; box.value = text; box.focus(); };
  return h("div", { class: "pilot-msg pilot-it pilot-intro" }, h("img", { class: "pilot-face-sm", src: PILOT_FACE, alt: "", width: "28", height: "28" }),
    h("div", { class: "pilot-it-body stack-sm" },
      h("p", { class: "small", text: _t("Oi! Sou o Cap. Tom. Posso responder sobre o projeto ou fazer algo pontual na pasta dele, sem mexer no plano.") }),
      h("div", { class: "chip-examples" }, ...ideas.map((x) => h("button", { type: "button", class: "chip-example", onclick: () => write(x) }, x)))));
}

/* ---------- The Painel greets: what happened since the last visit ---------- */

/** When the person last had the app open (read once per load; written when they leave or hide the tab). */
const LAST_VISIT = (() => { try { return localStorage.getItem("autopilot.lastVisit"); } catch { return null; } })();
const stampVisit = () => { try { localStorage.setItem("autopilot.lastVisit", new Date().toISOString()); } catch { /* private mode */ } };
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") stampVisit(); });
addEventListener("pagehide", stampVisit);
const since = { data: null, loading: null };
/** Only after a real absence (two hours or more), and only when something happened. */
function sinceCard() {
  if (!LAST_VISIT || Date.now() - +new Date(LAST_VISIT) < 2 * 3600 * 1000) return null;
  if (!since.data && !since.loading) {
    since.loading = api("GET", `/api/dashboard/since?at=${encodeURIComponent(LAST_VISIT)}`)
      .then((d) => { since.data = d; if (state.route && state.route.page === "dashboard") drawDashboard(); })
      .catch(() => { since.data = { tasksDone: 0, milestones: [], costUsd: 0 }; });
  }
  const d = since.data;
  if (!d || (!d.tasksDone && !d.milestones.length)) return null;
  const facts = [d.tasksDone === 1 ? _t("1 tarefa pronta") : _t("{0} tarefas prontas", d.tasksDone)];
  if (d.milestones.length) facts.push(d.milestones.length === 1 ? _t("1 marco pousou") : _t("{0} marcos pousaram", d.milestones.length));
  if (d.costUsd) facts.push(_t("{0} em agentes", money(d.costUsd)));
  return h("section", { class: "card since", "aria-label": _t("Desde a sua última visita") },
    pilotFace("md", d.milestones.length ? "celebrating" : "working"),
    h("div", { class: "since-main" },
      h("span", { class: "eyebrow", text: _t("Desde a sua última visita") }),
      h("strong", { class: "since-facts", text: facts.join(" · ") }),
      d.milestones.length ? h("ul", { class: "since-list" }, ...d.milestones.map((m) => h("li", {},
        h("button", { type: "button", class: "since-ms", onclick: () => logbookDialog(m.releaseSeq, m.seq, m.projectId) },
          icon("check-circle", "icon-sm"),
          h("span", { text: `${m.projectName} · ${m.label} ${m.title}` }),
          m.score !== null && m.score !== undefined ? h("span", { class: "badge badge-success num", text: _t("nota {0}", m.score) }) : null)))) : null));
}
