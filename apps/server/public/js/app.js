"use strict";
/* Auto Pilot web UI. No build step: plain DOM, styles from css/tokens.css + css/ui.css. */

// ── Labels ──
const STATUS = { pending: "a fazer", running: "em andamento", waiting: "aguardando você", done: "feito", skipped: "não se aplica", failed: "falhou" };
const PHASES = { conception: "Concepção", planning: "Planejamento", construction: "Construção", stable: "Estável" };
const ENGINE = { idle: "não iniciado", running: "trabalhando", waiting: "aguardando decisão", blocked: "bloqueado", done: "concluído" };
const TASK = { todo: "a fazer", doing: "em andamento", review: "em revisão", done: "feita", blocked: "bloqueada" };
const MS = { planned: "planejado", active: "em construção", qa: "no gate", closed: "fechado" };
const REL = { planned: "planejada", building: "em construção", reviewing: "em revisão", awaiting_approval: "aguardando aprovação", finalizing: "publicando", released: "publicada" };
const CLASS = { expedite: "expedite (hotfix)", current: "current (marco atual)", standard: "standard (manutenção)", intangible: "intangible (polimento)", change: "change (mudança de escopo)" };
const ISSUE = { open: "na fila", scheduled: "agendada", done: "resolvida", rejected: "rejeitada" };
const DOCS = { brief: "Brief", prd: "PRD", architecture: "Arquitetura", ux: "UX", ui: "UI", plan: "Plano" };
const ROLES = { product_owner: "Product Owner", approver: "Aprovador", developer: "Desenvolvedor", viewer: "Leitor" };
const SEVERITY = { critical: "crítica", high: "alta", medium: "média", low: "baixa" };
const STEP_STATE = { queued: "na fila", dispatched: "executando", succeeded: "concluído", timed_out: "tempo esgotado", running: "em andamento", waiting: "aguardando você", done: "feito", failed: "falhou", cancelled: "cancelado" };
const TABS = [
  ["overview", "Visão geral", "layers"], ["backlog", "Backlog", "list"], ["quality", "Qualidade", "gauge"],
  ["issues", "Issues", "bug"], ["activity", "Atividade", "activity"], ["settings", "Configurações", "settings"],
];

// Tone + icon for every status we show. A status is never color alone.
const TONE = {
  done: ["success", "check-circle"], succeeded: ["success", "check-circle"], released: ["success", "check-circle"], closed: ["success", "check-circle"], passed: ["success", "check-circle"],
  running: ["info", "pulse"], doing: ["info", "pulse"], building: ["info", "pulse"], active: ["info", "pulse"], finalizing: ["info", "pulse"], dispatched: ["info", "pulse"],
  waiting: ["accent", "hand"], awaiting_approval: ["accent", "hand"], review: ["warning", "clock"], reviewing: ["warning", "clock"], qa: ["warning", "gauge"],
  failed: ["danger", "x-circle"], blocked: ["danger", "alert"], notpassed: ["danger", "x-circle"], rejected: ["muted", "minus-circle"],
  skipped: ["skip", "minus-circle"], pending: ["muted", "circle"], todo: ["muted", "circle"], planned: ["muted", "circle"], idle: ["muted", "circle"], queued: ["muted", "clock"],
  open: ["muted", "circle"], scheduled: ["info", "clock"], cancelled: ["muted", "minus-circle"], timed_out: ["warning", "clock"],
};

// ── State ──
const state = { me: null, claude: null, projects: [], people: null, project: null, lifecycle: null, steps: new Map(), ws: null, route: null, pendingRefresh: false, openSteps: new Map() };
const $ = (id) => document.getElementById(id);

// ── DOM helpers ──
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && !k.includes("-") && k !== "list" && k !== "form") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}
const SVG = "http://www.w3.org/2000/svg";
function icon(name, cls = "") {
  if (name === "pulse") return h("span", { class: "pulse", "aria-hidden": "true" });
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("class", `icon ${cls}`.trim()); s.setAttribute("aria-hidden", "true");
  const u = document.createElementNS(SVG, "use"); u.setAttribute("href", `/icons.svg#i-${name}`); s.append(u);
  return s;
}
function badge(key, text, opts = {}) {
  const [tone, ic] = TONE[key] || ["muted", "circle"];
  return h("span", { class: `badge badge-${tone}`, title: opts.title, "data-current": opts.current }, icon(ic), text);
}
function btn(label, onclick, { variant = "secondary", size, ic, type = "button", disabled, title, ariaLabel } = {}) {
  return h("button", { type, class: `btn btn-${variant}${size ? " btn-" + size : ""}${!label ? " btn-icon" : ""}`, onclick, disabled, title, "aria-label": ariaLabel },
    ic ? icon(ic) : null, label || null);
}
function card(attrs, ...kids) { return h("section", { ...attrs, class: `card ${attrs && attrs.class || ""}`.trim() }, ...kids); }
function cardHead(title, ...right) { return h("div", { class: "card-head" }, typeof title === "string" ? h("h2", { text: title }) : title, right.length ? h("div", { class: "row" }, ...right) : null); }
function field(label, control, hint) {
  const id = control.id || (control.id = "f" + Math.random().toString(36).slice(2, 8));
  const hintEl = hint ? h("span", { class: "hint", id: id + "-hint", text: hint }) : null;
  if (hint) control.setAttribute("aria-describedby", id + "-hint");
  return h("div", { class: "field" }, h("label", { for: id, text: label }), control, hintEl);
}
function empty(ic, title, text, action) {
  return h("div", { class: "empty" }, icon(ic, "icon-lg"), h("h3", { text: title }), text ? h("p", { text }) : null, action || null);
}
function skeleton(lines = 3) {
  return h("div", { class: "stack", "aria-busy": "true", "aria-label": "Carregando" }, h("span", { class: "skeleton sk-title" }),
    ...Array.from({ length: lines }, (_, i) => h("span", { class: "skeleton sk-line", style: `width:${90 - i * 15}%` })));
}
function disclosure(summary, body, { open = false, onopen } = {}) {
  const d = h("details", { class: "disclosure", open }, h("summary", {}, summary), h("div", { class: "disclosure-body" }, body));
  if (onopen) d.addEventListener("toggle", () => { if (d.open) onopen(d.querySelector(".disclosure-body")); });
  return d;
}
function codeBlock(text, { copy = true, log = false } = {}) {
  const pre = h("pre", { class: `code${log || !copy ? " log" : ""}` }, text);
  if (copy) {
    const b = btn("Copiar", async () => {
      try { await navigator.clipboard.writeText(text); b.textContent = "Copiado"; announce("Copiado."); setTimeout(() => { b.textContent = "Copiar"; }, 1500); }
      catch { toast("Não foi possível copiar. Selecione o texto e copie manualmente.", "error"); }
    }, { size: "sm", variant: "secondary" });
    b.classList.add("copy");
    pre.append(b);
  }
  return pre;
}
function table(headers, rows, { stack = true, cls = "" } = {}) {
  return h("div", { class: "table-wrap" }, h("table", { class: `table ${stack ? "stack-mobile" : ""} ${cls}` },
    h("thead", {}, h("tr", {}, ...headers.map((t) => t === "" ? h("th", { scope: "col" }, h("span", { class: "visually-hidden", text: "Ações" }))
      : h("th", { scope: "col", class: t && t.num ? "num" : "", text: t && t.label !== undefined ? t.label : t })))),
    h("tbody", {}, ...rows)));
}
function td(label, content, cls) { return h("td", { "data-label": label || undefined, class: cls }, content); }

// ── Feedback ──
function toast(text, kind = "success", detail) {
  const t = h("div", { class: "toast", "data-kind": kind, role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "alert" : "check-circle"),
    h("div", { class: "toast-body" }, text, detail ? h("div", { class: "toast-detail", text: detail }) : null),
    btn("", () => t.remove(), { variant: "ghost", size: "sm", ic: "x", ariaLabel: "Fechar aviso" }));
  $("toasts").append(t);
  setTimeout(() => t.remove(), kind === "error" ? 8000 : 4000);
}
const announce = (m) => { $("announcer").textContent = m; };

// Plain-language errors: say what happened and what to do; the raw code goes in small print.
function humanError(e) {
  if (e && e.network) return ["Sem conexão com o servidor. Verifique sua rede e tente de novo.", null];
  const raw = (e && e.message) || "";
  const status = e && e.status;
  const known = {
    "cross-origin request refused": "A requisição veio de outra origem e foi recusada. Recarregue a página.",
    "invalid or expired code": "O código expirou ou já foi usado. Gere um novo.",
    "invalid request": "Os dados enviados não estão completos.",
  };
  if (known[raw]) return [known[raw], raw];
  if (status === 401) return ["Sua sessão expirou. Entre de novo para continuar.", null];
  if (status === 403 && (!raw || raw === "forbidden")) return ["Você não tem permissão para fazer isso neste projeto.", null];
  if (status === 404 && (!raw || raw === "not found")) return ["Não encontramos o que você procurava. Talvez tenha sido removido.", null];
  if (status >= 500) return ["O servidor teve um problema. Tente de novo em instantes.", raw || String(status)];
  if (raw && /[áéíóúãõçê]| não | de |sem /i.test(raw)) return [raw.charAt(0).toUpperCase() + raw.slice(1) + ".", null];
  return ["Algo deu errado.", raw || (status ? `HTTP ${status}` : null)];
}
function fail(e) { const [msg, detail] = humanError(e); toast(msg, "error", detail); if (e && e.status === 401) setTimeout(() => location.reload(), 1500); }

// Runs an action with a busy button; returns true on success.
async function act(button, fn, okMsg) {
  if (button) { button.setAttribute("aria-busy", "true"); button.disabled = true; }
  try { await fn(); if (okMsg) toast(okMsg); return true; }
  catch (e) { fail(e); return false; }
  finally { if (button && button.isConnected) { button.removeAttribute("aria-busy"); button.disabled = false; } }
}

function confirmDialog({ title, text, ok }) {
  const d = $("confirmDialog");
  $("confirmTitle").textContent = title; $("confirmText").textContent = text; $("confirmOk").textContent = ok;
  d.returnValue = "";
  return new Promise((resolve) => { d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }); d.showModal(); });
}

// ── API ──
async function api(method, path, body) {
  let r;
  try {
    r = await fetch(path, { method, credentials: "same-origin",
      headers: body !== undefined ? { "content-type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch { throw Object.assign(new Error("network"), { network: true }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || ""), { status: r.status });
  return j;
}
const isAdmin = () => !!(state.me && state.me.user.isAdmin);
const myRoles = () => (state.project && state.project.myRoles) || [];
const canManage = () => isAdmin() || myRoles().includes("product_owner");
const canRunSteps = () => isAdmin() || myRoles().some((r) => r === "developer" || r === "product_owner");
const canReport = () => isAdmin() || myRoles().some((r) => r !== "viewer");
const initials = (n) => (n || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0].toUpperCase()).join("");
const fmtDate = (d) => d ? new Date(d).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "";

// ── Boot ──
const params = new URLSearchParams(location.search);
const invite = params.get("invite");
const loginError = params.get("login_error");

async function boot() {
  try { state.me = await api("GET", "/api/me"); } catch { state.me = null; }
  $("bootView").hidden = true;
  if (!state.me) return showAuth();
  if (invite) {
    try { await api("POST", "/api/invites/accept", { token: invite }); toast("Convite aceito. O projeto já aparece na sua lista."); }
    catch (e) { fail(e); }
    history.replaceState(null, "", "/" + location.hash);
  }
  $("authView").hidden = true; $("appView").hidden = false;
  $("userName").textContent = state.me.user.name; $("avatar").textContent = initials(state.me.user.name);
  $("adminBadge").hidden = !isAdmin();
  for (const n of document.querySelectorAll("[data-admin]")) n.hidden = !isAdmin();
  try { state.projects = await api("GET", "/api/projects"); } catch (e) { state.projects = []; fail(e); }
  await refreshClaudeStatus();
  connectWs();
  route();
}

async function showAuth() {
  $("authView").hidden = false; $("appView").hidden = true;
  const cfg = await api("GET", "/api/auth/config").catch(() => ({}));
  const b = $("ssoButton");
  if (cfg.oidc) b.textContent = `Entrar com ${cfg.oidc.label}`;
  else { b.disabled = true; b.textContent = "SSO não configurado"; b.title = "Peça ao administrador do servidor para configurar o login OIDC."; }
  if (invite) {
    $("ssoTitle").textContent = "Aceitar convite"; $("ssoLead").textContent = "Entre com a conta do e-mail convidado para participar do projeto.";
    $("ssoInvite").value = invite; $("ssoInvite").disabled = false;
  }
}

// ── Router ──
window.addEventListener("hashchange", () => route());
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "p" && parts[1]) return { page: "project", id: parts[1], tab: TABS.some((t) => t[0] === parts[2]) ? parts[2] : "overview" };
  if (parts[0] === "machines" && isAdmin()) return { page: "machines" };
  if (parts[0] === "people" && isAdmin()) return { page: "people" };
  if (parts[0] === "updates" && isAdmin()) return { page: "updates" };
  if (parts[0] === "claude" && isAdmin()) return { page: "claude" };
  return { page: "projects" };
}
async function route() {
  if (!state.me) return;
  const r = parseRoute();
  const prev = state.route; state.route = r;
  for (const a of document.querySelectorAll("[data-nav]")) {
    const on = a.dataset.nav === (r.page === "project" ? "projects" : r.page);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  closeMenu();
  const sameProject = prev && prev.page === "project" && r.page === "project" && prev.id === r.id && state.project;
  if (r.page === "projects") return renderProjects();
  if (r.page === "machines") return renderMachines();
  if (r.page === "people") return renderPeople();
  if (r.page === "updates") return renderUpdates();
  if (r.page === "claude") return renderClaudeCredential();
  if (sameProject) return renderProject(true);
  return openProject(r.id);
}
function setView(...nodes) { $("view").replaceChildren(...nodes.filter(Boolean)); }
function focusMain() { $("main").focus({ preventScroll: true }); window.scrollTo(0, 0); }

// ── Projects ──
function renderProjects() {
  const formCard = isAdmin() ? newProjectForm() : null;
  if (formCard) formCard.hidden = true;
  const head = h("div", { class: "page-head" },
    h("div", {}, h("h1", { text: "Projetos" }), h("p", { class: "muted small", text: `${state.projects.length} ${state.projects.length === 1 ? "projeto" : "projetos"}` })),
    isAdmin() ? btn("Novo projeto", () => { formCard.hidden = !formCard.hidden; if (!formCard.hidden) formCard.querySelector("input").focus(); }, { variant: "primary", ic: "plus" }) : null);
  const grid = h("div", { class: "grid-2" });
  for (const p of state.projects) {
    const status = h("div", { class: "row" }, h("span", { class: "skeleton sk-line", style: "width:120px" }));
    const c = h("a", { class: "card card-interactive", href: `#/p/${p.id}` },
      h("div", { class: "row-between" }, h("h2", { text: p.name }), h("span", { class: "badge badge-muted mono", text: p.key })),
      p.description ? h("p", { class: "muted small", text: p.description }) : null,
      status,
      h("p", { class: "xs muted", text: p.my_roles.length ? `Seus papéis: ${p.my_roles.map((r) => ROLES[r]).join(", ")}` : "Você vê como administrador" }));
    grid.append(c);
    api("GET", `/api/projects/${p.id}/lifecycle`).then((l) => {
      const pr = l.project;
      status.replaceChildren(...(pr.engine === "idle" ? [badge("idle", "Ciclo não iniciado")]
        : [badge("pending", PHASES[pr.phase] || pr.phase), engineBadge(pr.engine), l.openCheckpoint ? badge("waiting", "Precisa de decisão") : null].filter(Boolean)));
    }).catch(() => status.replaceChildren(h("span", { class: "xs muted", text: "Estado indisponível" })));
  }
  const body = state.projects.length ? grid : card({}, empty("folder", "Nenhum projeto ainda",
    isAdmin() ? "Crie o primeiro projeto para descrever uma ideia e deixar o Auto Pilot conduzir a concepção." : "Quando alguém adicionar você a um projeto, ele aparece aqui.",
    isAdmin() ? btn("Criar projeto", () => { formCard.hidden = false; formCard.querySelector("input").focus(); }, { variant: "primary", ic: "plus" }) : null));
  setView(head, isAdmin() ? credentialBanner() : null, formCard, body);
}
function newProjectForm() {
  const name = h("input", { class: "input", name: "name", required: true, autocomplete: "off" });
  const key = h("input", { class: "input mono", name: "key", required: true, pattern: "[a-z0-9][a-z0-9-]{1,39}", placeholder: "app-tarefas", autocomplete: "off" });
  name.addEventListener("input", () => { if (!key.dataset.touched) key.value = name.value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); });
  key.addEventListener("input", () => { key.dataset.touched = "1"; });
  const submit = btn("Criar projeto", null, { variant: "primary", type: "submit" });
  const form = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    const ok = await act(submit, async () => { await api("POST", "/api/projects", { key: key.value, name: name.value }); state.projects = await api("GET", "/api/projects"); }, "Projeto criado.");
    if (ok) renderProjects();
  } }, cardHead("Novo projeto"),
    h("div", { class: "form-grid" }, field("Nome", name), field("Chave", key, "Letras minúsculas, números e hífen. Vira o nome das branches e pastas.")),
    h("div", { class: "btn-group" }, submit, btn("Cancelar", () => { form.hidden = true; }, { variant: "ghost" })));
  return form;
}

// ── Machines ──
async function renderMachines() {
  setView(h("div", { class: "page-head" }, h("h1", { text: "Máquinas" })), card({}, skeleton(4)));
  let ms;
  try { ms = await api("GET", "/api/machines"); } catch (e) { fail(e); return setView(errorCard(e, renderMachines)); }
  if (state.route.page !== "machines") return;
  const pairOut = h("div", { hidden: true });
  const pairBtn = isAdmin() ? btn("Parear máquina", async () => {
    await act(pairBtn, async () => {
      const c = await api("POST", "/api/pairing-codes", {});
      pairOut.hidden = false;
      pairOut.replaceChildren(card({ class: "card-attention" }, cardHead("Instale o agente na máquina que vai executar os passos"),
        h("p", { class: "small", text: "Copie e cole no terminal da máquina. O comando baixa o agente deste servidor (um binário único) e faz algumas perguntas: rodar como serviço ou só quando você iniciar, qual usuário roda o agente e onde ficam os projetos. Depois pareia a máquina. Só precisa de git; não precisa de Claude Code." }),
        h("span", { class: "eyebrow", text: "Linux e macOS" }),
        codeBlock(c.install.unix),
        disclosure("Windows (PowerShell, experimental)", [codeBlock(c.install.windows)]),
        disclosure("Já tem o agente instalado?", [codeBlock(`autopilot-agent pair ${c.serverUrl} ${c.code}`)]),
        h("p", { class: "small muted", text: "O código vale 10 minutos e só pode ser usado uma vez. A máquina aparece aqui assim que conectar. Para atualizar o agente depois, rode autopilot-agent update na máquina." })));
    });
  }, { variant: "primary", ic: "plus" }) : null;
  const online = ms.filter((m) => m.online && !m.revoked_at).length;
  const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Máquinas" }),
    h("p", { class: "muted small", text: `${online} de ${ms.filter((m) => !m.revoked_at).length} online. As máquinas executam os comandos dos passos para os projetos atribuídos; o Claude roda no servidor.` })), pairBtn);
  if (!ms.length) return setView(head, pairOut, card({}, empty("server", "Nenhuma máquina pareada",
    isAdmin() ? "Instale o agente com um comando copiado daqui. É um binário único que só precisa de git e conecta por um túnel só de saída." : "Peça a um administrador para parear uma máquina.",
    pairBtn ? btn("Gerar código de pareamento", () => pairBtn.click(), { variant: "secondary" }) : null)));
  const list = h("ul", { class: "list" });
  for (const m of ms) {
    const st = m.revoked_at ? badge("rejected", "Revogada") : m.online ? badge("done", "Online") : badge("failed", "Offline");
    const li = h("li", {}, icon("server"), h("div", { class: "grow" }, h("strong", { text: m.hostname }),
      h("div", { class: "xs muted", text: m.project_ids.length ? `${m.project_ids.length} projeto(s): ${state.projects.filter((p) => m.project_ids.includes(p.id)).map((p) => p.key).join(", ")}` : "Nenhum projeto atribuído" })), st);
    const removeBtn = isAdmin() ? btn("Remover", async () => {
      if (!(await confirmDialog({ title: `Remover ${m.hostname}?`, text: "A máquina sai da lista, é desconectada e perde o pareamento e os projetos atribuídos. O histórico dos passos que ela rodou continua. Para usá-la de novo, será preciso instalar o agente com um novo código.", ok: "Remover máquina" }))) return;
      if (await act(removeBtn, () => api("DELETE", `/api/machines/${m.id}`), "Máquina removida.")) renderMachines();
    }, { variant: m.revoked_at ? "secondary" : "danger", size: "sm" }) : null;
    if (isAdmin() && m.revoked_at) li.append(removeBtn);
    if (isAdmin() && !m.revoked_at) {
      const boxes = state.projects.map((p) => h("label", { class: "check" }, h("input", { type: "checkbox", value: p.id, checked: m.project_ids.includes(p.id) }), h("span", { class: "mono", text: p.key })));
      const save = btn("Salvar projetos", async () => {
        const ids = boxes.map((b) => b.querySelector("input")).filter((c) => c.checked).map((c) => c.value);
        if (await act(save, () => api("PUT", `/api/machines/${m.id}/projects`, { projectIds: ids }), "Projetos da máquina salvos.")) renderMachines();
      }, { variant: "secondary", size: "sm" });
      const revoke = btn("Revogar", async () => {
        if (!(await confirmDialog({ title: `Revogar ${m.hostname}?`, text: "A máquina é desconectada na hora e não volta sozinha. Para usá-la de novo, será preciso pareá-la outra vez.", ok: "Revogar máquina" }))) return;
        if (await act(revoke, () => api("POST", `/api/machines/${m.id}/revoke`, {}), "Máquina revogada.")) renderMachines();
      }, { variant: "danger", size: "sm" });
      li.append(h("div", { style: "flex-basis:100%" }, disclosure("Projetos atribuídos, revogação e remoção", [
        state.projects.length ? h("div", { class: "row" }, ...boxes) : h("p", { class: "small muted", text: "Crie um projeto para atribuí-lo à máquina." }),
        h("div", { class: "row-between" }, save, h("div", { class: "row" }, revoke, removeBtn))])));
    }
    list.append(li);
  }
  setView(head, pairOut, card({ class: "card-flush" }, list));
}

// ── People (server administrators) ──
async function renderPeople() {
  setView(h("div", { class: "page-head" }, h("h1", { text: "Pessoas" })), card({}, skeleton(4)));
  try { state.people = await api("GET", "/api/users"); } catch (e) { fail(e); return setView(errorCard(e, renderPeople)); }
  if (state.route.page !== "people") return;
  const me = state.me.user.id;
  const rows = state.people.map((u) => {
    const admin = h("input", { type: "checkbox", checked: u.isAdmin, disabled: u.id === me });
    admin.addEventListener("change", async () => {
      if (!(await act(null, () => api("PATCH", `/api/users/${u.id}`, { isAdmin: admin.checked }), admin.checked ? `${u.name} agora administra o servidor.` : `${u.name} deixou de administrar o servidor.`))) admin.checked = !admin.checked;
    });
    const access = u.id === me ? null : btn(u.disabled ? "Reativar" : "Desativar", async () => {
      if (!u.disabled && !(await confirmDialog({ title: `Desativar ${u.name}?`, text: "A pessoa sai na hora de todas as sessões e não consegue entrar de novo até ser reativada. Os papéis nos projetos ficam guardados.", ok: "Desativar" }))) return;
      if (await act(access, () => api("PATCH", `/api/users/${u.id}`, { disabled: !u.disabled }), u.disabled ? "Acesso reativado." : "Acesso desativado.")) renderPeople();
    }, { variant: u.disabled ? "secondary" : "danger", size: "sm" });
    return h("tr", {},
      td("Nome", h("div", { class: "row" }, h("span", { class: "avatar", "aria-hidden": "true", text: initials(u.name) }), h("span", { text: u.name }))),
      td("E-mail", u.email),
      td("Administrador", h("label", { class: "check" }, admin, h("span", { class: "visually-hidden", text: `${u.name} administra o servidor` }))),
      td("Acesso", h("div", { class: "row" }, u.disabled ? badge("rejected", "Desativado") : badge("done", "Ativo"), access)));
  });
  setView(h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Pessoas" }),
    h("p", { class: "muted small", text: "Todas as contas deste servidor. Administradores criam projetos, pareiam máquinas e veem a auditoria; os papéis em cada projeto ficam nas configurações do projeto." }))),
    card({ class: "card-flush" }, table(["Nome", "E-mail", "Administrador", "Acesso"], rows)));
}

// ── Updates (server administrators) ──
const shortSha = (sha) => (sha || "").slice(0, 10);
function alertBox(kind, ic, title, ...body) {
  return h("div", { class: `alert ${kind ? "alert-" + kind : ""}`.trim(), role: kind === "danger" ? "alert" : "status" }, icon(ic),
    h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: title }), ...body));
}
function commitList(commits, more) {
  const ul = h("ul", { class: "list" });
  for (const c of commits) ul.append(h("li", {}, icon("branch"), h("div", { class: "grow" }, h("strong", { text: c.subject }),
    h("div", { class: "xs muted" }, h("span", { class: "mono", text: shortSha(c.sha) }), ` · ${c.author} · ${fmtDate(c.date)}`))));
  if (more > 0) ul.append(h("li", {}, h("span", { class: "small muted", text: `e mais ${more} commit(s)` })));
  return ul;
}
let updatePoll = null;
async function renderUpdates(check) {
  clearTimeout(updatePoll);
  setView(h("div", { class: "page-head" }, h("h1", { text: "Atualizações" })), card({}, skeleton(4)));
  let s;
  try { s = await api("GET", "/api/admin/update"); } catch (e) { fail(e); return setView(errorCard(e, () => renderUpdates())); }
  if (state.route.page !== "updates") return;
  const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Atualizações" }),
    h("p", { class: "muted small", text: "Busca a versão mais recente do Auto Pilot no repositório git do servidor, instala as dependências e reinicia. As migrações do banco rodam quando o servidor volta; se a versão nova não subir, o servidor volta sozinho para a anterior." })));
  if (!s.available) return setView(head, alertBox("warning", "alert", "Atualização indisponível", h("span", { class: "small", text: "Este servidor não foi iniciado a partir de um checkout git com atualização configurada." })));
  const job = s.job;
  if (job.phase === "updating" || job.phase === "restarting" || (s.pending && job.phase !== "failed")) return renderUpdateProgress(head, s);

  const notes = [];
  if (!s.enabled) notes.push(alertBox("warning", "alert", "Atualização pela interface desligada", h("span", { class: "small", text: "O servidor roda com AUTOPILOT_UPDATES=off. Atualize pela linha de comando ou remova essa variável." })));
  if (s.problem) notes.push(alertBox("danger", "alert", "Não foi possível ler o repositório do servidor", h("span", { class: "small mono", text: s.problem })));
  if (s.dirty && s.dirty.length) notes.push(alertBox("warning", "alert", "Há arquivos alterados à mão no servidor",
    h("span", { class: "small", text: "A atualização só roda num checkout limpo, para não apagar essas mudanças. Desfaça-as ou faça commit delas no repositório." }),
    h("span", { class: "xs mono", text: s.dirty.slice(0, 8).join(", ") })));
  const r = s.lastResult;
  if (r && r.ok) notes.push(alertBox("success", "check-circle", "Última atualização concluída", h("span", { class: "small" }, "De ", h("span", { class: "mono", text: shortSha(r.from) }), " para ", h("span", { class: "mono", text: shortSha(r.to) }), ` em ${fmtDate(r.finishedAt)}.`)));
  if (r && !r.ok) notes.push(alertBox("danger", "x-circle", r.rolledBack ? "A última atualização falhou e o servidor voltou para a versão anterior" : "A última atualização falhou",
    h("span", { class: "small" }, `Em ${fmtDate(r.finishedAt)}, para `, h("span", { class: "mono", text: shortSha(r.to) }), r.rolledBack ? ". Nada mudou no servidor." : "."),
    r.error ? disclosure("Detalhes do erro", [codeBlock(r.error, { copy: true, log: true })]) : null));

  const cur = s.current;
  const installed = card({}, cardHead("Versão instalada"),
    cur ? h("dl", { class: "kv" },
      h("dt", { text: "Commit" }), h("dd", {}, h("span", { class: "mono", text: shortSha(cur.sha) }), ` · ${cur.subject}`),
      h("dt", { text: "Data" }), h("dd", { text: fmtDate(cur.date) }),
      h("dt", { text: "Branch" }), h("dd", { class: "mono", text: s.branch || "?" }),
      h("dt", { text: "Repositório" }), h("dd", { class: "mono", text: s.remote || "?" }),
      h("dt", { text: "Dependências" }), h("dd", { class: "mono", text: s.install || "não instala" }))
      : h("p", { class: "small muted", text: "Versão desconhecida." }));

  const out = h("div", { class: "stack" });
  const checkBtn = btn("Procurar atualizações", () => doCheck(), { variant: "secondary", ic: "refresh", disabled: !!s.problem });
  const latest = card({}, cardHead("Versão mais recente", checkBtn), out);
  const showCheck = (c) => {
    if (!c) { out.replaceChildren(h("p", { class: "small muted", text: "Clique em Procurar atualizações para buscar a última versão no repositório." })); return; }
    const when = h("p", { class: "xs muted", text: `Verificado em ${fmtDate(c.at)}.` });
    if (c.ahead > 0) { out.replaceChildren(alertBox("warning", "alert", "O servidor tem commits que não estão no repositório", h("span", { class: "small", text: `${c.ahead} commit(s) locais. A atualização só avança a versão e não mistura histórico; resolva isso no servidor.` })), when); return; }
    if (c.behind === 0) { out.replaceChildren(h("div", { class: "row" }, badge("done", "Atualizado"), h("span", { class: "small", text: "O servidor já está na versão mais recente." })), when); return; }
    const go = btn(`Atualizar agora`, () => doApply(go, c), { variant: "primary", ic: "play", disabled: !s.enabled || (s.dirty && s.dirty.length > 0) });
    out.replaceChildren(...[
      h("div", { class: "row-between" }, h("div", { class: "row" }, badge("waiting", `${c.behind} ${c.behind === 1 ? "commit novo" : "commits novos"}`),
        h("span", { class: "small" }, "até ", h("span", { class: "mono", text: shortSha(c.target) }))), go),
      s.runningSteps ? alertBox("warning", "alert", `${s.runningSteps} passo(s) em andamento`, h("span", { class: "small", text: "O reinício interrompe esses passos; eles ficam como falhos e os projetos esperam Continuar." })) : null,
      commitList(c.commits, c.behind - c.commits.length), when].filter(Boolean));
  };
  async function doCheck() {
    await act(checkBtn, async () => { const c = await api("POST", "/api/admin/update/check", {}); s.lastCheck = c; showCheck(c); });
  }
  async function doApply(button, c) {
    const ok = await confirmDialog({ title: "Atualizar o Auto Pilot?",
      text: `O servidor avança ${c.behind} commit(s), instala as dependências se mudaram e reinicia. A página fica indisponível por alguns segundos${s.runningSteps ? `, e ${s.runningSteps} passo(s) em andamento serão interrompidos` : ""}.`, ok: "Atualizar e reiniciar" });
    if (!ok) return;
    let started = false;
    await act(button, async () => {
      try { await api("POST", "/api/admin/update/apply", { interruptRunning: true }); started = true; }
      catch (e) { if (e.status === 409 && /mais recente/.test(e.message)) { await doCheck(); return; } throw e; }
    });
    if (started) renderUpdates();
  }
  showCheck(s.lastCheck);
  setView(head, ...notes, installed, latest);
  if (check) doCheck();
}
function renderUpdateProgress(head, s) {
  const phase = s.job.phase === "restarting" ? "Reiniciando o servidor" : "Atualizando";
  const target = s.pending ? s.pending.to : s.lastCheck && s.lastCheck.target;
  setView(head, card({ class: "card-attention" }, cardHead(phase, badge("running", s.job.phase === "restarting" ? "reiniciando" : "em andamento")),
    h("p", { class: "small" }, "Indo para ", h("span", { class: "mono", text: shortSha(target) }), ". Esta página recarrega sozinha quando o servidor voltar."),
    s.job.log && s.job.log.length ? codeBlock(s.job.log.join("\n"), { copy: false, log: true }) : null));
  const startedAt = Date.now();
  const poll = async () => {
    if (state.route.page !== "updates") return;
    let n;
    try { n = await api("GET", "/api/admin/update"); } catch (e) {
      // The server is down while it restarts.
      if (Date.now() - startedAt > 10 * 60_000) return setView(head, errorCard(e, () => renderUpdates()));
      updatePoll = setTimeout(poll, 2000); return;
    }
    const done = !n.pending && n.job.phase !== "updating" && n.job.phase !== "restarting";
    if (!done) { if (n.job.phase !== s.job.phase || (n.job.log || []).length !== (s.job.log || []).length) return renderUpdateProgress(head, n); updatePoll = setTimeout(poll, 1500); return; }
    if (n.current && target && n.current.sha === target) { toast("Auto Pilot atualizado. Recarregando a página."); setTimeout(() => location.reload(), 1200); return; }
    renderUpdates();
  };
  updatePoll = setTimeout(poll, 1500);
}

// ── Anthropic credential of the server ──
// Errors a step fails with when the server has no credential, or the API refused it (anthropic-credential.ts).
const CREDENTIAL_ERROR = /Sem credencial da Anthropic|A API da Anthropic recusou a credencial/;
async function refreshClaudeStatus() {
  try { state.claude = await api("GET", "/api/claude-credential/status"); } catch { state.claude = null; }
}
/** What to do about a credential error: a link for administrators, who to ask for everyone else. */
function credentialFix(text) {
  if (!text || !CREDENTIAL_ERROR.test(text)) return null;
  return isAdmin() ? h("div", {}, h("a", { class: "btn btn-secondary btn-sm", href: "#/claude" }, icon("key"), "Abrir Credencial do Claude"))
    : h("span", { class: "small muted", text: "Peça a um administrador do servidor para conferir a credencial da Anthropic." });
}
/** The overview's warning while the server has no credential. */
function credentialBanner() {
  const c = state.claude;
  if (!c || c.configured) return null;
  return alertBox("danger", "key", "O servidor está sem credencial da Anthropic",
    h("span", { class: "small", text: "Os passos que usam o Claude vão falhar até ela ser configurada. O Claude roda no servidor, então o login do Claude Code nas máquinas não conta." }),
    isAdmin() ? h("div", {}, h("a", { class: "btn btn-primary btn-sm", href: "#/claude" }, icon("key"), "Configurar credencial"))
      : h("span", { class: "small muted", text: "Peça a um administrador do servidor para configurá-la." }));
}

const CRED_SOURCE = { api_key: "Chave de API", wif: "Workload Identity Federation", env: "Variáveis de ambiente do servidor" };
async function renderClaudeCredential(lastTest) {
  setView(h("div", { class: "page-head" }, h("h1", { text: "Credencial do Claude" })), card({}, skeleton(4)));
  let c;
  try { c = await api("GET", "/api/admin/claude-credential"); } catch (e) { fail(e); return setView(errorCard(e, () => renderClaudeCredential())); }
  if (state.route.page !== "claude") return;
  state.claude = { configured: c.configured, source: c.source };
  const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Credencial do Claude" }),
    h("p", { class: "muted small prose", text: "O Claude roda neste servidor e usa uma credencial da Anthropic, a mesma para todos os projetos. O login do Claude Code nas máquinas não entra nessa conta: as máquinas só executam as ferramentas." })));

  // Current state + test.
  const testOut = h("div", { class: "stack-sm", "aria-live": "polite" });
  const showTest = (t) => {
    if (!t) return testOut.replaceChildren();
    testOut.replaceChildren(alertBox(t.ok ? "success" : "danger", t.ok ? "check-circle" : "x-circle", t.ok ? "Credencial funcionando" : "A credencial não funcionou",
      h("span", { class: "small", text: t.message }), t.detail ? disclosure("Resposta da API", [codeBlock(t.detail, { copy: true, log: true })]) : null));
  };
  const testBtn = btn("Testar", () => act(testBtn, async () => showTest(await api("POST", "/api/admin/claude-credential/test", {}))), { variant: "secondary", ic: "refresh", disabled: !c.configured });
  const removeBtn = c.source === "api_key" || c.source === "wif" ? btn("Remover", async () => {
    if (!(await confirmDialog({ title: "Remover a credencial?", text: c.source === "api_key" ? "A chave de API é apagada do servidor. Os passos com Claude passam a falhar, a menos que o ambiente do servidor tenha uma credencial." : "A configuração de federação é apagada. A chave do emissor continua, então a regra no Claude Console segue válida se você configurar de novo.", ok: "Remover credencial" }))) return;
    if (await act(removeBtn, () => api("DELETE", "/api/admin/claude-credential"), "Credencial removida.")) renderClaudeCredential();
  }, { variant: "danger", size: "sm" }) : null;
  const current = card({}, cardHead("Situação", testBtn, removeBtn),
    !c.configured ? alertBox("danger", "alert", "Nenhuma credencial configurada", h("span", { class: "small", text: "Os passos que usam o Claude falham na hora, com um aviso que traz para esta página. Escolha abaixo como o servidor se autentica." }))
      : h("dl", { class: "kv" },
        h("dt", { text: "Método" }), h("dd", {}, badge("done", CRED_SOURCE[c.source] || c.source)),
        c.apiKeyHint ? [h("dt", { text: "Chave" }), h("dd", { class: "mono", text: c.apiKeyHint })] : null,
        c.wif ? [h("dt", { text: "Organização" }), h("dd", { class: "mono", text: c.wif.organizationId }),
          h("dt", { text: "Regra" }), h("dd", { class: "mono", text: c.wif.federationRuleId }),
          c.wif.workspaceId ? [h("dt", { text: "Workspace" }), h("dd", { class: "mono", text: c.wif.workspaceId })] : null,
          c.wif.serviceAccountId ? [h("dt", { text: "Conta de serviço" }), h("dd", { class: "mono", text: c.wif.serviceAccountId })] : null] : null,
        c.source === "env" ? [h("dt", { text: "Origem" }), h("dd", { class: "small", text: "ANTHROPIC_API_KEY ou outra variável no ambiente do processo. Salvar uma credencial aqui passa a valer no lugar dela." })] : null,
        c.updatedAt ? [h("dt", { text: "Alterada" }), h("dd", { text: `${fmtDate(c.updatedAt)}${c.updatedBy ? ` por ${c.updatedBy}` : ""}` })] : null),
    testOut);
  showTest(lastTest);

  // Choose the method.
  let method = c.source === "wif" ? "wif" : "api_key";
  const forms = h("div", { class: "stack" });
  const opt = (key, label, desc) => h("button", { type: "button", class: "option", "aria-pressed": String(method === key), onclick: (e) => {
    method = key; for (const x of e.currentTarget.parentElement.children) x.setAttribute("aria-pressed", String(x === e.currentTarget)); showForm();
  } }, icon(key === "wif" ? "shield" : "key"), h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: label }), h("span", { class: "opt-desc", text: desc })));
  const chooser = h("div", { class: "options grid-2", role: "group", "aria-label": "Método de autenticação" },
    opt("api_key", "Chave de API", "Uma chave sk-ant-... do Claude Console. É o caminho mais rápido. Fica cifrada no banco."),
    opt("wif", "Workload Identity Federation", "Sem segredo guardado: o Auto Pilot assina um token curto e a Anthropic o troca por acesso. Precisa de um administrador da organização no Claude Console."));

  const saved = async (button, path, body) => {
    let view;
    const ok = await act(button, async () => { view = await api("PUT", path, body); }, "Credencial salva. Testando…");
    if (!ok) return;
    let t;
    try { t = await api("POST", "/api/admin/claude-credential/test", {}); } catch (e) { t = { ok: false, message: humanError(e)[0] }; }
    renderClaudeCredential(t);
  };

  // API key.
  const keyInput = h("input", { class: "input mono", type: "password", autocomplete: "off", spellcheck: false, placeholder: "sk-ant-api03-…", required: true, minLength: 20 });
  const keySave = btn(c.source === "api_key" ? "Trocar a chave e testar" : "Salvar e testar", null, { variant: "primary", type: "submit", ic: "check" });
  const keyForm = h("form", { class: "card stack", onsubmit: (e) => { e.preventDefault(); saved(keySave, "/api/admin/claude-credential/api-key", { apiKey: keyInput.value.trim() }); } },
    cardHead("Chave de API"),
    h("p", { class: "small muted prose", text: "Crie a chave no Claude Console (Settings, API keys), de preferência num workspace só do Auto Pilot, para acompanhar o gasto e limitar o acesso. O consumo dos passos é cobrado nessa conta." }),
    h("a", { class: "small", href: "https://platform.claude.com/settings/keys", target: "_blank", rel: "noopener", text: "Abrir as chaves de API no Claude Console" }),
    field("Chave de API", keyInput, c.apiKeyHint ? `A chave atual (${c.apiKeyHint}) é substituída.` : "Depois de salva, ela não aparece de novo, só o começo e o fim."),
    h("div", {}, keySave));

  // Workload Identity Federation.
  const is = c.issuer;
  const jwksText = JSON.stringify(is.jwks.keys, null, 2);
  const kv = (label, value, mono = true) => [h("dt", { text: label }), h("dd", {}, h("span", { class: mono ? "mono" : "", style: "word-break:break-all", text: value }))];
  const discovery = [h("p", { class: "small", text: "Tipo de JWKS: descoberta (discovery). A Anthropic busca as chaves neste endereço:" }), codeBlock(is.discoveryUrl)];
  const inline = [h("p", { class: "small", text: "Tipo de JWKS: inline. Cole estas chaves públicas no campo de chaves do emissor:" }), codeBlock(jwksText)];
  const step1 = card({}, cardHead("1. Registre o Auto Pilot como emissor"),
    h("p", { class: "small muted prose", text: "No Claude Console, em Workload identity, crie um emissor (federation issuer) com estes dados. Só um administrador da organização na Anthropic consegue fazer isso." }),
    h("dl", { class: "kv" }, ...kv("URL do emissor (issuer)", is.url)),
    is.public ? [...discovery, disclosure("Servidor sem acesso pela internet? Use as chaves inline", inline)]
      : [alertBox("warning", "info", "A Anthropic não alcança este endereço", h("span", { class: "small", text: "A descoberta exige HTTPS na porta 443 num nome público. Use as chaves inline: a Anthropic não acessa o servidor, só compara a URL do emissor com o token." })), ...inline],
    h("p", { class: "xs muted", text: "Com chaves inline, se a chave do emissor um dia mudar, cole as novas aqui no Console. Com descoberta, a Anthropic busca sozinha." }));
  const step2 = card({}, cardHead("2. Crie a conta de serviço e a regra"),
    h("p", { class: "small muted prose", text: "Crie uma conta de serviço (por exemplo, autopilot), coloque-a no workspace que vai pagar os passos e crie uma regra de federação com:" }),
    h("dl", { class: "kv" }, ...kv("Emissor", "o do passo 1", false), ...kv("Subject (sub)", is.subject), ...kv("Audience (aud)", is.audience), ...kv("Alvo", "a conta de serviço", false), ...kv("Escopo", "workspace:developer")),
    h("p", { class: "xs muted", text: "Cada token que o Auto Pilot assina vale 15 minutos e só pode ser trocado uma vez. O acesso que a Anthropic devolve dura até o limite da regra e é renovado sozinho durante o passo." }));
  const w = c.wif || {};
  const org = h("input", { class: "input mono", required: true, value: w.organizationId || "", placeholder: "00000000-0000-0000-0000-000000000000", autocomplete: "off", spellcheck: false });
  const rule = h("input", { class: "input mono", required: true, value: w.federationRuleId || "", placeholder: "fdrl_…", autocomplete: "off", spellcheck: false });
  const wsp = h("input", { class: "input mono", value: w.workspaceId || "", placeholder: "wrkspc_…", autocomplete: "off", spellcheck: false });
  const sa = h("input", { class: "input mono", value: w.serviceAccountId || "", placeholder: "svac_…", autocomplete: "off", spellcheck: false });
  const wifSave = btn(c.source === "wif" ? "Salvar alterações e testar" : "Salvar e testar", null, { variant: "primary", type: "submit", ic: "check" });
  const step3 = h("form", { class: "card stack", onsubmit: (e) => { e.preventDefault(); saved(wifSave, "/api/admin/claude-credential/wif", { organizationId: org.value.trim(), federationRuleId: rule.value.trim(), workspaceId: wsp.value.trim(), serviceAccountId: sa.value.trim() }); } },
    cardHead("3. Informe os IDs aqui"),
    h("div", { class: "form-grid" },
      field("ID da organização", org, "Em Settings, Organization no Claude Console."),
      field("ID da regra de federação", rule, "Aparece ao criar a regra."),
      field("ID do workspace (opcional)", wsp, "Obrigatório se a regra vale para mais de um workspace."),
      field("ID da conta de serviço (opcional)", sa, "Se informado, precisa ser o alvo da regra.")),
    h("div", {}, wifSave));
  const wifForm = h("div", { class: "stack" }, step1, step2, step3);

  function showForm() { forms.replaceChildren(method === "wif" ? wifForm : keyForm); }
  showForm();
  setView(head, current, card({}, cardHead(c.configured ? "Trocar o método" : "Como o servidor se autentica"), chooser), forms);
}

function errorCard(e, retry) {
  const [msg, detail] = humanError(e);
  return h("div", { class: "alert alert-danger", role: "alert" }, icon("alert"),
    h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: "Não foi possível carregar" }), h("span", { class: "small", text: msg }),
      detail ? h("span", { class: "xs mono muted", text: detail }) : null, h("div", {}, btn("Tentar de novo", retry, { size: "sm", ic: "refresh" }))));
}

// ── Project ──
async function openProject(id) {
  setView(skeleton(1), card({}, skeleton(5)));
  try {
    const [p, steps, l] = await Promise.all([api("GET", `/api/projects/${id}`), api("GET", `/api/projects/${id}/steps`), api("GET", `/api/projects/${id}/lifecycle`)]);
    if (!state.route || state.route.id !== id) return;
    state.project = p; state.lifecycle = l; state.steps = new Map(steps.map((s) => [s.stepId, s]));
  } catch (e) { fail(e); return setView(errorCard(e, () => openProject(id))); }
  renderProject(false);
  focusMain();
}

async function refreshLifecycle() {
  if (!state.project) return;
  const pid = state.project.id;
  try { const l = await api("GET", `/api/projects/${pid}/lifecycle`); if (state.project && state.project.id === pid) { state.lifecycle = l; scheduleRender(); } }
  catch (e) { fail(e); }
}
// Live updates must not wipe what someone is typing: wait until they leave the field.
function scheduleRender() {
  const a = document.activeElement;
  if (a && $("view").contains(a) && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type !== "checkbox") || a.tagName === "SELECT") && a.value) {
    if (!state.pendingRefresh) { state.pendingRefresh = true; a.addEventListener("blur", () => { state.pendingRefresh = false; renderProject(true); }, { once: true }); }
    return;
  }
  if (state.route && state.route.page === "project") renderProject(true);
}

function engineBadge(engine) {
  const key = { idle: "idle", running: "running", waiting: "waiting", blocked: "blocked", done: "done" }[engine] || "pending";
  return badge(key, ENGINE[engine] || engine);
}

function renderProject(keepScroll) {
  const p = state.project, l = state.lifecycle, pr = l.project, tab = state.route.tab;
  const y = window.scrollY;
  const primary = primaryAction(l);
  const head = h("div", { class: "page-head" },
    h("div", { class: "grow" },
      h("div", { class: "breadcrumb" }, h("a", { href: "#/projects", text: "Projetos" }), " / ", h("span", { class: "mono", text: p.key })),
      h("h1", { text: p.name }),
      h("div", { class: "meta" },
        pr.engine === "idle" ? null : badge("pending", PHASES[pr.phase] || pr.phase),
        engineBadge(pr.engine),
        pr.engine === "idle" ? null : h("span", { class: "badge badge-muted", text: pr.presence === "unattended" ? "Autônomo" : "Supervisionado" }),
        pr.engine === "idle" ? null : h("span", { class: "badge badge-muted", text: `Qualidade ${pr.quality_preset}` }),
        h("span", { class: "xs muted", text: p.myRoles.length ? `Você: ${p.myRoles.map((r) => ROLES[r]).join(", ")}` : "Você vê como administrador" }))),
    primary);

  // Full decision cards on the overview; elsewhere a one-line reminder that links to them.
  const attention = tab === "overview" ? renderAttention(l) : attentionSummary(l);
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "Seções do projeto" },
    ...TABS.map(([key, label, ic]) => {
      const count = key === "issues" ? l.issues.filter((i) => i.status === "open").length : 0;
      return h("a", { class: "tab", role: "tab", id: `tab-${key}`, href: `#/p/${p.id}/${key}`, "aria-selected": String(key === tab), "aria-controls": "tabpanel", tabindex: key === tab ? "0" : "-1" },
        icon(ic, "icon-sm"), label, count ? h("span", { class: "badge badge-muted", text: String(count) }) : null);
    }));
  tabs.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = TABS.findIndex((t) => t[0] === tab) + (e.key === "ArrowRight" ? 1 : -1);
    const next = TABS[(i + TABS.length) % TABS.length][0];
    location.hash = `#/p/${p.id}/${next}`;
    setTimeout(() => { const el = $(`tab-${next}`); if (el) el.focus(); }, 0);
  });
  const panel = h("div", { id: "tabpanel", role: "tabpanel", "aria-labelledby": `tab-${tab}`, class: "stack-lg" });
  const render = { overview: tabOverview, backlog: tabBacklog, quality: tabQuality, issues: tabIssues, activity: tabActivity, settings: tabSettings }[tab];
  panel.append(...[].concat(render(l)));
  setView(head, attention, tabs, panel);
  if (keepScroll) window.scrollTo(0, y);
}

// The one primary action of the project page, top right (sticky at the bottom on phones).
function primaryAction(l) {
  const pid = state.project.id, pr = l.project;
  if (pr.engine === "blocked" && canManage()) {
    const b = btn("Continuar", () => act(b, async () => { await api("POST", `/api/projects/${pid}/lifecycle/resume`); await refreshLifecycle(); }, "Projeto retomado."), { variant: "primary", ic: "play" });
    b.classList.add("sticky-mobile"); return b;
  }
  if (l.openCheckpoint) {
    const go = (e) => {
      e.preventDefault();
      const focus = () => { const t = $("decisao"); if (t) { t.scrollIntoView({ behavior: "smooth", block: "start" }); t.focus({ preventScroll: true }); } };
      if (state.route.tab === "overview") focus(); else { location.hash = `#/p/${pid}/overview`; setTimeout(focus, 50); }
    };
    return h("a", { class: "btn btn-primary sticky-mobile", href: `#/p/${pid}/overview`, onclick: go }, icon("hand"), "Ver decisão pendente");
  }
  return null;
}

function pendingCount(l) {
  let n = l.openCheckpoint ? 1 : 0;
  for (const s of state.steps.values()) n += s.asks.filter((a) => !a.answered).length;
  return n;
}
function attentionSummary(l) {
  const n = pendingCount(l), blocked = l.project.engine === "blocked";
  if (!n && !blocked) return null;
  const text = [blocked ? "O projeto está bloqueado" : null, n ? `${n} ${n === 1 ? "item precisa" : "itens precisam"} de você` : null].filter(Boolean).join(" e ");
  return h("div", { class: `alert ${blocked ? "alert-danger" : "alert-info"}` }, icon(blocked ? "alert" : "hand"),
    h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: text + "." })),
    h("a", { class: "btn btn-secondary btn-sm", href: `#/p/${state.project.id}/overview` }, "Ver na visão geral"));
}

// "Precisa de você": decisions and questions, above everything else.
function renderAttention(l) {
  const pid = state.project.id;
  const items = [];
  if (l.project.engine === "blocked") {
    items.push(h("div", { class: "alert alert-danger", role: "alert" }, icon("alert"), h("div", { class: "alert-body" },
      h("span", { class: "alert-title", text: "O projeto está bloqueado" }),
      h("span", { class: "small", text: l.project.engine_note || "Um passo falhou." }),
      credentialFix(l.project.engine_note),
      h("span", { class: "small muted", text: CREDENTIAL_ERROR.test(l.project.engine_note || "") ? (canManage() ? "Depois de configurar a credencial, clique em Continuar." : "Depois que a credencial for configurada, um Product Owner ou administrador clica em Continuar.")
        : canManage() ? "Corrija a causa (máquina offline, conflito, comando) e clique em Continuar." : "Um Product Owner ou administrador precisa clicar em Continuar." }))));
  }
  if (l.openCheckpoint) items.push(renderCheckpoint(pid, l.openCheckpoint));
  for (const s of state.steps.values()) for (const ask of s.asks.filter((a) => !a.answered)) items.push(renderAsk(s, ask));
  return items.length ? h("div", { class: "stack" }, ...items) : null;
}

function renderCheckpoint(pid, cp) {
  const title = { confirm: "Sua confirmação", rounds_exhausted: "As rodadas de revisão acabaram: decida", release: "Aprovação da release" }[cp.kind] || "Decisão pendente";
  const who = cp.kind === "release" ? "approver" : "product_owner";
  const allowed = isAdmin() || myRoles().includes(who);
  const c = card({ class: "card-attention", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" },
    h("div", { class: "attention-head" }, icon("hand"), h("h2", { id: "cpTitle", text: title }), h("span", { class: "grow" }), h("span", { class: "badge badge-muted", text: `Decide: ${ROLES[who]}` })),
    h("div", { class: "summary", text: cp.summary }));
  if (!allowed) { c.append(h("p", { class: "small muted", text: `Aguardando ${ROLES[who]} ou um administrador. Você será avisado aqui quando houver novidade.` })); return c; }
  const note = h("textarea", { class: "textarea", rows: 3 });
  const noteField = cp.kind !== "rounds_exhausted" ? field(cp.kind === "release" ? "O que precisa mudar" : "Mudanças pedidas", note, "Obrigatório para rejeitar ou pedir mudanças. Volta ao autor e passa por nova revisão.") : null;
  // The first option is the forward path (primary); the others are secondary.
  const buttons = cp.options.map((o, i) => {
    const b = btn(o.label, () => act(b, async () => {
      await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/decide`, { decision: o.id, note: note.value || undefined });
      await refreshLifecycle();
    }, "Decisão registrada."), { variant: i === 0 ? "primary" : "secondary" });
    return b;
  });
  c.append(noteField, h("div", { class: "btn-group" }, ...buttons));
  return c;
}

function renderAsk(step, ask) {
  const send = (b, answers, allow) => act(b, async () => {
    const s = await api("POST", `/api/projects/${step.projectId}/steps/${step.stepId}/answers`, { askId: ask.askId, answers, allow });
    state.steps.set(s.stepId, s); scheduleRender();
  }, "Resposta enviada.");
  if (ask.kind === "permission") {
    const c = card({ class: "card-attention" }, h("div", { class: "attention-head" }, icon("shield"), h("h2", { text: "Pedido de permissão" })),
      h("p", { class: "small", text: `O passo ${step.type} quer usar uma ferramenta que exige autorização de uma pessoa.` }),
      codeBlock(`${ask.tool}${ask.detail ? " " + ask.detail : ""}`, { copy: false }));
    const allow = btn("Permitir", () => send(allow, {}, true), { variant: "primary", ic: "check" });
    const deny = btn("Negar", () => send(deny, {}, false), { variant: "secondary", ic: "x" });
    c.append(h("div", { class: "btn-group" }, allow, deny));
    return c;
  }
  const answers = {};
  const qs = ask.questions.map((q) => {
    const opts = q.options.map((o) => h("button", { type: "button", class: "option", "aria-pressed": "false", onclick: (e) => {
      answers[q.question] = o.label; free.value = "";
      for (const x of e.currentTarget.parentElement.children) x.setAttribute("aria-pressed", String(x === e.currentTarget));
    } }, icon("circle"), h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: o.label }), o.description ? h("span", { class: "opt-desc", text: o.description }) : null)));
    const free = h("input", { class: "input", oninput: (e) => { answers[q.question] = e.target.value; for (const x of opts) x.setAttribute("aria-pressed", "false"); } });
    return h("div", { class: "question" }, h("h3", { text: q.question }), h("div", { class: "options", role: "group", "aria-label": q.question }, ...opts), field("Ou responda com suas palavras", free));
  });
  const submit = btn("Enviar respostas", () => send(submit, answers), { variant: "primary" });
  return card({ class: "card-attention" }, h("div", { class: "attention-head" }, icon("hand"), h("h2", { text: "O Claude tem perguntas" })),
    h("p", { class: "small muted", text: `Passo ${step.type}. Escolha uma opção ou escreva a resposta.` }), ...qs, h("div", {}, submit));
}

// ── Tab: overview ──
function tabOverview(l) {
  const pid = state.project.id, pr = l.project;
  // What runs right now comes first, also before the lifecycle starts (a diagnostic step).
  const now = nowRunning();
  const queue = queueCard();
  // When the project is blocked for the credential, the blocked notice above already says it.
  const cred = CREDENTIAL_ERROR.test(pr.engine_note || "") ? null : credentialBanner();
  const withNow = (x) => [cred, queue, now, x].filter(Boolean);
  if (pr.engine === "idle") {
    if (!canManage()) return withNow(card({}, empty("sparkle", "O ciclo de vida ainda não começou", "Um Product Owner ou administrador descreve a ideia e inicia a concepção.")));
    const idea = h("textarea", { class: "textarea", rows: 6, required: true, minLength: 10 });
    const presence = h("select", { class: "select" }, h("option", { value: "supervised", text: "Supervisionado" }), h("option", { value: "unattended", text: "Autônomo" }));
    const preset = h("select", { class: "select" }, h("option", { value: "standard", text: "Padrão (corte 80)" }), h("option", { value: "prototype", text: "Protótipo (corte 70)" }), h("option", { value: "premium", text: "Premium (corte 88)" }));
    const submit = btn("Iniciar concepção", null, { variant: "primary", type: "submit", ic: "play" });
    return withNow(h("form", { class: "card stack", onsubmit: async (e) => {
      e.preventDefault();
      await act(submit, async () => { await api("POST", `/api/projects/${pid}/lifecycle/start`, { idea: idea.value, presence: presence.value, preset: preset.value }); await refreshLifecycle(); }, "Concepção iniciada.");
    } }, cardHead("Comece pela ideia"),
      h("p", { class: "muted prose", text: "O Auto Pilot entrevista, escreve o PRD, revisa e pede sua confirmação antes de planejar. Quanto mais claro o problema, melhores as perguntas." }),
      field("Ideia da aplicação", idea, "O problema, quem usa e o que a aplicação precisa fazer."),
      h("div", { class: "form-grid" }, field("Presença", presence, "Supervisionado para nas confirmações; autônomo decide pela recomendação."), field("Nível de qualidade", preset, "Nota mínima para um documento passar na revisão.")),
      h("div", {}, submit)));
  }
  const out = [];
  if (cred) out.push(cred);
  if (queue) out.push(queue);
  if (now) out.push(now);
  // Stage tracks: current phase open, others behind a disclosure.
  const phases = ["conception", "planning"];
  const trackFor = (phase) => {
    const ul = h("ol", { class: "track", "aria-label": PHASES[phase] });
    for (const st of l.stages.filter((x) => x.phase === phase)) {
      const extra = st.kind === "review" && st.round ? ` · rodada ${st.round}` : "";
      ul.append(h("li", {}, badge(st.status, `${st.label}${extra}`, { title: `${STATUS[st.status]}${st.forced ? " (aceito sem passar)" : ""}${st.error ? ": " + st.error : ""}`, current: st.status === "running" || st.status === "waiting" ? "true" : undefined }),
        h("span", { class: "visually-hidden", text: `: ${STATUS[st.status]}` })));
    }
    return ul;
  };
  const current = phases.includes(pr.phase) ? pr.phase : null;
  const stagesCard = card({}, cardHead("Etapas", h("span", { class: "xs muted", text: pr.engine_note || "" })));
  for (const ph of phases) {
    if (!l.stages.some((x) => x.phase === ph)) continue;
    if (ph === current || !current) stagesCard.append(h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: PHASES[ph] }), trackFor(ph)));
    else stagesCard.append(disclosure(`${PHASES[ph]}: ${l.stages.filter((x) => x.phase === ph && x.status === "done").length} de ${l.stages.filter((x) => x.phase === ph).length} etapas feitas`, trackFor(ph)));
  }
  out.push(stagesCard);

  // Documents
  const order = Object.keys(DOCS);
  const docs = l.artifacts.slice().sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind));
  const docsCard = card({ class: "card-flush" }, cardHead("Documentos"));
  if (!docs.length) docsCard.append(h("div", { style: "padding:var(--space-4)" }, empty("file", "Nenhum documento ainda", "O PRD aparece aqui assim que a entrevista terminar.")));
  else {
    const list = h("ul", { class: "list" });
    for (const a of docs) {
      const body = h("div");
      list.append(h("li", { style: "display:block" }, disclosure(h("span", { class: "row grow" }, icon("file"), h("strong", { text: DOCS[a.kind] || a.kind }), h("span", { class: "badge badge-muted", text: `v${a.version}` }), a.title ? h("span", { class: "small muted", text: a.title }) : null),
        body, { onopen: async (box) => {
          if (box.dataset.loaded) return; box.replaceChildren(skeleton(4));
          try { const d = await api("GET", `/api/projects/${pid}/artifacts/${a.kind}/${a.version}`); box.dataset.loaded = "1"; box.replaceChildren(h("div", { class: "summary", style: "max-height:560px", text: d.content })); }
          catch (e) { box.replaceChildren(errorCard(e, () => { box.dataset.loaded = ""; })); }
        } })));
    }
    docsCard.append(list);
  }
  out.push(docsCard);

  // Releases summary + costs side by side
  const grid = h("div", { class: "grid-2" });
  if (l.releases.length) {
    const rows = l.releases.map((r) => h("tr", {}, td("Release", h("strong", { text: `R${r.seq} ${r.title}` })), td("Estado", badge(r.status, REL[r.status] || r.status)),
      td("Versão", r.version ? h("span", { class: "mono", text: r.tag || "v" + r.version }) : "–")));
    grid.append(card({ class: "card-flush" }, cardHead("Releases", h("a", { href: `#/p/${pid}/backlog`, class: "small", text: "Ver backlog" })), table(["Release", "Estado", "Versão"], rows)));
  }
  if (l.costs.length) {
    const total = l.costs.reduce((s, c) => s + Number(c.costUsd), 0);
    const rows = l.costs.map((c) => h("tr", {}, td("Etapa", c.stage), td("Passos", String(c.steps), "num"), td("Custo", `US$ ${Number(c.costUsd).toFixed(2)}`, "num"), td("Tempo", `${Math.round(Number(c.durationMs) / 60000)} min`, "num")));
    grid.append(card({ class: "card-flush" }, cardHead("Custos", h("span", { class: "small num", text: `Total US$ ${total.toFixed(2)}` })),
      table(["Etapa", { label: "Passos", num: true }, { label: "Custo", num: true }, { label: "Tempo", num: true }], rows)));
  }
  if (grid.children.length) out.push(grid);

  const history = l.checkpoints.filter((c) => c.status !== "open");
  if (history.length) {
    const rows = history.map((c) => h("tr", {}, td("Quando", fmtDate(c.decidedAt || c.createdAt)), td("Etapa", c.stage), td("Decisão", c.decision || c.status),
      td("Por", c.byPolicy ? "política (autônomo)" : c.decidedBy || "–"), td("Nota", h("span", { class: "muted", text: c.note || "" }))));
    out.push(disclosure(`Histórico de decisões (${history.length})`, table(["Quando", "Etapa", "Decisão", "Por", "Nota"], rows)));
  }
  return out;
}

// ── Tab: backlog ──
function tabBacklog(l) {
  if (!l.plan.length) return card({}, empty("list", "Ainda não há backlog", "O plano vira releases, marcos e tarefas depois que o PRD e o design forem confirmados."));
  const out = [];
  // Group: release → milestone → tasks
  const groups = [];
  for (const t of l.plan) {
    let g = groups.find((x) => x.r === t.releaseSeq && x.m === t.milestoneSeq);
    if (!g) groups.push(g = { r: t.releaseSeq, m: t.milestoneSeq, head: t, tasks: [] });
    if (t.key) g.tasks.push(t);
  }
  let lastRelease = null;
  for (const g of groups) {
    const t = g.head;
    if (t.releaseSeq !== lastRelease) {
      lastRelease = t.releaseSeq;
      const rel = l.releases.find((r) => r.seq === t.releaseSeq);
      const relHead = h("div", { class: "row-between" }, h("div", {}, h("span", { class: "eyebrow", text: `Release ${t.releaseSeq}` }), h("h2", { text: t.release })),
        h("div", { class: "row" }, badge(t.releaseStatus, REL[t.releaseStatus] || t.releaseStatus), t.version ? h("span", { class: "badge badge-muted mono", text: "v" + t.version }) : null));
      const relBits = [relHead];
      if (t.releaseGoal) relBits.push(h("p", { class: "muted prose small", text: t.releaseGoal }));
      if (rel && rel.deploy) relBits.push(h("p", { class: "small", text: rel.deploy.skipped ? "Sem deploy nesta máquina." : rel.deploy.deployed ? "Deploy no ar." : rel.deploy.rolledBack ? "Deploy falhou e foi revertido." : "Deploy falhou." }));
      if (rel && rel.review) relBits.push(disclosure("Revisão da release", h("div", { class: "summary", text: rel.review })));
      out.push(h("div", { class: "stack-sm" }, ...relBits));
    }
    const done = g.tasks.filter((x) => x.status === "done").length;
    const pct = g.tasks.length ? Math.round((done / g.tasks.length) * 100) : 0;
    const ms = t.milestoneStatus;
    const rows = g.tasks.map((x) => h("tr", {},
      td("Tarefa", h("span", { class: "mono", text: x.key })),
      td("Título", h("span", {}, x.kind === "fix" ? h("span", { class: "badge badge-warning", style: "margin-right:var(--space-2)" }, icon("refresh"), "correção") : null, x.title)),
      td("Estado", badge(x.status, TASK[x.status] || x.status, { title: x.blockedReason || undefined })),
      td("Estimativa", h("span", { class: "muted", text: `${x.class} · ${x.estimate || "–"}` })),
      td("Depende de / commit", h("span", { class: "muted mono xs", text: (x.dependsOn || []).length ? x.dependsOn.join(", ") : x.commit ? x.commit.slice(0, 10) : "–" }))));
    out.push(card({ class: "card-flush" },
      h("div", { class: "card-head" }, h("div", { class: "stack-sm", style: "gap:var(--space-1)" },
        h("h3", { text: `${t.label || "M" + t.releaseSeq + "." + t.milestoneSeq} · ${t.milestone}` }),
        t.exitCheck ? h("span", { class: "xs muted", text: `Critério de saída: ${t.exitCheck}` }) : null),
        h("div", { class: "row" }, ms ? badge(ms, MS[ms] || ms) : null, t.fixRound ? h("span", { class: "badge badge-warning", text: `${t.fixRound} rodada(s) de correção` }) : null,
          t.forced ? h("span", { class: "badge badge-warning", text: "aceito sem passar" }) : null)),
      g.tasks.length ? h("div", { style: "padding:var(--space-2) var(--space-4)" }, h("div", { class: "row-between xs muted" }, h("span", { text: `${done} de ${g.tasks.length} tarefas feitas` }), h("span", { class: "num", text: `${pct}%` })),
        h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": "Progresso do marco" }, h("span", { style: `width:${pct}%` }))) : null,
      g.tasks.length ? table(["Tarefa", "Título", "Estado", "Classe · estimativa", "Depende de / commit"], rows) : h("p", { class: "small muted", style: "padding:var(--space-3) var(--space-4)", text: "Sem tarefas neste marco." })));
  }
  return out;
}

// ── Tab: quality ──
function scoreCell(overall, cutoff, passed) {
  return h("span", { class: "row" }, h("strong", { class: "num", text: String(overall) }), h("span", { class: "muted small num", text: `/ corte ${cutoff}` }),
    passed ? badge("passed", "passou") : badge("notpassed", "não passou"));
}
function tabQuality(l) {
  const pid = state.project.id;
  if (!l.reviews.length && !l.gates.length) return card({}, empty("gauge", "Nenhuma revisão ainda", "Cada documento e cada marco passam por uma revisão pontuada. As notas aparecem aqui."));
  const out = [];
  if (l.reviews.length) {
    const rows = l.reviews.slice().reverse().map((r) => {
      const body = h("div");
      const more = r.findingCount ? disclosure(`${r.findingCount} achado(s)`, body, { onopen: async (box) => {
        if (box.dataset.loaded) return; box.replaceChildren(skeleton(3));
        try {
          const d = await api("GET", `/api/projects/${pid}/reviews/${r.target}/${r.round}`); box.dataset.loaded = "1";
          const sevOrder = ["critical", "high", "medium", "low"];
          const fs = d.findings.slice().sort((a, b) => sevOrder.indexOf(a.severity) - sevOrder.indexOf(b.severity));
          box.replaceChildren(...(fs.length ? fs.map((f) => h("div", { class: "stack-sm", style: "gap:var(--space-1)" },
            h("div", { class: "row" }, h("span", { class: `badge badge-${{ critical: "danger", high: "danger", medium: "warning", low: "muted" }[f.severity] || "muted"}` }, icon(f.severity === "low" ? "info" : "alert"), SEVERITY[f.severity] || f.severity),
              h("span", { class: "badge badge-muted", text: f.dimension }), h("strong", { class: "small", text: f.title })),
            h("p", { class: "small prose", text: f.detail }), f.suggestion ? h("p", { class: "small muted prose", text: `Sugestão: ${f.suggestion}` }) : null,
            h("span", { class: "xs muted mono", text: `${f.id} · ${f.artifact} ${f.section || ""}` }))) : [h("p", { class: "small muted", text: "Nenhum achado." })]));
        } catch (e) { box.replaceChildren(errorCard(e, () => { box.dataset.loaded = ""; })); }
      } }) : h("span", { class: "small muted", text: "Sem achados" });
      return h("tr", {}, td("Revisão", h("strong", { text: `${r.target} · rodada ${r.round}` })), td("Nota", scoreCell(r.overall, r.cutoff, r.passed)),
        td("Motivos", h("span", { class: "small muted", text: (r.reasons || []).join("; ") || "–" })), td("", more));
    });
    out.push(card({ class: "card-flush" }, cardHead("Revisões de documentos"), table(["Revisão", "Nota", "Motivos", "Achados"], rows)));
  }
  if (l.gates.length) {
    const rows = l.gates.slice().reverse().map((g) => h("tr", {}, td("Marco", h("strong", { text: `${g.label} · rodada ${g.round}` })), td("Nota", scoreCell(g.overall, g.cutoff, g.passed)),
      td("Piso", g.hardFloor ? (g.hardFloor.ok === false ? badge("failed", "não cumprido") : badge("done", "cumprido")) : "–"),
      td("Motivos", h("span", { class: "small muted", text: (g.reasons || []).join("; ") || "–" }))));
    out.push(card({ class: "card-flush" }, cardHead("Gates de QA"), table(["Marco", "Nota", "Piso", "Motivos"], rows)));
  }
  return out;
}

// ── Tab: issues ──
function tabIssues(l) {
  const pid = state.project.id;
  const out = [];
  const head = h("div", { class: "row-between" }, h("p", { class: "muted small prose", text: "Bugs, melhorias e mudanças de escopo. O servidor propõe a classe de serviço; o Product Owner pode mudar ou rejeitar." }),
    canManage() && l.issues.some((i) => i.status === "open" && i.class !== "change")
      ? (() => { const b = btn("Abrir release de manutenção", () => act(b, async () => { await api("POST", `/api/projects/${pid}/maintenance`); await refreshLifecycle(); }, "Release de manutenção aberta."), { variant: "secondary", ic: "tag" }); return b; })() : null);
  out.push(head);
  if (l.project.engine !== "idle" && canReport()) {
    const title = h("input", { class: "input", required: true });
    const kind = h("select", { class: "select" }, h("option", { value: "bug", text: "Bug" }), h("option", { value: "improvement", text: "Melhoria" }), h("option", { value: "change", text: "Mudança de escopo" }));
    const sev = h("select", { class: "select" }, h("option", { value: "", text: "Não sei" }), ...Object.entries(SEVERITY).map(([v, t]) => h("option", { value: v, text: t[0].toUpperCase() + t.slice(1) })));
    const desc = h("textarea", { class: "textarea", rows: 4 });
    const submit = btn("Abrir issue", null, { variant: "primary", type: "submit" });
    const form = h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      await act(submit, async () => {
        const i = await api("POST", `/api/projects/${pid}/issues`, { title: title.value, description: desc.value, kind: kind.value, ...(sev.value ? { severity: sev.value } : {}) });
        toast(`${i.key} aberta como ${CLASS[i.class]}.`); await refreshLifecycle();
      });
    } }, field("Título", title), h("div", { class: "form-grid" }, field("Tipo", kind), field("Gravidade", sev, "Crítica ou alta vira hotfix.")),
      field("Descrição", desc, "O que acontece, como reproduzir e o que se espera."), h("div", {}, submit));
    out.push(disclosure(h("span", { class: "row" }, icon("plus"), "Nova issue"), form));
  }
  if (!l.issues.length) { out.push(card({}, empty("bug", "Nenhuma issue", l.project.engine === "idle" ? "Issues ficam disponíveis depois que o ciclo de vida começa." : "Quando alguém relatar um problema ou pedir uma mudança, ele aparece aqui."))); return out; }
  const rows = l.issues.map((i) => {
    const actions = h("div", { class: "row" });
    if (canManage() && i.status === "open") {
      const sel = h("select", { class: "select", "aria-label": `Classe de ${i.key}`, style: "min-width:200px" }, ...Object.entries(CLASS).map(([v, t]) => h("option", { value: v, text: t, selected: v === i.class })));
      sel.addEventListener("change", () => act(null, async () => { await api("PATCH", `/api/projects/${pid}/issues/${i.id}`, { class: sel.value }); await refreshLifecycle(); }, `${i.key} reclassificada.`));
      const rej = btn("Rejeitar", async () => {
        if (!(await confirmDialog({ title: `Rejeitar ${i.key}?`, text: "A issue sai da fila e não entra em nenhuma release. Quem abriu continua vendo o registro.", ok: "Rejeitar issue" }))) return;
        await act(rej, async () => { await api("PATCH", `/api/projects/${pid}/issues/${i.id}`, { reject: true }); await refreshLifecycle(); }, `${i.key} rejeitada.`);
      }, { variant: "ghost", size: "sm" });
      actions.append(sel, rej);
    }
    return h("tr", {}, td("Issue", h("span", { class: "mono", text: i.key })),
      td("Título", h("div", {}, h("div", { text: i.title }), i.description ? h("div", { class: "xs muted", text: i.description.slice(0, 140) + (i.description.length > 140 ? "…" : "") }) : null)),
      td("Tipo", h("span", { class: "small muted", text: `${{ bug: "bug", improvement: "melhoria", change: "mudança" }[i.kind] || i.kind}${i.severity ? " · " + SEVERITY[i.severity] : ""}` })),
      td("Classe", h("span", { class: `badge ${i.class === "expedite" ? "badge-danger" : "badge-muted"}`, text: i.class })),
      td("Estado", h("div", { class: "row" }, badge(i.status, ISSUE[i.status] || i.status), i.taskKey ? h("span", { class: "mono xs muted", text: i.taskKey }) : null, i.releaseSeq ? h("span", { class: "mono xs muted", text: "R" + i.releaseSeq }) : null)),
      td("", actions));
  });
  out.push(card({ class: "card-flush" }, table(["Issue", "Título", "Tipo", "Classe", "Estado", ""], rows)));
  return out;
}

// ── Live console ──
// A step's log as it happens: what Claude says, each tool it calls, and what
// commands print on the machine, appended line by line without redrawing the page.
const ACTIVE = new Set(["dispatched", "running", "waiting"]);
const isActive = (s) => ACTIVE.has(s.state);
/** Waiting to start: its machine is away, or this server has no free place yet. */
const inQueue = (s) => s.state === "queued" || (s.state === "dispatched" && !!(s.live && s.live.line));
const STUCK_MS = 5 * 60 * 1000;
const STEP_TYPE = { echo: "Teste de conexão", write_prd: "Escrever PRD", interview: "Entrevista", write_artifact: "Escrever documento", review_artifact: "Revisar documento", write_plan: "Escrever plano", implement_task: "Implementar tarefa", qa_gate: "Gate de qualidade", release_review: "Revisão da release", finalize_release: "Publicar release", deploy_release: "Deploy" };
const stepLabel = (s) => STEP_TYPE[s.type] || s.type;
const elapsed = (from, to) => {
  const sec = Math.max(0, Math.round(((to ? new Date(to) : new Date()) - new Date(from)) / 1000));
  return sec < 60 ? `${sec} s` : sec < 3600 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min`;
};

function consoleLine(e) {
  switch (e.kind) {
    case "stdout": case "stderr": return null; // joined into the output block
    case "tool_use": {
      const i = e.text.indexOf(": ");
      return h("div", { class: "cl cl-tool" }, h("span", { class: "cl-tool-name", text: i > 0 ? e.text.slice(0, i) : e.text }), i > 0 ? h("span", { class: "cl-tool-arg", text: e.text.slice(i + 2) }) : null);
    }
    case "tool_result": return h("div", { class: `cl cl-result${/^falhou/.test(e.text) ? " cl-fail" : ""}`, text: e.text });
    case "assistant_text": return h("div", { class: "cl cl-say", text: e.text });
    case "log": return h("div", { class: `cl cl-log${/fail|error|denied|erro|falhou|recusad/i.test(e.text) ? " cl-fail" : ""}`, text: e.text });
    default: return h("div", { class: "cl cl-status", text: e.text });
  }
}
function appendToConsole(box, e) {
  if (e.kind === "stdout" || e.kind === "stderr") {
    let out = box.lastElementChild;
    if (!out || !out.classList.contains("cl-out")) { out = h("pre", { class: "cl cl-out" }); box.append(out); }
    const last = out.lastElementChild;
    if (last && last.dataset.kind === e.kind) last.append(e.text);
    else out.append(h("span", { "data-kind": e.kind, class: e.kind === "stderr" ? "cl-err" : null, text: e.text }));
  } else {
    const line = consoleLine(e);
    if (line) box.append(line);
  }
  box.dataset.seq = String(e.seq);
}
const nearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 48;
/** The console of one step. `tail`: only the last N events (the overview's summary). */
function liveConsole(s, { tail, tall } = {}) {
  const box = h("div", { class: `console${tall ? " console-tall" : ""}`, role: "log", "aria-live": "off", "aria-label": `Execução de ${stepLabel(s)}`, "data-console": s.stepId, tabindex: "0" });
  const events = tail ? s.events.slice(-tail) : s.events;
  for (const e of events) appendToConsole(box, e);
  if (!s.events.length) box.append(h("div", { class: "cl cl-status", text: isActive(s) ? "Esperando a máquina começar…" : "Sem registro." }));
  // Opens at the end; keeps following new lines while the reader stays at the end.
  box.dataset.follow = "1";
  box.addEventListener("scroll", () => { box.dataset.follow = nearBottom(box) ? "1" : "0"; });
  requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  return box;
}
/** A new line from the server: into the step and into every console showing it. */
function onStepEvent(stepId, e) {
  const s = state.steps.get(stepId);
  if (!s || s.events.some((x) => x.seq === e.seq)) return;
  s.events.push(e);
  s.events.sort((a, b) => a.seq - b.seq);
  for (const box of document.querySelectorAll(`[data-console="${stepId}"]`)) {
    if (Number(box.dataset.seq || -1) > e.seq) continue;
    const placeholder = box.querySelector(".cl-status:only-child");
    if (placeholder && placeholder.textContent.startsWith("Esperando")) placeholder.remove();
    appendToConsole(box, e);
    if (box.dataset.follow === "1") box.scrollTop = box.scrollHeight;
  }
  for (const el of document.querySelectorAll(`[data-last="${stepId}"]`)) el.textContent = lastAction(s);
}
/** What the step is doing now, in one line. */
function lastAction(s) {
  for (let i = s.events.length - 1; i >= 0; i--) {
    const e = s.events[i];
    if (e.kind === "tool_use") return e.text;
    if (e.kind === "assistant_text") return e.text.split("\n")[0].slice(0, 160);
    if (e.kind === "status") return e.text;
  }
  return "Começando…";
}
const RETRYABLE = new Set(["failed", "cancelled", "timed_out"]);
// "Rodar de novo": a step sent by hand runs again; a lifecycle step resumes its blocked stage.
function retryButton(s) {
  if (!canRunSteps() || !RETRYABLE.has(s.state)) return null;
  if (s.stage) {
    const l = state.lifecycle;
    if (!canManage() || !l || l.project.engine !== "blocked") return null;
    // Only the latest step of the stage: older ones were already superseded.
    const newer = [...state.steps.values()].some((x) => x.stage === s.stage && new Date(x.createdAt) > new Date(s.createdAt));
    if (newer) return null;
  }
  const b = btn("Rodar de novo", async () => {
    await act(b, async () => {
      const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/retry`);
      if (r.stepId) { state.steps.set(r.stepId, r); state.openSteps.set(r.stepId, true); scheduleRender(); }
      else await refreshLifecycle();
    }, s.stage ? "Etapa retomada." : "Passo enviado de novo.");
  }, { size: "sm", variant: "secondary", ic: "refresh" });
  return b;
}
/** "Sem atividade há N min" on a running step whose log stopped moving (filled by the ticker). */
const IDLE_MS = 10 * 60 * 1000;
function idleWarning(s) {
  const el = h("p", { class: "small idle-warn", "data-idle": s.stepId, role: "status", hidden: true });
  updateIdle(el);
  return el;
}
function updateIdle(el) {
  const s = state.steps.get(el.dataset.idle);
  if (!s || s.state !== "dispatched") { el.hidden = true; return; }
  const last = s.events.length ? s.events[s.events.length - 1].at : s.createdAt;
  const idle = Date.now() - new Date(last);
  el.hidden = idle < IDLE_MS;
  if (!el.hidden) el.replaceChildren(icon("alert", "icon-sm"), ` Sem atividade há ${elapsed(last)}. O comando pode estar travado: espere ou use Parar.`);
}
function stopButton(s) {
  if (!canRunSteps() || !(isActive(s) || s.state === "queued")) return null;
  const b = btn("Parar", async () => {
    if (!(await confirmDialog({ title: "Parar este passo?", text: `${stepLabel(s)} será cancelado na máquina. O comando em andamento é interrompido.`, ok: "Parar" }))) return;
    await act(b, () => api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/cancel`), "Pedido de parada enviado.");
  }, { size: "sm", variant: "secondary", ic: "x" });
  return b;
}
// ── Queue ──
// Why a step has not started, in words, and whether the person needs to look at the agent at all.
function waitReason(s) {
  const host = (s.machine && s.machine.hostname) || "atribuída";
  const live = s.live || {};
  if (s.machine && s.machine.revoked) return { tone: "danger", agent: false, text: `A máquina ${host} foi revogada. Mova o passo para outra máquina do projeto ou cancele.` };
  if (live.line) return { tone: "info", agent: false, text: `Esperando vaga no servidor: ${live.line.running} de ${live.line.capacity} passos rodando agora; este é o ${live.line.position}º da fila. Nada a fazer na máquina: ele começa sozinho.` };
  if (s.state === "queued" && !live.machineOnline) {
    const since = live.machineOfflineSince || (s.machine && s.machine.lastSeen);
    return { tone: "warning", agent: true, text: `A máquina ${host} está offline${since ? ` desde ${fmtDate(since)}` : ""}. O passo começa assim que ela voltar. Confira se o agente está rodando nela (autopilot-agent status) ou mova o passo para outra máquina.` };
  }
  return { tone: "info", agent: false, text: "Começando…" };
}
let machinesCache = null;
function projectMachines(pid) {
  if (!machinesCache || machinesCache.pid !== pid || Date.now() - machinesCache.at > 15000)
    machinesCache = { pid, at: Date.now(), list: api("GET", `/api/projects/${pid}/machines`).catch(() => []) };
  return machinesCache.list;
}
function queueActions(s) {
  if (!canRunSteps()) return null;
  const row = h("div", { class: "row" });
  const prio = btn("Priorizar", () => act(prio, async () => {
    const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/prioritize`);
    state.steps.set(r.stepId, r); scheduleRender();
  }, "Passo movido para o início da fila."), { size: "sm", variant: "secondary", ic: "play" });
  row.append(prio);
  if (s.state === "queued") {
    const sel = h("select", { class: "select select-sm", "aria-label": "Mover para a máquina" }, h("option", { value: "", text: "Mover para…" }));
    sel.disabled = true;
    projectMachines(s.projectId).then((ms) => {
      for (const m of ms.filter((x) => x.id !== s.machineId)) sel.append(h("option", { value: m.id, text: `${m.hostname}${m.online ? " (online)" : " (offline)"}` }));
      sel.disabled = sel.options.length <= 1;
      if (sel.disabled) sel.title = "Não há outra máquina atribuída a este projeto";
    });
    sel.addEventListener("change", async () => {
      if (!sel.value) return;
      const target = sel.options[sel.selectedIndex].text;
      const ok = await confirmDialog({ title: "Mover o passo de máquina?", text: `${stepLabel(s)} vai rodar em ${target}. Os arquivos do projeto naquela máquina precisam estar em dia (o workspace de cada máquina é dela).`, ok: "Mover" });
      if (!ok) { sel.value = ""; return; }
      await act(sel, async () => {
        const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/reassign`, { machineId: sel.value });
        state.steps.set(r.stepId, r); scheduleRender();
      }, "Passo movido.");
    });
    row.append(sel);
  }
  row.append(stopButton(s) || "");
  return row;
}
// The overview card: steps that have not started yet, why, for how long, and what can be done from here.
function queueCard() {
  const waiting = [...state.steps.values()].filter(inQueue).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  if (!waiting.length) return null;
  const stuck = waiting.some((s) => Date.now() - new Date(s.createdAt) > STUCK_MS);
  const c = card({ class: `queue${stuck ? " queue-stuck" : ""}` }, cardHead(h("h2", { class: "row" }, icon("clock"), `Na fila (${waiting.length})`),
    stuck ? h("span", { class: "badge badge-warning", text: "parado há mais de 5 min" }) : null));
  const list = h("ul", { class: "list" });
  for (const s of waiting.slice(0, 10)) {
    const why = waitReason(s);
    const old = Date.now() - new Date(s.createdAt) > STUCK_MS;
    list.append(h("li", { class: "stack-sm", style: "display:block;padding:var(--space-3) 0" },
      h("div", { class: "row" }, badge(s.state === "queued" ? "queued" : "pending", s.state === "queued" ? "na fila da máquina" : "na fila do servidor"),
        h("strong", { text: stepLabel(s) }), h("span", { class: `xs ${old ? "text-warning" : "muted"}`, "data-since": s.createdAt, text: `há ${elapsed(s.createdAt)}` })),
      h("p", { class: `small wait-why wait-${why.tone}`, text: why.text }),
      queueActions(s)));
  }
  c.append(list);
  return c;
}

// The overview card: what runs right now, with the end of its console.
function nowRunning() {
  const active = [...state.steps.values()].filter((s) => isActive(s) && !inQueue(s)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (!active.length) return null;
  const pid = state.project.id;
  const c = card({ class: "now" }, cardHead(h("h2", { class: "row" }, h("span", { class: "pulse", "aria-hidden": "true" }), "Executando agora"),
    h("a", { class: "btn btn-secondary btn-sm", href: `#/p/${pid}/activity` }, "Ver tudo em Atividade")));
  for (const s of active.slice(0, 3)) {
    c.append(h("div", { class: "stack-sm" },
      h("div", { class: "row" }, badge(s.state, STEP_STATE[s.state] || s.state), h("strong", { text: stepLabel(s) }),
        h("span", { class: "xs muted", "data-since": s.createdAt, text: `há ${elapsed(s.createdAt)}` }), h("span", { class: "grow" }), stopButton(s)),
      h("p", { class: "small muted now-last", "data-last": s.stepId, text: s.state === "waiting" ? "Esperando sua resposta em Precisa de você. O tempo do passo está parado." : lastAction(s) }),
      idleWarning(s),
      liveConsole(s, { tail: 200 })));
  }
  return c;
}
setInterval(() => {
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = `há ${elapsed(el.dataset.since)}`;
  for (const el of document.querySelectorAll("[data-idle]")) updateIdle(el);
}, 1000);

// ── Tab: activity ──
function tabActivity() {
  const steps = [...state.steps.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (!steps.length) return card({}, empty("activity", "Nenhum passo executado", "Cada passo que uma máquina executa (entrevista, documento, tarefa, gate) aparece aqui com o log."));
  const list = h("ul", { class: "list" });
  for (const s of steps.slice(0, 100)) {
    const out = s.output !== undefined ? (s.output && s.output.prd_markdown ? s.output.prd_markdown : JSON.stringify(s.output, null, 2)) : "";
    const details = [];
    const errTitle = { timed_out: "O passo esgotou o tempo", cancelled: "O passo foi cancelado" }[s.state] || "O passo falhou";
    if (s.error) details.push(h("div", { class: `alert ${s.state === "failed" ? "alert-danger" : "alert-warning"}` }, icon("alert"), h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: errTitle }), h("span", { class: "small mono", style: "white-space:pre-wrap;word-break:break-word", text: s.error }), credentialFix(s.error))));
    if (inQueue(s)) { const why = waitReason(s); details.push(h("div", { class: "stack-sm" }, h("p", { class: `small wait-why wait-${why.tone}`, text: why.text }), queueActions(s))); }
    details.push(h("div", { class: "stack-sm" }, h("div", { class: "row" }, h("span", { class: "eyebrow grow", text: isActive(s) ? "Ao vivo" : "Execução" }), inQueue(s) ? null : stopButton(s), retryButton(s)),
      idleWarning(s), liveConsole(s, { tall: true })));
    if (out) details.push(h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: "Saída" }), codeBlock(out)));
    const tr = trafficBlock(s.traffic || (s.live && s.live.traffic));
    if (tr) details.push(tr);
    const took = isActive(s) || s.state === "queued" ? h("span", { class: "xs muted", "data-since": s.createdAt, text: `há ${elapsed(s.createdAt)}` }) : s.finishedAt ? h("span", { class: "xs muted", text: `levou ${elapsed(s.createdAt, s.finishedAt)}` }) : null;
    const summary = h("span", { class: "row grow" }, inQueue(s) && s.state !== "queued" ? badge("queued", "na fila do servidor") : badge(s.state, STEP_STATE[s.state] || s.state), h("strong", { class: "small", text: stepLabel(s) }),
      h("span", { class: "xs muted", text: fmtDate(s.createdAt) }), took, s.attempt > 1 ? h("span", { class: "badge badge-muted", text: `tentativa ${s.attempt}` }) : null);
    // Running steps open by themselves; what the reader opens or closes stays so across live updates.
    const open = state.openSteps.has(s.stepId) ? state.openSteps.get(s.stepId) : isActive(s) || s.state === "queued";
    const d = disclosure(summary, details, { open });
    d.addEventListener("toggle", () => state.openSteps.set(s.stepId, d.open));
    list.append(h("li", { style: "display:block" }, d));
  }
  return card({ class: "card-flush" }, cardHead("Passos recentes", h("span", { class: "xs muted", text: `${steps.length} no total` })), list);
}

// What the step's calls to its machine cost on the tunnel: total, and per operation in a table.
const OP_LABEL = { exec: "Comandos", read_file: "Leituras", write_file: "Gravações", edit_file: "Edições", grep: "Buscas (grep)", glob: "Listagens (glob)", job_output: "Saída em segundo plano", job_kill: "Parar comando", workspace: "Workspace", stat: "Stat", mkdir: "Criar pasta", remove: "Remover", deploy: "Deploy" };
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0).replace(".", ",")} KB`;
  return `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}
function fmtMs(ms) { return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1).replace(".", ",")} s` : `${Math.round(ms / 60_000)} min`; }
function trafficBlock(t) {
  if (!t || !t.calls) return null;
  const line = `${t.calls} chamada${t.calls === 1 ? "" : "s"} · ${fmtBytes(t.sent)} enviados · ${fmtBytes(t.received)} recebidos · ${fmtMs(t.ms)} esperando a máquina` +
    (t.saved ? ` · ${fmtBytes(t.saved)} poupados` : "") + (t.compressed ? " · túnel comprimido (valores antes da compressão)" : "");
  const rows = Object.entries(t.ops || {}).map(([op, o]) => h("tr", {}, td("Operação", OP_LABEL[op] || op), td("Chamadas", String(o.calls), "num"),
    td("Enviados", fmtBytes(o.sent), "num"), td("Recebidos", fmtBytes(o.received), "num"), td("Poupados", o.saved ? fmtBytes(o.saved) : "–", "num"), td("Espera", fmtMs(o.ms), "num")));
  return h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: "Tráfego com a máquina" }), h("p", { class: "small muted", text: line }),
    disclosure(h("span", { class: "small", text: "Por operação" }), table(["Operação", { label: "Chamadas", num: true }, { label: "Enviados", num: true }, { label: "Recebidos", num: true }, { label: "Poupados", num: true }, { label: "Espera", num: true }], rows)));
}

// ── Tab: settings ──
function tabSettings(l) {
  const pid = state.project.id, pr = l.project;
  if (!canManage()) return card({}, empty("settings", "Configurações restritas", "Só o Product Owner e administradores mudam papéis e a construção deste projeto."));
  const out = [];
  // Roles
  const rolesCard = card({ class: "card-flush" }, cardHead("Papéis no projeto"), h("div", { style: "padding:var(--space-4)" }, skeleton(3)));
  out.push(rolesCard);
  (async () => {
    try {
      const people = await api("GET", `/api/projects/${pid}/members`);
      const rows = people.map((u) => {
        const boxes = Object.entries(ROLES).map(([role, label]) => h("label", { class: "check" }, h("input", { type: "checkbox", value: role, checked: u.roles.includes(role) }), label));
        for (const b of boxes) b.querySelector("input").addEventListener("change", () => act(null, async () => {
          const roles = boxes.map((x) => x.querySelector("input")).filter((c) => c.checked).map((c) => c.value);
          await api("PUT", `/api/projects/${pid}/members/${u.id}`, { roles });
        }, `Papéis de ${u.name} salvos.`));
        return h("tr", {}, td("Pessoa", h("div", { class: "row" }, h("span", { class: "avatar", "aria-hidden": "true", text: initials(u.name) }), u.name)), td("Papéis", h("div", { class: "row" }, ...boxes)));
      });
      rolesCard.lastChild.replaceWith(rows.length ? table(["Pessoa", "Papéis"], rows) : h("p", { class: "small muted", style: "padding:var(--space-4)", text: "Ninguém tem papel neste projeto ainda." }));
    } catch (e) { rolesCard.lastChild.replaceWith(h("div", { style: "padding:var(--space-4)" }, errorCard(e, () => renderProject(true)))); }
  })();

  // Add a person by e-mail: roles at once if they have an account, otherwise an invite link.
  const email = h("input", { class: "input", type: "email", required: true, autocomplete: "off" });
  const role = h("select", { class: "select" }, ...Object.entries(ROLES).map(([value, text]) => h("option", { value, text, selected: value === "developer" })));
  const inviteOut = h("div");
  const add = btn("Adicionar", null, { variant: "primary", type: "submit", ic: "mail" });
  const addForm = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    await act(add, async () => {
      const r = await api("POST", `/api/projects/${pid}/invites`, { email: email.value, roles: [role.value] });
      if (r.added) { toast(`${email.value} entrou no projeto.`); renderProject(true); return; }
      inviteOut.replaceChildren(h("p", { class: "small", text: `${email.value} ainda não tem conta. Envie este link: vale 7 dias, uma vez, e só para esse e-mail.` }), codeBlock(r.inviteUrl));
      addForm.reset();
    });
  } }, cardHead("Adicionar pessoa ao projeto"), h("div", { class: "form-grid" }, field("E-mail", email), field("Papel", role)), h("div", {}, add), inviteOut);
  out.push(addForm);

  // Construction
  const st = pr.settings || {};
  const par = h("input", { class: "input input-num", type: "number", min: 1, max: 6, value: st.parallel || 2 });
  const build = h("input", { class: "input mono", placeholder: "pnpm build", value: (st.commands && st.commands.build) || "" });
  const test = h("input", { class: "input mono", placeholder: "pnpm test", value: (st.commands && st.commands.test) || "" });
  const deploy = h("input", { type: "checkbox", checked: !!(st.deploy && st.deploy.enabled) });
  const save = btn("Salvar construção", null, { variant: "primary", type: "submit" });
  out.push(h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    await act(save, async () => { await api("PATCH", `/api/projects/${pid}/settings`, { parallel: Number(par.value), commands: { build: build.value, test: test.value }, deploy: { enabled: deploy.checked } }); await refreshLifecycle(); }, "Configuração salva.");
  } }, cardHead("Construção"),
    h("div", { class: "form-grid" }, field("Tarefas ao mesmo tempo", par, "De 1 a 6."), field("Comando de build", build, "Vazio: o gate descobre sozinho."), field("Comando de testes", test)),
    h("label", { class: "check" }, deploy, "Fazer deploy depois de cada release aprovada"),
    h("p", { class: "small muted", text: "O comando de deploy fica só na máquina, nunca no servidor:" }),
    codeBlock(`autopilot-agent deploy ${state.project.key} --command "..." --health <url> --rollback "..."`),
    h("div", {}, save)));

  // Diagnostic: ad-hoc step
  const type = h("select", { class: "select" }, h("option", { value: "echo", text: "echo (teste de conexão)" }), h("option", { value: "write_prd", text: "write_prd" }));
  const desc = h("textarea", { class: "textarea", rows: 3 });
  const send = btn("Enviar passo", null, { variant: "secondary", type: "submit" });
  out.push(disclosure("Diagnóstico: enviar um passo avulso", h("form", { class: "stack", onsubmit: async (e) => {
    e.preventDefault();
    await act(send, async () => { const s = await api("POST", `/api/projects/${pid}/steps`, { type: type.value, input: { description: desc.value } }); state.steps.set(s.stepId, s); }, "Passo enviado. Acompanhe em Atividade.");
  } }, h("p", { class: "small muted", text: "Útil para testar se a máquina atribuída responde. Não altera o ciclo de vida." }),
    h("div", { class: "form-grid" }, field("Tipo", type)), field("Entrada", desc), h("div", {}, send))));
  return out;
}

// ── Real time ──
function setLive(on) {
  $("liveDot").dataset.state = on ? "on" : "off";
  $("liveText").textContent = on ? "Tempo real" : "Reconectando";
  $("liveDot").title = on ? "Atualizações chegam sozinhas" : "Sem conexão em tempo real; tentando de novo";
}
function connectWs() {
  if (state.ws) { state.ws.onclose = null; state.ws.close(); }
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/v1/ui`);
  ws.onopen = () => setLive(true);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "step" && state.project && m.data.projectId === state.project.id) {
      const before = state.steps.get(m.data.stepId);
      state.steps.set(m.data.stepId, m.data);
      if (m.data.asks.some((a) => !a.answered) && !(before && before.asks.some((a) => !a.answered))) announce("Nova pergunta aguardando você.");
      scheduleRender();
    }
    if (m.type === "step_event" && state.project && m.projectId === state.project.id) onStepEvent(m.stepId, m.event);
    if (m.type === "lifecycle" && state.project && m.projectId === state.project.id) refreshLifecycle();
  };
  ws.onclose = () => { setLive(false); setTimeout(() => state.me && connectWs(), 2000); };
  state.ws = ws;
}

// ── Shell events ──
function closeMenu() { $("sidenav").dataset.open = "false"; $("menuBtn").setAttribute("aria-expanded", "false"); }
$("menuBtn").addEventListener("click", () => {
  const open = $("sidenav").dataset.open !== "true";
  $("sidenav").dataset.open = String(open); $("menuBtn").setAttribute("aria-expanded", String(open));
  if (open) $("sidenav").querySelector("a").focus();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("sidenav").dataset.open === "true") { closeMenu(); $("menuBtn").focus(); } });
$("logoutBtn").addEventListener("click", async () => { try { await api("POST", "/api/auth/logout", {}); } catch {} location.reload(); });
$("ssoForm").addEventListener("submit", () => { $("ssoButton").setAttribute("aria-busy", "true"); });

if (loginError) {
  $("loginErrorText").textContent = loginError; $("loginError").hidden = false;
  history.replaceState(null, "", "/" + (invite ? `?invite=${encodeURIComponent(invite)}` : ""));
}
boot();
