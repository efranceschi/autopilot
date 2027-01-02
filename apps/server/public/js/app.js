"use strict";
/* Auto Pilot web UI. No build step: plain DOM, styles from css/tokens.css + css/ui.css. */

/** The version this page was loaded with ("?v=…"), for the files loaded later. */
const ASSET_VERSION = document.currentScript ? new URL(document.currentScript.src).search : "";

// ── Labels ──
const STATUS = { pending: _t("a fazer"), running: _t("em andamento"), waiting: _t("aguardando você"), done: _t("feito"), skipped: _t("não se aplica"), failed: _t("falhou") };
const PHASES = { conception: _t("Concepção"), planning: _t("Planejamento"), construction: _t("Construção"), quality: _t("Qualidade"), stable: _t("Estável") };
const ENGINE = { idle: _t("não iniciado"), running: _t("trabalhando"), waiting: _t("aguardando decisão"), blocked: _t("bloqueado"), done: _t("concluído") };
const TASK = { todo: _t("a fazer"), doing: _t("em andamento"), review: _t("em revisão"), done: _t("feita"), blocked: _t("bloqueada"), skipped: _t("pulada") };
const MS = { planned: _t("planejado"), active: _t("em construção"), qa: _t("no gate"), closed: _t("fechado") };
const REL = { planned: _t("planejada"), building: _t("em construção"), reviewing: _t("em revisão"), awaiting_approval: _t("aguardando aprovação"), finalizing: _t("publicando"), released: _t("publicada") };
const CLASS = { expedite: "expedite (hotfix)", current: _t("current (marco atual)"), standard: _t("standard (manutenção)"), intangible: _t("intangible (polimento)"), change: _t("change (mudança de escopo)") };
const ISSUE = { open: _t("na fila"), scheduled: _t("agendada"), done: _t("resolvida"), rejected: _t("rejeitada") };
const DOCS = { brief: "Brief", mockup: "Mockup", prd: _t("Requisitos"), architecture: _t("Arquitetura"), ux: "UX", ui: "UI", plan: _t("Plano") };
const ROLES = { manager: _t("Gestor"), product_owner: "Product Owner", approver: _t("Aprovador"), developer: _t("Desenvolvedor"), viewer: _t("Leitor") };
const SEVERITY = { critical: _t("crítica"), high: _t("alta"), medium: _t("média"), low: _t("baixa") };
const STEP_STATE = { queued: _t("na fila"), dispatched: _t("executando"), succeeded: _t("concluído"), timed_out: _t("tempo esgotado"), running: _t("em andamento"), waiting: _t("aguardando você"), done: _t("feito"), failed: _t("falhou"), cancelled: _t("cancelado") };
const TABS = [
  ["overview", _t("Visão geral"), "layers"], ["backlog", "Backlog", "list"], ["quality", _t("Qualidade"), "gauge"],
  ["issues", "Issues", "bug"], ["conventions", _t("Convenções"), "tower"], ["docs", _t("Documentos"), "file"], ["diagrams", _t("Diagramas"), "diagram"], ["files", _t("Arquivos"), "folder"], ["git", "Git", "branch"], ["costs", _t("Custos"), "coin"], ["time", _t("Tempo"), "clock"], ["accuracy", _t("Assertividade"), "check-circle"], ["course", _t("Esforço"), "gauge"], ["settings", _t("Configurações"), "settings"],
];
/** The side menu's groups: the heading before the first section of each; "" is only a line. */
const TAB_GROUPS = { conventions: _t("Conhecimento"), files: _t("Código"), costs: _t("Relatórios"), settings: "" };

// Tone + icon for every status we show. A status is never color alone.
const TONE = {
  done: ["success", "check-circle"], succeeded: ["success", "check-circle"], released: ["success", "check-circle"], closed: ["success", "check-circle"], passed: ["success", "check-circle"],
  running: ["info", "pulse"], doing: ["info", "pulse"], building: ["info", "pulse"], active: ["info", "pulse"], finalizing: ["info", "pulse"], dispatched: ["info", "pulse"],
  waiting: ["attention", "hand"], awaiting_approval: ["attention", "hand"], paused: ["muted", "pause"], review: ["warning", "clock"], reviewing: ["warning", "clock"], qa: ["warning", "gauge"],
  failed: ["danger", "x-circle"], blocked: ["danger", "alert"], notpassed: ["danger", "x-circle"], rejected: ["muted", "minus-circle"],
  skipped: ["skip", "minus-circle"], pending: ["muted", "circle"], todo: ["muted", "circle"], planned: ["muted", "circle"], idle: ["muted", "circle"], queued: ["muted", "clock"],
  open: ["muted", "circle"], scheduled: ["info", "clock"], cancelled: ["muted", "minus-circle"], timed_out: ["warning", "clock"],
};

translateStatic();

// ── State ──
const state = { verbose: localStorage.getItem("autopilot.verbose") === "1", me: null, projects: [], people: null, project: null, lifecycle: null, steps: new Map(), ws: null, route: null, pendingRefresh: false, openSteps: new Map(), openAgents: new Set(), boardScope: localStorage.getItem("autopilot.boardScope") || "milestone" };
const $ = (id) => document.getElementById(id);

// ── DOM helpers ──
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = _tx(v);
    else if (k === "title" || k === "placeholder" || k === "aria-label") e.setAttribute(k, _tx(v));
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && !k.includes("-") && k !== "list" && k !== "form") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : _tx(String(k)));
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
/** "0.3.0+abcdef123456" → "0.3.0+abcdef1": enough to tell versions apart. */
const shortVersion = (v) => (v ? String(v).replace(/\+(\w{7})\w*$/, "+$1") : "");
function badge(key, text, opts = {}) {
  const [tone, ic] = TONE[key] || ["muted", "circle"];
  return h("span", { class: `badge badge-${tone}`, title: opts.title, "data-current": opts.current }, icon(ic), text);
}
function btn(label, onclick, { variant = "secondary", size, ic, type = "button", disabled, title, ariaLabel } = {}) {
  return h("button", { type, class: `btn btn-${variant}${size ? " btn-" + size : ""}${!label ? " btn-icon" : ""}`, onclick, disabled, title, "aria-label": ariaLabel },
    ic ? icon(ic) : null, label || null);
}
// Ações de navegação são botões de ícone com dica, nunca links de texto ("Gerenciar", "Ver todos").
function iconLink(href, ic, label, { onclick } = {}) {
  return h("a", { class: "btn btn-ghost btn-sm btn-icon", href, onclick, title: label, "aria-label": label }, icon(ic));
}
function card(attrs, ...kids) { return h("section", { ...attrs, class: `card ${attrs && attrs.class || ""}`.trim() }, ...kids); }
function cardHead(title, ...right) { return h("div", { class: "card-head" }, typeof title === "string" ? h("h2", { text: title }) : title, right.length ? h("div", { class: "row" }, ...right) : null); }
function field(label, control, hint) {
  const id = control.id || (control.id = "f" + Math.random().toString(36).slice(2, 8));
  const hintEl = hint ? h("span", { class: "hint", id: id + "-hint", text: hint }) : null;
  if (hint) control.setAttribute("aria-describedby", id + "-hint");
  return h("div", { class: "field" }, h("label", { for: id, text: label }), control, hintEl);
}
// How much a project decides by itself (server: lifecycle/autonomy.ts).
const AUTONOMY = [
  null,
  { name: "Passo a passo", desc: _t("Você confirma cada documento e responde a cada pergunta.") },
  { name: "Técnica", desc: _t("Decide sozinho o que é técnico; o produto fica com você.") },
  { name: "Entregas", desc: _t("Decide pela recomendação e só pergunta o que falta no pedido; você aprova cada release.") },
  { name: "Máxima", desc: _t("Só pergunta o que falta no pedido, e também aprova as releases que passaram em todos os gates.") },
];
const autonomyOf = (pr) => pr.autonomy || (pr.presence === "unattended" ? 3 : 1);
/** The autonomy slider: four stops, the chosen one named and explained below. */
function autonomySlider(level, { onChange } = {}) {
  const input = h("input", { type: "range", class: "range", min: 1, max: 4, step: 1, value: level, "aria-label": _t("Nível de autonomia") });
  const name = h("strong");
  const desc = h("span", { class: "muted" });
  const sync = () => {
    const a = AUTONOMY[Number(input.value)];
    name.textContent = a.name;
    desc.textContent = a.desc;
    input.setAttribute("aria-valuetext", a.name);
    input.style.setProperty("--fill", `${((Number(input.value) - 1) / 3) * 100}%`);
  };
  input.addEventListener("input", sync);
  if (onChange) input.addEventListener("change", () => onChange(Number(input.value)));
  sync();
  const el = h("div", { class: "autonomy stack-sm" },
    h("div", { class: "autonomy-head" }, h("span", { class: "label", text: _t("Autonomia") }), name),
    input,
    h("div", { class: "autonomy-ticks", "aria-hidden": "true" }, h("span", { text: _t("Menos") }), h("span", { text: _t("Mais") })),
    desc,
    h("span", { class: "xs muted", text: _t("Comandos arriscados sempre param só a tarefa e pedem sua aprovação.") }));
  return { el, value: () => Number(input.value) };
}

/** An empty state: an icon, or one of the illustrations when the name starts with "ill:". */
function empty(ic, title, text, action) {
  const art = ic.startsWith("ill:") ? h("img", { class: "ill empty-ill", src: `/brand/ill/${ic.slice(4)}.webp`, alt: "", decoding: "async" }) : icon(ic, "icon-lg");
  return h("div", { class: "empty" }, art, h("h3", { text: title }), text ? h("p", { text }) : null, action || null);
}
/**
 * A wait with Capt. Tom's face, so a screen that makes the person wait never shows only a line of text.
 * `mood`: tom-working (he is on it), tom-thinking (waiting on someone or something). `size`: "sm" inline, "lg" centered.
 */
function tomWait(body, { mood = "tom-working", size = "sm", live = true } = {}) {
  return h("div", { class: `tom-wait tom-wait-${size}`, role: live ? "status" : null, "aria-live": live ? "polite" : null },
    h("img", { class: "tom-wait-face", src: `/brand/ill/${mood}.webp`, alt: "", decoding: "async" }),
    h("div", { class: "tom-wait-text" }, ...[].concat(body)));
}
function skeleton(lines = 3) {
  return h("div", { class: "stack", role: "status", "aria-busy": "true", "aria-label": _t("Carregando") }, h("span", { class: "skeleton sk-title" }),
    ...Array.from({ length: lines }, (_, i) => h("span", { class: "skeleton sk-line", style: `width:${90 - i * 15}%` })));
}
function disclosure(summary, body, { open = false, onopen } = {}) {
  const d = h("details", { class: "disclosure", open }, h("summary", {}, summary), h("div", { class: "disclosure-body" }, body));
  if (onopen) d.addEventListener("toggle", () => { if (d.open) onopen(d.querySelector(".disclosure-body")); });
  return d;
}
/**
 * A search field over a list already on screen, for lists longer than `min` items (shorter ones get none):
 * it hides the items (children of `list`, or rows of its table) whose text does not have what was typed.
 */
function listFilter(list, { min = 20, placeholder = _t("Buscar"), label = placeholder } = {}) {
  const items = () => [...(list.querySelector("tbody") || list).children];
  if (items().length <= min) return null;
  const norm = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const input = h("input", { class: "input", type: "search", placeholder, "aria-label": label });
  input.addEventListener("input", () => { const q = norm(input.value.trim()); for (const el of items()) el.hidden = !!q && !norm(el.textContent).includes(q); });
  return h("div", { class: "toolbar" }, input);
}
function codeBlock(text, { copy = true, log = false } = {}) {
  const pre = h("pre", { class: `code${log || !copy ? " log" : ""}` }, text);
  if (copy) {
    const b = copyButton(text);
    b.classList.add("copy");
    pre.append(b);
  }
  return pre;
}
/** An icon button that copies `text` (the icon turns into a check for a moment). */
function copyButton(text) {
  const b = btn("", async () => {
    try {
      await navigator.clipboard.writeText(text);
      b.replaceChildren(icon("check")); announce(_t("Copiado."));
      setTimeout(() => b.replaceChildren(icon("copy")), 1500);
    } catch { toast(_t("Não foi possível copiar. Selecione o texto e copie manualmente."), "error"); }
  }, { size: "sm", variant: "ghost", ic: "copy", ariaLabel: _t("Copiar"), title: _t("Copiar") });
  return b;
}
function table(headers, rows, { stack = true, cls = "" } = {}) {
  return h("div", { class: "table-wrap" }, h("table", { class: `table ${stack ? "stack-mobile" : ""} ${cls}` },
    h("thead", {}, h("tr", {}, ...headers.map((t) => t === "" ? h("th", { scope: "col" }, h("span", { class: "visually-hidden", text: _t("Ações") }))
      : h("th", { scope: "col", class: t && t.num ? "num" : "", text: t && t.label !== undefined ? t.label : t })))),
    h("tbody", {}, ...rows)));
}
function td(label, content, cls) { return h("td", { "data-label": label || undefined, class: cls }, content); }

// ── Markdown ──
// Documents, summaries and Claude's notes are Markdown. It is turned into DOM nodes directly (never innerHTML),
// so nothing in a document can inject markup or script; links only open http(s) and mailto addresses.
function mdInline(text) {
  const frag = document.createDocumentFragment();
  const re = /(`+)([^`]+?)\1|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|~~([^~]+)~~|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|\b([A-Z]{1,5}-\d{1,7}|R\d{1,4}|M\d{1,4}\.\d{1,4})\b/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    if (m[2] !== undefined) frag.append(h("code", { text: m[2] }));
    else if (m[3] !== undefined || m[4] !== undefined) frag.append(h("strong", {}, mdInline(m[3] ?? m[4])));
    else if (m[5] !== undefined || m[6] !== undefined) frag.append(h("em", {}, mdInline(m[5] ?? m[6])));
    else if (m[7] !== undefined) frag.append(h("del", {}, mdInline(m[7])));
    else if (m[8] !== undefined) frag.append(safeLink(m[9], mdInline(m[8])));
    else if (m[10] !== undefined) frag.append(safeLink(m[10], m[10]));
    else if (m[11] !== undefined) frag.append(isRef(m[11], text.slice(0, m.index)) ? refLink(m[11]) : m[11]);
    last = re.lastIndex;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}
function safeLink(href, label) {
  if (!/^(https?:|mailto:)/i.test(href)) return h("span", {}, label);
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label);
}
function mdBlocks(src) {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  const isBlank = (l) => !l || !l.trim();
  const listRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  // The document's top heading level becomes our h3 (the card already has an h2), so levels never skip.
  let fence = false, top = 6;
  for (const l of lines) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const hm = !fence && /^(#{1,6})\s/.exec(l);
    if (hm) top = Math.min(top, hm[1].length);
  }
  while (i < lines.length) {
    const l = lines[i];
    if (isBlank(l)) { i++; continue; }
    let m;
    if ((m = /^\s*(```|~~~)\s*(\S*)/.exec(l))) {                // fenced code
      const fence = m[1], body = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
      i++; out.push(h("pre", { class: "md-code" }, h("code", { text: body.join("\n") }))); continue;
    }
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l))) {           // heading (shifted: a doc's # is our h3)
      out.push(h(`h${Math.min(6, m[1].length - top + 3)}`, { class: `md-h md-h${Math.min(6, m[1].length - top + 1)}` }, mdInline(m[2]))); i++; continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push(h("hr")); i++; continue; }
    if (/^\s*>/.test(l)) {                                          // blockquote
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(h("blockquote", {}, mdBlocks(body.join("\n")))); continue;
    }
    if (/\|/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {   // table
      const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(l); i += 2;
      const rows = [];
      while (i < lines.length && /\|/.test(lines[i]) && !isBlank(lines[i])) rows.push(cells(lines[i++]));
      out.push(h("div", { class: "table-wrap" }, h("table", { class: "table md-table" },
        h("thead", {}, h("tr", {}, ...head.map((c) => h("th", { scope: "col" }, mdInline(c))))),
        h("tbody", {}, ...rows.map((r) => h("tr", {}, ...head.map((_, k) => h("td", {}, mdInline(r[k] || "")))))))));
      continue;
    }
    if (listRe.test(l)) {                                           // list (nesting by indentation)
      const items = [];
      while (i < lines.length && (listRe.test(lines[i]) || (!isBlank(lines[i]) && /^\s{2,}/.test(lines[i]) && items.length))) {
        const lm = listRe.exec(lines[i]);
        if (lm) items.push({ indent: lm[1].length, ordered: /\d/.test(lm[2]), text: lm[3] });
        else items[items.length - 1].text += " " + lines[i].trim();
        i++;
      }
      out.push(buildList(items, 0, items.length ? items[0].indent : 0).el); continue;
    }
    const para = [];                                                // paragraph
    while (i < lines.length && !isBlank(lines[i]) && !/^\s*(#{1,6}\s|```|~~~|>)/.test(lines[i]) && !listRe.test(lines[i])) para.push(lines[i++].trim());
    if (para.length) out.push(h("p", {}, mdInline(para.join(" "))));
    else i++;
  }
  return out;
}
function buildList(items, start, indent) {
  const ordered = items[start] && items[start].ordered;
  const el = h(ordered ? "ol" : "ul");
  let i = start;
  while (i < items.length && items[i].indent >= indent) {
    const it = items[i];
    if (it.indent > indent) { const sub = buildList(items, i, it.indent); (el.lastElementChild || el).append(sub.el); i = sub.next; continue; }
    const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
    el.append(task ? h("li", { class: "md-task" }, h("input", { type: "checkbox", checked: task[1] !== " ", disabled: true, "aria-label": task[1] !== " " ? _t("feito") : _t("a fazer") }), " ", mdInline(task[2]))
      : h("li", {}, mdInline(it.text)));
    i++;
  }
  return { el, next: i };
}
/** Markdown as a formatted document; in the detailed mode, the source text. */
function mdView(text, { maxHeight } = {}) {
  if (state.verbose) return h("pre", { class: "code log", style: maxHeight ? `max-height:${maxHeight}px` : null, text });
  return h("div", { class: "md", style: maxHeight ? `max-height:${maxHeight}px;overflow:auto` : null }, mdBlocks(_txLines(text || "")));
}

// ── Feedback ──
function toast(text, kind = "success", detail) {
  const t = h("div", { class: "toast", "data-kind": kind, role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "alert" : kind === "attention" ? "bell" : "check-circle"),
    h("div", { class: "toast-body" }, text, detail ? h("div", { class: "toast-detail", text: detail }) : null),
    btn("", () => t.remove(), { variant: "ghost", size: "sm", ic: "x", ariaLabel: _t("Fechar aviso") }));
  $("toasts").append(t);
  setTimeout(() => t.remove(), kind === "error" ? 8000 : 4000);
}
const announce = (m) => { $("announcer").textContent = m; };

// Plain-language errors: say what happened and what to do; the raw code goes in small print.
function humanError(e) {
  if (e && e.network) return [_t("Sem conexão com o servidor. Verifique sua rede e tente de novo."), null];
  const raw = (e && e.message) || "";
  const status = e && e.status;
  const known = {
    "cross-origin request refused": _t("A requisição veio de outra origem e foi recusada. Recarregue a página."),
    "invalid or expired code": _t("O código expirou ou já foi usado. Gere um novo."),
    "invalid request": _t("Os dados enviados não estão completos."),
  };
  if (known[raw]) return [known[raw], raw];
  if (status === 401) return [_t("Sua sessão expirou. Entre de novo para continuar."), null];
  if (status === 403 && (!raw || raw === "forbidden")) return [_t("Você não tem permissão para fazer isso neste projeto."), null];
  if (status === 404 && (!raw || raw === "not found")) return [_t("Não encontramos o que você procurava. Talvez tenha sido removido."), null];
  // The server's own message says what failed ("Internal Server Error" alone says nothing).
  if (status >= 500) return [_t("O servidor teve um problema. Tente de novo em instantes."), (e.body && typeof e.body.message === "string" && e.body.message) || raw || String(status)];
  if (raw && /[áéíóúãõçê]| não | de |sem /i.test(raw)) { const m = _tx(raw); return [m.charAt(0).toUpperCase() + m.slice(1) + (/[.!?:]$/.test(m) ? "" : "."), null]; }
  return [_t("Algo deu errado."), raw || (status ? `HTTP ${status}` : null)];
}
function fail(e) { const [msg, detail] = humanError(e); toast(msg, "error", detail); if (e && e.status === 401) setTimeout(() => location.reload(), 1500); }

// Runs an action with a busy button; returns true on success.
async function act(button, fn, okMsg) {
  if (button) { button.setAttribute("aria-busy", "true"); button.disabled = true; }
  try { await fn(); if (okMsg) toast(okMsg); return true; }
  catch (e) {
    // A project without a folder of its own on its agent: an administrator picks it, then the action runs again.
    if (e && e.body && e.body.noFolder && isAdmin() && state.project) { chooseAgentDialog(() => act(null, fn, okMsg)); return false; }
    fail(e); return false;
  }
  finally { if (button && button.isConnected) { button.removeAttribute("aria-busy"); button.disabled = false; } }
}

function confirmDialog({ title, text, ok, danger = true }) {
  const d = $("confirmDialog");
  $("confirmTitle").textContent = title; $("confirmText").textContent = text; $("confirmOk").textContent = ok;
  $("confirmOk").className = `btn ${danger ? "btn-danger-solid" : "btn-primary"}`;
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
  if (!r.ok) throw Object.assign(new Error(j.error || ""), { status: r.status, body: j });
  // Something the person did may have settled what the bell counts: it asks again right away.
  if (method !== "GET" && path !== "/api/notifications/read" && typeof bellPoke === "function") bellPoke({ type: "write" });
  return j;
}
const isAdmin = () => !!(state.me && state.me.user.isAdmin);
/** How this server signs people in (AUTOPILOT_AUTH): "oidc", "password" or "none". */
const authMode = () => (state.me && state.me.auth) || "oidc";
/** Whether a person enters with e-mail and password: everyone in "password" mode, only guests with OIDC. */
const usesPassword = (u) => authMode() === "password" || (authMode() === "oidc" && !!u.guest);
const hasPassword = () => !!state.me && usesPassword(state.me.user);
const myRoles = () => (state.project && state.project.myRoles) || [];
/** What the server says this person may do in the open project (roles, owner, on-call switch). */
const can = (action) => isAdmin() || ((state.project && state.project.myActions) || []).includes(action);
const canManage = () => can("manage_project");
const canRunSteps = () => can("run_steps");
const canReport = () => can("comment");
const initials = (n) => (n || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0].toUpperCase()).join("");
const fmtDate = (d) => d ? new Date(d).toLocaleString(LOCALE, { dateStyle: "short", timeStyle: "short" }) : "";

// ── Boot ──
const params = new URLSearchParams(location.search);
const invite = params.get("invite");
const loginError = params.get("login_error");
/** Set on a browser where a guest has signed in, so its sign-in page offers the password form. */
const GUEST_KEY = "autopilot.guest";
/** A guest's invitation or new-password link. */
const passwordToken = params.get("senha");

async function boot() {
  // A password link opens its own form, even for someone signed in on this browser.
  if (passwordToken) { $("bootView").hidden = true; return showPasswordLink(); }
  try { state.me = await api("GET", "/api/me"); } catch { state.me = null; }
  $("bootView").hidden = true;
  if (!state.me) return showAuth();
  if (invite) {
    try { await api("POST", "/api/invites/accept", { token: invite }); toast(_t("Convite aceito. O projeto já aparece na sua lista.")); }
    catch (e) { fail(e); }
    history.replaceState(null, "", "/" + location.hash);
  }
  $("authView").hidden = true; $("appView").hidden = false;
  $("avatar").textContent = initials(_tx(state.me.user.name)); $("userBtn").setAttribute("aria-label", _t("Conta de {0}", _tx(state.me.user.name)));
  $("menuName").textContent = _tx(state.me.user.name); $("menuEmail").textContent = state.me.user.email || "";
  $("userBtn").setAttribute("aria-label", _t("Conta de {0}", _tx(state.me.user.name)));
  $("adminBadge").hidden = !isAdmin();
  syncNavToggle();
  for (const n of document.querySelectorAll("[data-admin]")) n.hidden = !isAdmin();
  for (const n of document.querySelectorAll("[data-password]")) n.hidden = !hasPassword();
  for (const n of document.querySelectorAll("[data-login]")) n.hidden = state.me.auth === "none";
  try { state.projects = await api("GET", "/api/projects"); } catch (e) { state.projects = []; fail(e); }
  connectWs();
  bellStart();
  planStart();
  usageStart();
  pwaStart();
  route();
  maybeWelcome();
}

async function showAuth() {
  $("authView").hidden = false; $("appView").hidden = true;
  const cfg = await api("GET", "/api/auth/config").catch(() => ({}));
  const back = "/" + (invite ? `?invite=${encodeURIComponent(invite)}` : "") + location.hash;
  $("guestForm").onsubmit = async (e) => {
    e.preventDefault();
    const ok = await act($("guestButton"), () => api("POST", "/api/auth/guest/login", { email: $("guestEmail").value.trim(), password: $("guestPassword").value }));
    if (!ok) return;
    if (cfg.mode === "oidc") localStorage.setItem(GUEST_KEY, "1");
    location.replace(back);
  };
  // A fingerprint or face registered on this device signs in without the provider or a password.
  const pk = $("passkeyLogin");
  pk.hidden = !(cfg.passkeys && passkeySupported());
  pk.onclick = async () => {
    if (!(await passkeyLogin(pk))) return;
    // The same address (only its #part) would not load the page again.
    if (location.pathname + location.search + location.hash === back) location.reload(); else location.replace(back);
  };
  if (cfg.mode === "password") return showPasswordAuth(cfg);
  const b = $("ssoButton");
  if (cfg.oidc) b.textContent = _t("Entrar com {0}", cfg.oidc.label);
  else { b.disabled = true; b.textContent = _t("SSO não configurado"); b.title = _t("Peça ao administrador do servidor para configurar o login OIDC."); }
  // Guests enter with a password only through their own address (?convidado) or on a browser where they already did:
  // the sign-in page of everyone else offers just the SSO.
  const toggle = $("guestToggle");
  toggle.hidden = !(params.has("convidado") || localStorage.getItem(GUEST_KEY));
  if (params.has("convidado")) { $("guestForm").hidden = false; toggle.setAttribute("aria-expanded", "true"); }
  toggle.onclick = () => {
    const open = $("guestForm").hidden;
    $("guestForm").hidden = !open; toggle.setAttribute("aria-expanded", String(open));
    if (open) $("guestEmail").focus();
  };
  if (invite) {
    $("ssoTitle").textContent = _t("Aceitar convite"); $("ssoLead").textContent = _t("Entre com a conta do e-mail convidado para participar do projeto.");
    $("ssoInvite").value = invite; $("ssoInvite").disabled = false;
  }
}

/**
 * E-mail and password for everyone (AUTOPILOT_AUTH=password). An empty server asks for its
 * administrator; an invite link to someone without an account creates it with the invited e-mail.
 */
async function showPasswordAuth(cfg) {
  $("ssoForm").hidden = true;
  const login = () => {
    $("ssoLead").textContent = _t("Use o seu e-mail e a sua senha.");
    $("guestForm").hidden = false; $("guestEmail").focus();
  };
  const account = (title, lead, { email, submit }) => {
    $("ssoTitle").textContent = title; $("ssoLead").textContent = lead;
    $("accountEmail").value = email || ""; $("accountEmail").readOnly = !!email;
    $("accountForm").hidden = false; $("accountName").focus();
    $("accountForm").onsubmit = async (e) => {
      e.preventDefault();
      if ($("accountPassword").value !== $("accountAgain").value) { toast(_t("As senhas não são iguais."), "error"); $("accountAgain").focus(); return; }
      const body = { name: $("accountName").value.trim(), password: $("accountPassword").value };
      if (await act($("accountButton"), () => submit(body))) location.replace("/" + location.hash);
    };
  };
  if (cfg.setup) {
    return account(_t("Criar a conta de administrador"), _t("É a primeira conta deste servidor."), {
      submit: (body) => api("POST", "/api/auth/setup", { ...body, email: $("accountEmail").value.trim() }),
    });
  }
  if (invite) {
    let inv;
    try { inv = await api("GET", `/api/auth/invite?token=${encodeURIComponent(invite)}`); }
    catch (e) { $("loginErrorText").textContent = humanError(e)[0]; $("loginError").hidden = false; return login(); }
    if (!inv.hasAccount) {
      return account(_t("Aceitar convite"), _t("Crie a sua conta para participar do projeto."), {
        email: inv.email, submit: (body) => api("POST", "/api/auth/invite", { ...body, token: invite }),
      });
    }
    $("ssoTitle").textContent = _t("Aceitar convite");
    login();
    $("guestEmail").value = inv.email; $("guestPassword").focus();
    return;
  }
  login();
}

/** The page a guest's link opens: they choose a password and enter with it. */
async function showPasswordLink() {
  $("authView").hidden = false; $("appView").hidden = true;
  $("ssoForm").hidden = true;
  const token = passwordToken;
  let link;
  try { link = await api("GET", `/api/auth/password-link?token=${encodeURIComponent(token)}`); }
  catch (e) {
    $("ssoTitle").textContent = _t("Link inválido");
    $("ssoLead").textContent = humanError(e)[0];
    $("ssoForm").hidden = false;
    history.replaceState(null, "", "/");
    return;
  }
  $("ssoTitle").textContent = link.first ? _t("Olá, {0}", link.name) : _t("Nova senha");
  $("ssoLead").textContent = _t("Você vai entrar com {0} e esta senha.", link.email);
  $("passwordUser").value = link.email;
  const form = $("passwordForm");
  form.hidden = false;
  $("passwordNew").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if ($("passwordNew").value !== $("passwordAgain").value) { toast(_t("As senhas não são iguais."), "error"); $("passwordAgain").focus(); return; }
    const ok = await act($("passwordButton"), () => api("POST", "/api/auth/password-link", { token, password: $("passwordNew").value }));
    if (!ok) return;
    localStorage.setItem(GUEST_KEY, "1");
    location.replace("/");
  };
}

/** A guest changes their own password (people who use SSO change it at the provider). */
function passwordDialog() {
  let d = $("myPasswordDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "myPasswordDialog", "aria-labelledby": "myPasswordTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Trocar senha"), id: "myPasswordTitle" });
  const cur = h("input", { class: "input", type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { class: "input", type: "password", autocomplete: "new-password", required: true, minLength: 10, maxLength: 200 });
  const again = h("input", { class: "input", type: "password", autocomplete: "new-password", required: true });
  const save = btn(_t("Trocar senha"), null, { variant: "primary", type: "submit" });
  d.replaceChildren(h("form", { onsubmit: async (e) => {
    e.preventDefault();
    if (next.value !== again.value) { toast(_t("As senhas não são iguais."), "error"); again.focus(); return; }
    if (await act(save, () => api("PUT", "/api/me/password", { current: cur.value, password: next.value }), _t("Senha trocada. Outros navegadores saíram da conta."))) d.close();
  } }, head,
    h("div", { class: "dialog-body stack" }, h("input", { type: "email", autocomplete: "username", value: state.me.user.email, hidden: true }),
      field(_t("Senha atual"), cur), field(_t("Nova senha"), next, _t("Pelo menos 10 caracteres.")), field(_t("Repita a nova senha"), again)),
    h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close()), save)));
  d.showModal();
  cur.focus();
}

// ── Files: the project's code, read only (the person's folder, a release being built, a task's copy) ──
const FILE_LANG = {
  js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", mts: "typescript", cts: "typescript", jsx: "jsx", tsx: "tsx",
  json: "json", jsonc: "json", md: "markdown", markdown: "markdown", py: "python", go: "go", rs: "rust", java: "java", c: "c", h: "c",
  cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", cs: "csharp", php: "php", rb: "ruby", sql: "sql", yml: "yaml", yaml: "yaml", toml: "toml",
  sh: "bash", bash: "bash", zsh: "bash", ini: "ini", cfg: "ini", conf: "ini", service: "ini", timer: "ini", socket: "ini", diff: "diff", patch: "diff",
  kt: "kotlin", kts: "kotlin", swift: "swift", css: "css", scss: "scss", html: "markup", htm: "markup", xml: "markup", svg: "markup", vue: "markup",
  graphql: "graphql", gql: "graphql", lua: "lua", pl: "perl", r: "r", dart: "dart", tf: "hcl", hcl: "hcl", properties: "properties",
  ps1: "powershell", bat: "batch", cmd: "batch",
};
const FILE_NAME_LANG = { dockerfile: "docker", makefile: "makefile", "nginx.conf": "nginx", ".bashrc": "bash", ".gitignore": "ini" };
function fileLang(path) {
  const name = path.split("/").pop().toLowerCase();
  if (FILE_NAME_LANG[name]) return FILE_NAME_LANG[name];
  if (name.startsWith("dockerfile")) return "docker";
  const ext = name.includes(".") ? name.split(".").pop() : "";
  return FILE_LANG[ext] || null;
}
let editorLoading = null;
/** The code editor (public/js/editor.js, CodeMirror 6) loads the first time code is shown. */
function loadEditor() {
  if (!editorLoading) editorLoading = import(`/js/editor.js${ASSET_VERSION}`).catch((e) => { editorLoading = null; throw e; });
  return editorLoading;
}
const FILE_LINE_PX = 20;
// A file being edited and not saved yet: the browser asks before leaving the page.
window.addEventListener("beforeunload", (e) => { if (document.querySelector(".file-view.is-dirty")) e.preventDefault(); });
/** Plain text with line numbers: shown while the editor loads, and if it can't load. */
function plainCodeView(text, path, line) {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const gutter = h("pre", { class: "cv-gutter", "aria-hidden": "true", text: lines.map((_, i) => i + 1).join("\n") });
  const mark = line ? h("div", { class: "cv-mark", style: `top:${(line - 1) * FILE_LINE_PX + 12}px` }) : null;
  const scroller = h("div", { class: "cv-scroll", tabindex: "0", "aria-label": _t("Conteúdo de {0}", path) }, h("div", { class: "cv" }, mark, gutter, h("pre", { class: "cv-code" }, h("code", { text: lines.join("\n") }))));
  if (line) requestAnimationFrame(() => { scroller.scrollTop = Math.max(0, (line - 1) * FILE_LINE_PX - 120); });
  return scroller;
}
/**
 * A file in the code editor, read-only: line numbers, syntax colors, search (Ctrl+F), folding.
 * `line` is marked and scrolled to; `marks` are change bars ({ kind, from, to }, see changeMarks).
 * `opts.onReady(editor)` gets the editor once it is up.
 */
function codeView(text, path, line, marks, opts = {}) {
  const host = h("div", { class: "cv-host", "aria-label": _t("Conteúdo de {0}", path) }, plainCodeView(text, path, line));
  loadEditor().then((E) => {
    const ed = E.codeEditor({ text, path, line, marks, readOnly: opts.readOnly !== false, onChange: opts.onChange, onSave: opts.onSave });
    host.replaceChildren(ed.dom);
    host.editor = ed;
    if (line) requestAnimationFrame(() => ed.reveal(line));
    if (opts.onReady) opts.onReady(ed);
  }, () => {});
  return host;
}
/**
 * One file's changes in the code editor: before and after side by side (one column on phones).
 * `now`: the file's text (null when it was removed). Falls back to the diff table.
 */
function sideBySide(now, patch, path) {
  const fallback = () => diffView(patch, null, null, { single: true });
  const parsed = parseDiff(patch), f = parsed.files[0];
  const before = f && f.deleted ? textBeforePatch("", patch) : now === null || now === undefined ? null : textBeforePatch(now, patch);
  if (before === null || parsed.cut) return fallback();
  const host = h("div", { class: "cv-diff", "aria-label": _t("Mudanças em {0}", path) }, fallback());
  loadEditor().then((E) => {
    const unified = window.matchMedia("(max-width: 767px)").matches;
    const ed = E.diffEditor({ a: before, b: f && f.deleted ? "" : now, path, unified });
    host.replaceChildren(ed.dom);
  }, () => {});
  return host;
}
/**
 * Where a file changed, line by line, from its diff: new lines (add), lines that replaced others
 * (mod) and places where lines were removed (del). Neighbouring lines of one kind make one mark.
 */
function changeMarks(diffText) {
  const f = parseDiff(diffText).files[0];
  if (!f) return [];
  const marks = [];
  const put = (kind, n) => {
    const last = marks[marks.length - 1];
    if (last && last.kind === kind && kind !== "del" && last.to === n - 1) last.to = n; else marks.push({ kind, from: n, to: n });
  };
  const L = f.lines;
  for (let k = 0; k < L.length;) {
    if (L[k].t !== "del" && L[k].t !== "add") { k++; continue; }
    let dels = 0; while (k < L.length && L[k].t === "del") { dels++; k++; }
    const adds = [];
    while (k < L.length && L[k].t === "add") adds.push(L[k++].n);
    if (!adds.length) { const next = L.slice(k).find((x) => x.t === "ctx"); put("del", next ? next.n : Math.max(1, (L[k - 1] && L[k - 1].n) || 1)); continue; }
    adds.forEach((n, i) => put(i < dels ? "mod" : "add", n));
  }
  return marks;
}
/**
 * The viewer of one file. `onBrowse`: an icon that opens the file in the Files tab (in the dialog).
 * Returns { el, open(source, path, line) }.
 */
function fileViewer({ onBrowse, onSaved } = {}) {
  const el = h("div", { class: "file-view" });
  let current = null;
  const blank = () => el.replaceChildren(empty("file", _t("Escolha um arquivo"), null));
  blank();
  /** Before showing something else: true when nothing would be lost, or the person lets the edit go. */
  async function leave() {
    if (!el.classList.contains("is-dirty")) return true;
    const ok = await confirmDialog({ title: _t("Descartar o que você mudou?"), text: _t("As mudanças em {0} ainda não foram salvas.", current ? current.path : ""), ok: _t("Descartar") });
    if (ok) el.classList.remove("is-editing", "is-dirty");
    return ok;
  }
  /** `change`: how the file changed in this source (the Files tab knows it); it adds "File | Changes". */
  async function open(source, path, line, { change, mode } = {}) {
    // The page refreshing the file being edited (what changed came in again): the edit stays.
    if (el.classList.contains("is-editing") && current && current.source === source && current.path === path) return;
    if (!(await leave())) return;
    el.classList.remove("is-editing", "is-dirty");
    const pid = state.project.id;
    current = { source, path, line };
    const me = current;
    el.replaceChildren(h("div", { class: "file-head" }, h("span", { class: "mono small grow file-path", text: path })), h("div", { class: "file-body" }, skeleton(8)));
    const gone = change && change.status === "D";
    const diffLoad = change ? api("GET", `/api/projects/${pid}/files/changes?${new URLSearchParams({ source, path })}`).then((r) => r.diff, () => null) : Promise.resolve(null);
    let f, patch;
    try {
      [f, patch] = await Promise.all([gone ? Promise.resolve({ path }) : api("GET", `/api/projects/${pid}/files/content?${new URLSearchParams({ source, path })}`), diffLoad]);
    } catch (e) { if (current === me) el.replaceChildren(errorCard(e, () => open(source, path, line, { change, mode }))); return; }
    if (current !== me) return;
    let view = gone ? "changes" : change && mode === "changes" && !line ? "changes" : "file";
    const isMd = fileLang(path) === "markdown" && f.content !== undefined;
    let rendered = isMd && !line && !change;
    const body = h("div", { class: "file-body" });
    const toggle = isMd ? btn("", () => { rendered = !rendered; draw(); }, { variant: "ghost", size: "sm" }) : null;
    const views = change && !gone && patch !== null ? h("div", { class: "segmented", role: "group", "aria-label": _t("Mostrar") },
      ...[["file", _t("Arquivo")], ["changes", _t("Mudanças")]].map(([k, label]) => h("button", { type: "button", class: "seg-btn", "data-view": k, "aria-pressed": String(view === k), text: label,
        onclick: () => { view = k; draw(); } }))) : null;
    // Editing: only files of the project's folder, by who manages the project, saved over the version shown.
    let editing = null;
    const canEdit = !!onSaved && source === "folder" && !!f.sha256 && f.content !== undefined && !f.denied && canManage();
    const headEl = h("div", { class: "file-head" });
    const setDirty = (on) => { el.classList.toggle("is-dirty", on); if (editing && editing.saveBtn) editing.saveBtn.disabled = !on; };
    const save = () => {
      if (!editing || !el.classList.contains("is-dirty")) return;
      const text = editing.text, b = editing.saveBtn;
      act(b, async () => {
        const r = await api("PUT", `/api/projects/${pid}/files/content`, { path, content: text, sha256: f.sha256 });
        f.content = text; f.sha256 = r.sha256; f.size = r.size;
        stopEdit();
        if (onSaved) onSaved(path);
      }, _t("Arquivo salvo."));
    };
    function startEdit() {
      view = "file"; rendered = false;
      editing = { text: f.content };
      el.classList.add("is-editing");
      editing.saveBtn = btn(_t("Salvar"), save, { variant: "primary", size: "sm", ic: "check", title: _t("Salvar (Ctrl+S)") });
      editing.saveBtn.disabled = true;
      body.replaceChildren(codeView(f.content, path, line, null, {
        readOnly: false,
        onChange: (t) => { if (editing) { editing.text = t; setDirty(t !== f.content); } },
        onSave: save,
        onReady: (ed) => requestAnimationFrame(() => ed.focus()),
      }));
      renderHead();
    }
    async function stopEdit(ask) {
      if (ask && !(await leave())) return;
      editing = null;
      el.classList.remove("is-editing", "is-dirty");
      draw(); renderHead();
    }
    function renderHead() {
      if (editing) {
        headEl.replaceChildren(icon("edit", "icon-sm"), h("span", { class: "mono small grow file-path", text: path }),
          btn(_t("Cancelar"), () => stopEdit(true), { variant: "ghost", size: "sm" }), editing.saveBtn);
        return;
      }
      headEl.replaceChildren(...[
        change ? statusBadge(change.status, change.from) : null,
        h("span", { class: `mono small grow file-path${gone ? " chg-gone" : ""}`, text: path }),
        change ? lineStat(change.add, change.del, "xs") : null,
        f.size !== undefined && !f.tooLarge && !change ? h("span", { class: "xs muted num", text: fmtBytes(f.size) }) : null,
        views, toggle, f.content ? copyButton(f.content) : null,
        canEdit ? btn("", startEdit, { variant: "ghost", size: "sm", ic: "edit", title: _t("Editar"), ariaLabel: _t("Editar {0}", path) }) : null,
        onBrowse ? btn("", () => onBrowse(source, path), { variant: "ghost", size: "sm", ic: "folder", title: _t("Abrir na aba Arquivos"), ariaLabel: _t("Abrir na aba Arquivos") }) : null].filter(Boolean));
    }
    const draw = () => {
      if (views) for (const b of views.children) b.setAttribute("aria-pressed", String(b.dataset.view === view));
      if (toggle) toggle.hidden = view === "changes";
      if (view === "changes") body.replaceChildren(patch === null ? h("div", { class: "file-diff" }, errorCard(new Error(_t("Não foi possível ler as mudanças."))))
        : f.content !== undefined || gone ? sideBySide(gone ? null : f.content, patch, path) : h("div", { class: "file-diff" }, diffView(patch, null, null, { single: true })));
      else if (f.denied) body.replaceChildren(empty("lock", _t("Arquivo protegido"), _t("A máquina do agente não deixa ler arquivos como este.")));
      else if (f.binary) body.replaceChildren(empty("file", _t("Arquivo binário"), _t("Não dá para mostrar como texto.")));
      else if (f.tooLarge) body.replaceChildren(empty("file", _t("Arquivo grande demais"), _t("{0}O visualizador mostra até 1 MB.", f.size ? fmtBytes(f.size) + ". " : "")));
      else if (rendered) body.replaceChildren(h("div", { class: "file-md md" }, mdBlocks(f.content)));
      else body.replaceChildren(f.content ? codeView(f.content, path, line, patch ? changeMarks(patch) : null) : h("p", { class: "small muted file-empty", text: _t("Arquivo vazio.") }));
      if (toggle) {
        const label = rendered ? _t("Ver código") : _t("Ver formatado");
        toggle.replaceChildren(icon(rendered ? "code" : "file"));
        toggle.title = label; toggle.setAttribute("aria-label", label);
      }
    };
    draw();
    renderHead();
    el.replaceChildren(headEl, body);
  }
  return { el, open, blank, leave };
}
const filesHash = (pid, source, path) => `#/p/${pid}/files${source ? `/${encodeURIComponent(source)}` : ""}${path ? "/" + path.split("/").map(encodeURIComponent).join("/") : ""}`;
/** The Files tab. Its tree and open file stay as they were while the page updates live. */
function tabFiles() {
  const pid = state.project.id, r = state.route;
  let f = state.files;
  const want = r.fileSource ? { source: r.fileSource, path: r.filePath || null, line: r.fileLine || null } : null;
  if (f && f.pid === pid) {
    if (want && (want.source !== f.source || want.path !== f.path || want.line)) f.go(want);
    r.fileSource = null; r.fileLine = null;
    // What changed moves while tasks run: read again when the tab is shown again.
    if (f.changes && Date.now() - f.changes.at > 15000) f.loadChanges();
    return f.el;
  }
  f = state.files = { pid, source: null, path: null, sources: [], nodes: new Map(), lists: new Map(), changes: null, only: false };
  const picker = h("div", { class: "files-source" });
  const tree = h("div", { class: "files-tree", role: "navigation", "aria-label": _t("Pastas e arquivos") });
  // A file saved here: what changed in the folder is read again.
  const viewer = fileViewer({ onSaved: () => { if (f.source === "folder" && f.loadChanges) f.loadChanges(); } });
  // Find a file by name anywhere in the project (big folders show only their first entries).
  const findInput = h("input", { class: "input", type: "search", placeholder: _t("Buscar arquivo pelo nome"), "aria-label": _t("Buscar arquivo pelo nome") });
  let findSeq = 0, findTimer = 0;
  async function find(text) {
    const n = ++findSeq;
    if (text.length < 2) { if (f.root) tree.replaceChildren(f.root); return; }
    tree.replaceChildren(h("div", { class: "ft-wait" }, h("span", { class: "spinner" })));
    try {
      const r = await api("GET", `/api/projects/${pid}/files/search?${new URLSearchParams({ source: f.source, q: text })}`);
      if (n !== findSeq) return;
      tree.replaceChildren(h("ul", { class: "ft-list ft-root", "aria-label": _t("Arquivos encontrados") },
        ...(r.files.length ? r.files.map((path) => h("li", {}, h("button", { type: "button", class: "ft-row", title: path, onclick: () => openFile(path) },
          h("span", { class: "ft-chev" }), icon("file", "icon-sm"), h("span", { class: "ft-name", text: path }))))
          : [h("li", { class: "ft-wait xs muted", text: _t("Nenhum arquivo com esse nome.") })]),
        r.truncated ? h("li", { class: "ft-wait xs muted", text: _t("Há mais: escreva mais do nome.") }) : null));
    } catch (e) { if (n === findSeq) tree.replaceChildren(h("div", { class: "ft-wait xs muted", text: humanError(e)[0] })); }
  }
  findInput.addEventListener("input", () => { clearTimeout(findTimer); findTimer = setTimeout(() => find(findInput.value.trim()), 300); });
  // "Só alterados": the tree becomes the list of changed files, each opening on its changes.
  const onlySwitch = h("button", { type: "button", class: "switch files-only", role: "switch", "aria-checked": "false", hidden: true, title: _t("Mostrar só os arquivos que mudaram") },
    h("span", { class: "switch-track", "aria-hidden": "true" }, h("span", { class: "switch-knob" })), h("span", { class: "switch-label" }));
  onlySwitch.addEventListener("click", () => { f.only = !f.only; showTree(); });
  f.el = card({ class: "files-card" }, h("div", { class: "toolbar" }, picker, findInput, onlySwitch), h("div", { class: "files" }, tree, viewer.el));
  /** The tree, or the changed files alone. */
  function showTree() {
    const n = f.changes ? f.changes.list.length : 0;
    onlySwitch.hidden = !f.changes;
    onlySwitch.setAttribute("aria-checked", String(f.only));
    onlySwitch.querySelector(".switch-label").textContent = n ? _t("Só alterados · {0}", n) : _t("Só alterados");
    findInput.value = ""; findSeq++;
    if (!f.only || !f.changes) { if (f.root) tree.replaceChildren(f.root); mark(); return; }
    tree.replaceChildren(h("ul", { class: "ft-list ft-root", "aria-label": _t("Arquivos que mudaram") },
      ...(n ? f.changes.list.map((c) => {
        const b = h("button", { type: "button", class: `ft-row${c.path === f.path ? " is-active" : ""}`, title: c.path, onclick: () => openFile(c.path) },
          statusBadge(c.status, c.from), h("span", { class: `ft-name${c.status === "D" ? " chg-gone" : ""}`, text: c.path }), lineStat(c.add, c.del, "ft-stat xs"));
        return h("li", {}, b);
      }) : [h("li", { class: "ft-wait xs muted", text: _t("Nada mudou aqui.") })])));
  }
  /** Reads what changed in the source shown and marks the tree. */
  f.loadChanges = async () => {
    const source = f.source;
    try {
      const r = await api("GET", `/api/projects/${pid}/files/changes?${new URLSearchParams({ source })}`);
      if (state.files !== f || f.source !== source) return;
      const first = !f.changes;
      const dirs = new Set();
      for (const c of r.files) { const parts = c.path.split("/"); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/")); }
      f.changes = { at: Date.now(), list: r.files, map: new Map(r.files.map((c) => [c.path, c])), dirs };
      // A file opened before this came: it gets its "File | Changes" now.
      if (first && f.path && f.changes.map.has(f.path)) viewer.open(f.source, f.path, null, { change: f.changes.map.get(f.path) });
    } catch { if (state.files === f && f.source === source) f.changes = null; }
    decorate();
    showTree();
  };
  /** Letters on changed files, a dot on folders with changes inside, removed files where they were. */
  function decorate() {
    const ch = f.changes;
    for (const [p, n] of f.nodes) {
      const slot = n.btn.querySelector(".ft-mark");
      if (!slot) continue;
      const c = ch && n.file && ch.map.get(p);
      slot.replaceChildren(c ? statusBadge(c.status, c.from) : !n.file && ch && ch.dirs.has(p) ? h("span", { class: "ft-dot", title: _t("Tem mudanças dentro") }) : "");
      n.btn.classList.toggle("ft-changed", Boolean(c));
    }
    for (const g of tree.querySelectorAll(".ft-ghost")) g.remove();
    if (!ch) return;
    for (const c of ch.list) {
      if (c.status !== "D") continue;
      const dir = c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/")) : "";
      const at = f.lists.get(dir);
      if (!at || f.nodes.has(c.path)) continue;
      at.list.append(h("li", { class: "ft-ghost" }, h("button", { type: "button", class: "ft-row", style: `padding-left:${8 + at.depth * 16}px`, title: _t("Removido"), onclick: () => openFile(c.path) },
        h("span", { class: "ft-chev" }), icon("file", "icon-sm"), h("span", { class: "ft-name chg-gone", text: c.path.split("/").pop() }), h("span", { class: "ft-mark" }, statusBadge("D")))));
    }
  }

  const url = () => history.replaceState(null, "", filesHash(pid, f.source === "folder" ? (f.path ? "folder" : null) : f.source, f.path));
  const mark = () => { for (const [p, n] of f.nodes) if (n.file) n.btn.classList.toggle("is-active", p === f.path); };
  async function openFile(path, line) {
    if (path !== f.path && !(await viewer.leave())) return;
    f.path = path; mark(); url();
    if (f.only && f.changes) for (const b of tree.querySelectorAll(".ft-row")) b.classList.toggle("is-active", b.title === path);
    viewer.open(f.source, path, line, { change: f.changes && f.changes.map.get(path), mode: f.only ? "changes" : "file" });
    if (window.matchMedia("(max-width: 767px)").matches) viewer.el.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function entryNode(dir, e, depth) {
    const path = dir ? `${dir}/${e.name}` : e.name;
    const isDir = e.type === "dir";
    const pad = `padding-left:${8 + depth * 16}px`;
    if (!isDir) {
      const b = h("button", { type: "button", class: "ft-row", style: pad, disabled: e.denied || e.type === "other", title: e.denied ? _t("A máquina do agente não deixa ler este arquivo") : null, onclick: () => openFile(path) },
        h("span", { class: "ft-chev" }), icon(e.denied ? "lock" : "file", "icon-sm"), h("span", { class: "ft-name", text: e.name }), h("span", { class: "ft-mark" }));
      f.nodes.set(path, { file: true, btn: b });
      return h("li", {}, b);
    }
    const kids = h("ul", { class: "ft-list", hidden: true });
    const b = h("button", { type: "button", class: "ft-row ft-dir", style: pad, "aria-expanded": "false", onclick: () => toggle(path) },
      h("span", { class: "ft-chev" }, icon("chevron-right", "icon-sm")), icon("folder", "icon-sm"), h("span", { class: "ft-name", text: e.name }), h("span", { class: "ft-mark" }));
    f.nodes.set(path, { file: false, btn: b, kids, depth: depth + 1, loaded: false });
    return h("li", {}, b, kids);
  }
  async function load(dir, list, depth) {
    list.replaceChildren(h("li", { class: "ft-wait", style: `padding-left:${8 + depth * 16}px` }, h("span", { class: "spinner" })));
    try {
      const res = await api("GET", `/api/projects/${pid}/files?${new URLSearchParams({ source: f.source, path: dir })}`);
      list.replaceChildren(...res.entries.map((e) => entryNode(dir, e, depth)),
        ...(res.entries.length ? [] : [h("li", { class: "ft-wait xs muted", style: `padding-left:${8 + depth * 16}px`, text: _t("Pasta vazia") })]),
        ...(res.truncated ? [h("li", { class: "ft-wait xs muted", style: `padding-left:${8 + depth * 16}px`, text: _t("Mostrando só os primeiros itens.") })] : []));
      f.lists.set(dir, { list, depth });
      decorate();
      mark();
      return true;
    } catch (e) {
      list.replaceChildren(h("li", { class: "ft-wait" }, errorCard(e, () => load(dir, list, depth))));
      return false;
    }
  }
  async function toggle(path, open) {
    const n = f.nodes.get(path);
    if (!n) return;
    const want = open ?? n.btn.getAttribute("aria-expanded") !== "true";
    n.btn.setAttribute("aria-expanded", String(want));
    n.kids.hidden = !want;
    if (want && !n.loaded) n.loaded = await load(path, n.kids, n.depth);
  }
  /** Opens the folders down to `path` and shows the file. */
  async function reveal(path, line) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!f.nodes.has(dir)) break;
      await toggle(dir, true);
    }
    openFile(path, line);
    const n = f.nodes.get(path);
    if (n) n.btn.scrollIntoView({ block: "nearest" });
  }
  async function useSource(source, path, line) {
    f.source = source; f.nodes = new Map(); f.lists = new Map(); f.changes = null;
    const select = picker.querySelector("select");
    if (select) select.value = source;
    const root = h("ul", { class: "ft-list ft-root" });
    f.root = root; findInput.value = ""; findSeq++;
    tree.replaceChildren(root);
    viewer.blank(); f.path = null;
    showTree();
    f.loadChanges();
    if (await load("", root, 0) && path) await reveal(path, line);
    else url();
  }
  f.go = (w) => {
    if (w.source !== f.source && f.sources.some((s) => s.id === w.source)) useSource(w.source, w.path, w.line);
    else if (w.path) reveal(w.path, w.line);
  };
  (async () => {
    tree.replaceChildren(skeleton(6));
    let res;
    try { res = await api("GET", `/api/projects/${pid}/files/sources`); }
    catch (e) {
      // No agent, or an agent without the viewer: the tab says so and tries again when opened again.
      state.files = null;
      f.el.replaceChildren(empty("folder", _t("Arquivos indisponíveis"), humanError(e)[0]));
      return;
    }
    f.sources = res.sources;
    if (res.sources.length > 1) {
      const select = h("select", { class: "select", "aria-label": _t("Ver os arquivos de"), onchange: (e) => useSource(e.target.value, f.path) },
        ...res.sources.map((s) => h("option", { value: s.id, text: s.label })));
      picker.replaceChildren(field(_t("Ver os arquivos de"), select));
    }
    const start = want && res.sources.some((s) => s.id === want.source) ? want : { source: "folder", path: want && want.path };
    r.fileSource = null; r.fileLine = null;
    await useSource(start.source, start.path, want && want.line);
  })();
  return f.el;
}
/** One file in a dialog, on top of what is open (a diff, an execution). `prefer`: a task or release to read it from. */
async function fileDialog({ source, prefer, path, line, change }) {
  const pid = state.project.id;
  let d = $("fileDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "fileDialog", "aria-labelledby": "fileDialogTitle" }); document.body.append(d); }
  const viewer = fileViewer({ onBrowse: (s, p) => { d.close(); location.hash = filesHash(pid, s, p); } });
  const sub = h("span", { class: "xs muted" });
  const { x, head } = dialogHead(d, { title: path.split("/").pop(), id: "fileDialogTitle" });
  head.firstElementChild.append(sub);
  d.replaceChildren(head, h("div", { class: "dialog-body" }, viewer.el));
  if (!d.open) d.showModal();
  x.focus();
  try {
    if (!source) {
      const s = await api("GET", `/api/projects/${pid}/files/sources?${new URLSearchParams(prefer ? { prefer } : {})}`);
      source = s.selected;
      sub.textContent = (s.sources.find((x) => x.id === source) || {}).label || "";
    }
  } catch (e) { viewer.el.replaceChildren(errorCard(e, () => fileDialog({ source, prefer, path, line, change }))); return; }
  viewer.open(source, path, line, change ? { change, mode: "changes" } : {});
}
// Ids written in documents and notes (ADR-001, T-012, R3) open the item they name; one the server does not
// know (BL-02 of a backlog kept in the repository) opens the line of the file that defines it.
const REF_STOP = new Set(["ISO", "SHA", "UTF", "RFC", "CVE", "HTTP", "TLS", "SSL", "AES", "RSA", "MD", "ES", "PEP", "GPT", "WCAG", "IEC", "IEEE", "NBR", "COVID", "PT", "EN", "UTC", "GMT", "X", "Y", "AWS", "GCP"]);
/** Codes that also are common words (R2, H-1) count only when the project has that item; `before` is the text that comes first. */
function isRef(s, before = "") {
  if (!state.project || REF_STOP.has(s.split("-")[0])) return false;
  if (/^[A-Z]+-\d{2,}$/.test(s)) return true;
  if (/^R\d/.test(s) && /cloudflare\s*$/i.test(before)) return false;
  return itemExists(s);
}
function refLink(ref) {
  return h("button", { type: "button", class: "ref-link", title: _t("Abrir {0}", ref), onclick: (e) => openRef(ref, e.currentTarget) }, ref);
}
async function openRef(ref, button) {
  if (button) button.setAttribute("aria-busy", "true");
  try { if (!(await openItem(ref))) await openFileRef(ref); }
  catch (e) { fail(e); }
  finally { if (button) button.removeAttribute("aria-busy"); }
}
/** The line of the project's files that defines an id. */
async function openFileRef(ref) {
  const pid = state.project.id;
  // Where the text came from says where to look first: the task of the open dialog, or the source on screen.
  const v = state.stepsDialog, td = $("taskDialog");
  const ctxTask = td && td.open ? td.dataset.task : v && v.query && v.query.task;
  const prefer = ctxTask ? `task:${ctxTask}` : state.route && state.route.tab === "files" && state.files ? state.files.source : null;
  const s = await api("GET", `/api/projects/${pid}/files/sources?${new URLSearchParams(prefer ? { prefer } : {})}`);
  const order = [s.selected, ...s.sources.map((x) => x.id).filter((x) => x !== s.selected)];
  let hit = null, last = null;
  for (const source of order) {
    try { hit = await api("GET", `/api/projects/${pid}/files/find?${new URLSearchParams({ ref, source })}`); break; }
    catch (e) { last = e; if (e.status !== 404) break; }
  }
  if (!hit) throw last;
  fileDialog({ source: hit.source, path: hit.path, line: hit.line });
}
// ── Router ──
window.addEventListener("hashchange", () => route());
$("stopAll").addEventListener("click", stopAll);

// ── Page title and favicon ──
// The tab says where the person is ("Backlog · Loja Virtual") and, first, how many things need them.
const pageTitle = { needs: 0, last: "", icon: null };
function applyTitle() {
  const main = $("main");
  const h1 = main && !$("appView").hidden ? main.querySelector("h1") : null;
  const proj = state.route && state.route.name === "project" && state.project ? state.project.name : "";
  const section = state.route && state.route.name === "project" ? (($("localnav") && $("localnav").querySelector("[aria-current=page]")) || {}).textContent : "";
  const where = [section && section.trim(), proj || (h1 && h1.textContent.trim())].filter(Boolean).join(" · ");
  const t = `${pageTitle.needs ? `(${pageTitle.needs}) ` : ""}${where ? `${where} · ` : ""}Auto Pilot`;
  if (document.title !== t) document.title = t;
  drawFavicon(pageTitle.needs > 0);
}
/** The favicon gets a dot while something needs the person. */
function drawFavicon(dot) {
  if (pageTitle.icon === dot) return;
  pageTitle.icon = dot;
  const link = document.getElementById("favIcon");
  if (!link) return;
  if (!dot) { link.href = "/brand/favicon.png"; return; }
  const img = new Image();
  img.onload = () => {
    const c = document.createElement("canvas"); c.width = c.height = 64;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0, 64, 64);
    g.beginPath(); g.arc(50, 14, 12, 0, Math.PI * 2); g.fillStyle = "#D92D20"; g.fill(); g.lineWidth = 4; g.strokeStyle = "#FFFFFF"; g.stroke();
    if (pageTitle.icon) link.href = c.toDataURL("image/png");
  };
  img.src = "/brand/favicon.png";
}
new MutationObserver(() => { clearTimeout(pageTitle.t); pageTitle.t = setTimeout(applyTitle, 50); }).observe(document.getElementById("main") || document.body, { childList: true, subtree: false });
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  // #/p/<id>/step/<stepId> opens the project with that step's execution on top (links from the panel and the bell).
  // #/p/<id>/files/<source>/<path> opens a file in the Files tab.
  if (parts[0] === "p" && parts[1] && parts[2] === "files" && parts[3]) {
    const dec = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
    return { page: "project", id: parts[1], tab: "files", fileSource: dec(parts[3]), filePath: parts.slice(4).map(dec).join("/") || null };
  }
  // #/p/<id>/backlog/<seq> shows one release of the backlog; #/p/<id>/backlog/releases all of them.
  if (parts[0] === "p" && parts[1]) return { page: "project", id: parts[1], tab: TABS.some((t) => t[0] === parts[2]) ? parts[2] : "overview", step: parts[2] === "step" ? parts[3] : null,
    task: parts[2] === "task" && /^[TI]-\d{3,7}$/.test(parts[3] || "") ? parts[3] : null,
    release: parts[2] === "backlog" && /^\d+$/.test(parts[3] || "") ? Number(parts[3]) : null, allReleases: parts[2] === "backlog" && parts[3] === "releases",
    doc: (parts[2] === "docs" || parts[2] === "diagrams") && parts[3] ? (() => { try { return decodeURIComponent(parts[3]); } catch { return parts[3]; } })() : null,
    section: parts[2] === "settings" && parts[3] ? parts[3] : null };
  // #/inbox/<project>/<kind>[/<step>]: the Painel with that pending item open (links from the bell and e-mails).
  if (parts[0] === "inbox" && parts[1] && parts[2]) return { page: "dashboard", sel: `${parts[1]}/${parts[2]}/${parts[3] || ""}` };
  if (parts[0] === "projects") return { page: "projects", create: parts[1] === "new" };
  if (parts[0] === "machines" && isAdmin()) return { page: "machines", settings: true };
  // Each person's own Claude subscription (the old organization pages lead here too).
  if (parts[0] === "claude" || parts[0] === "orgs") return { page: "claude", settings: true };
  // Server settings live under #/settings/<section>; the old addresses (#/people, #/claude, #/updates) still work.
  // One person, opened from Pessoas.
  if (isAdmin() && parts[0] === "settings" && parts[1] === "people" && /^[0-9a-f-]{36}$/.test(parts[2] || "")) return { page: "people", settings: true, personId: parts[2] };
  if (parts[0] === "settings" && !parts[1]) return { page: "settings", settings: true };
  const section = parts[0] === "settings" ? parts[1] : parts[0];
  if ((parts[0] === "settings" || SETTINGS.some((x) => x.id === parts[0])) && adminSections().some((x) => x.id === section)) return { page: section, settings: true };
  return { page: "dashboard" };
}
async function route() {
  if (!state.me) return;
  const r = parseRoute();
  const prev = state.route; state.route = r;
  sendWatch();
  // A dialog belongs to the page it opened on.
  for (const d of document.querySelectorAll("dialog[open]")) if (d.id !== "confirmDialog") d.close();
  for (const a of document.querySelectorAll("[data-nav]")) {
    const on = a.dataset.nav === (r.settings ? "settings" : r.page);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  closeMenu(); closeUserMenu(false);
  appDockSync();
  const sameProject = prev && prev.page === "project" && r.page === "project" && prev.id === r.id && state.project;
  if (r.page !== "dashboard") stopDashboard();
  if (r.page === "dashboard") return renderDashboard(prev && prev.page === "dashboard");
  if (r.page === "projects") return renderProjects();
  if (r.page === "machines") return renderMachines();
  if (r.page === "people") return r.personId ? renderPerson(r.personId) : renderPeople();
  if (r.page === "updates") return renderUpdates(true);
  if (r.page === "tuning") return renderTuning();
  if (r.page === "execution") return renderExecution();
  if (r.page === "language") return renderLanguage();
  if (r.page === "theme") return renderTheme();
  if (r.page === "claude") return renderClaude();
  if (r.page === "settings") return renderSettings();
  if (sameProject) { renderProject(true); return openRouteStep(r); }
  await openProject(r.id);
  openRouteStep(r);
}
/** The step named in the address opens in its dialog; the address goes back to the overview. */
function openRouteStep(r) {
  if (r.task && state.project && state.project.id === r.id) { const key = r.task; r.task = null; openRef(key); return; }
  if (!r.step || !state.project || state.project.id !== r.id) return;
  const stepId = r.step;
  r.step = null;
  history.replaceState(null, "", `#/p/${r.id}/overview`);
  stepsDialog({ stepId });
}
function setView(...nodes) {
  nodes = nodes.filter(Boolean);
  const r = state.route;
  if (r && r.settings) nodes = settingsFrame(nodes);
  if (!r || r.page !== "project") recentNav();
  $("appView").dataset.page = r ? r.page === "project" ? `project-${r.tab}` : r.settings ? "settings" : r.page : "";
  // The runway belongs to the project on screen: gone on other pages and while another project loads.
  if (!r || r.page !== "project" || !state.project || state.project.id !== r.id) runwayHide();
  const view = $("view"), page = r && r.page === "dashboard" ? "dashboard" : location.hash;
  view.replaceChildren(...nodes);
  // A new page fades in once; live redraws of the same page (or a strip opening on the Painel) don't move.
  if (view.dataset.page !== page) {
    view.dataset.page = page;
    view.classList.remove("view-enter"); void view.offsetWidth; view.classList.add("view-enter");
    clearTimeout(setView.enter);
    setView.enter = setTimeout(() => view.classList.remove("view-enter"), 400);
  }
}
/**
 * The middle of the side menu: the sections of the open project, or the recent projects on the other pages.
 * spec: { items: [{ key, href, label, ic | dot, current, count }] }. Rebuilt only when something changed,
 * so live updates keep the focus where it is.
 */
function setLocalNav(spec) {
  const nav = $("localnav");
  const sig = JSON.stringify([LANG, spec.sig || "", spec.items.map((x) => [x.heading ?? x.href, x.label, !!x.current, x.count || 0, x.dot || ""])]);
  if (nav.dataset.sig === sig) return;
  nav.dataset.sig = sig;
  $("appView").dataset.local = String(!!spec.project);
  nav.setAttribute("aria-label", spec.project ? _t("Seções do projeto") : _t("Projetos recentes"));
  nav.replaceChildren(...spec.items.map((x) => x.heading !== undefined ? h("span", { class: x.heading ? "nav-group" : "nav-group nav-line", role: "presentation", text: x.heading })
    : h("a", { href: x.href, title: x.title || x.label, class: `side-link${x.sub ? " nav-sub" : ""}`, "data-section": x.key, "aria-current": x.current ? "page" : null },
      x.dot ? h("span", { class: `side-dot side-dot-${x.dot}`, "aria-hidden": "true" }) : icon(x.ic), h("span", { class: "nav-label", text: x.label }), x.count ? h("span", { class: "badge badge-muted nav-count", text: String(x.count) }) : null)));
}
const RECENT_PROJECTS = 8;
/** The projects with the latest activity, each with the color of its state. */
function recentNav() {
  // The Painel's data is fresher than the list loaded at the start.
  const now = new Map(((dash.data && dash.data.projects) || []).map((p) => [p.id, p]));
  const list = (state.projects || []).map((p) => ({ ...p, ...(now.get(p.id) || {}) }))
    .sort((a, b) => +new Date(b.lastActivity || b.created_at || 0) - +new Date(a.lastActivity || a.created_at || 0)).slice(0, RECENT_PROJECTS);
  setLocalNav({ sig: "recent", items: list.length ? [{ heading: _t("Recentes") }, ...list.map((p) => {
    const st = projectTone(p);
    return { key: p.id, href: `#/p/${p.id}/overview`, label: p.name, title: `${p.name} · ${st.label}`, dot: st.tone };
  })] : [] });
}
// Administração: an index of settings, and one page for each. It has a layout of its own, never the shape of a project.
const SETTINGS = [
  { id: "claude", label: _t("Provedor de modelos"), ic: "key", personal: true },
  { id: "theme", label: _t("Tema"), ic: "sun", personal: true },
  { id: "language", label: _t("Idioma"), ic: "globe", personal: true },
  { id: "machines", label: _t("Agentes"), ic: "server" },
  { id: "people", label: _t("Pessoas"), ic: "users" },
  { id: "tuning", label: _t("Notas mínimas"), ic: "shield" },
  { id: "execution", label: _t("Execução"), ic: "gauge" },
  { id: "updates", label: _t("Atualizações"), ic: "refresh" },
];
/** Sections the person sees: administrators all; everyone else only their own (provider, theme, language). */
const adminSections = () => SETTINGS.filter((x) => x.personal || isAdmin());
function settingsFrame(nodes) {
  const r = state.route;
  // One person goes back to Pessoas by the page's own button.
  const back = r.page === "settings" || r.personId ? null : h("a", { class: "adm-back", href: "#/settings" }, icon("chevron-left", "icon-sm"), _t("Administração"));
  return [h("div", { class: "adm" }, back, ...nodes)];
}
/** What each setting is worth now, read when the index opens: id → { text, bad }. */
const settingsValues = {
  claude: async () => state.me.provider ? { text: _t("Configurado") } : { text: _t("Falta configurar"), bad: true },
  theme: async () => ({ text: { light: _t("Claro"), dark: _t("Escuro") }[document.documentElement.dataset.theme] || _t("Automático") }),
  language: async () => ({ text: LANGS.find(([id]) => id === LANG)[1] }),
  machines: async () => {
    const ms = (await api("GET", "/api/machines")).filter((m) => !m.revoked_at), off = ms.filter((m) => !m.online).length;
    return !ms.length ? { text: _t("Nenhum agente"), bad: true } : off ? { text: _t("{0} de {1} offline", off, ms.length), bad: true } : { text: ms.length === 1 ? _t("1 online") : _t("{0} online", ms.length) };
  },
  people: async () => { const n = (await api("GET", "/api/users?offset=0")).counts.all; return { text: n === 1 ? _t("1 pessoa") : _t("{0} pessoas", n) }; },
  tuning: async () => { const s = await api("GET", "/api/admin/tuning"); return { text: DIMENSION_NAMES.some(([k]) => s.value.minimums[k] !== s.defaults.minimums[k]) ? _t("Ajustadas") : _t("Padrão") }; },
  execution: async () => { const n = (await api("GET", "/api/admin/execution")).maxParallel; return { text: n === 1 ? _t("1 passo por vez") : _t("{0} passos ao mesmo tempo", n) }; },
  updates: async () => { const s = await api("GET", "/api/admin/update"); return { text: !s.available ? _t("Indisponível") : !$("updateBtn").hidden ? _t("Nova versão") : s.current ? _t("Versão de {0}", fmtDate(s.current.date)) : "" }; },
};
function renderSettings() {
  const row = (x) => {
    const value = h("span", { class: "small muted adm-value", text: "\u00a0" });
    settingsValues[x.id]().then((v) => { value.textContent = v.text; if (v.bad) value.className = "small adm-value adm-bad"; }).catch(() => {});
    return h("li", {}, h("a", { class: "adm-row", href: `#/settings/${x.id}` }, h("span", { class: "adm-tile", "aria-hidden": "true" }, icon(x.ic)),
      h("span", { class: "adm-text" }, h("strong", { text: x.label }), value), icon("chevron-right", "icon-sm")));
  };
  const group = (title, items) => h("section", {}, h("h2", { text: title }), h("ul", { class: "adm-list" }, ...items.map(row)));
  const mine = SETTINGS.filter((x) => x.personal), server = SETTINGS.filter((x) => !x.personal);
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Administração") })),
    h("div", { class: `adm-groups${isAdmin() ? "" : " adm-one"}` }, group(_t("Sua conta"), mine), isAdmin() ? group(_t("Servidor"), server) : null));
  focusMain();
}
function focusMain() { $("main").focus({ preventScroll: true }); window.scrollTo(0, 0); }

// ── Dashboard ──
// The home page: what needs the user first (F pattern: top-left), then what runs, then every project at a glance.
const dash = { data: null, timer: null, pending: null };
function stopDashboard() { clearInterval(dash.timer); dash.timer = null; clearTimeout(dash.pending); dash.pending = null; }
/** Live updates arrive per step; the dashboard reloads at most every few seconds and every 30 s as a fallback. */
function dashboardPoke() {
  if (!state.route || state.route.page !== "dashboard" || dash.pending) return;
  dash.pending = setTimeout(() => { dash.pending = null; loadDashboard(); }, 3000);
}
async function loadDashboard() {
  try { dash.data = await api("GET", "/api/dashboard"); dash.error = null; liveCounts(dash.data); }
  catch (e) { dash.error = e; }
  if (state.route && state.route.page === "dashboard") drawDashboard();
}
async function renderDashboard(again) {
  stopDashboard();
  dash.sel = state.route.sel || null;
  if (!again || !dash.data) setView(h("h1", { class: "visually-hidden", text: _t("Painel") }), skeleton(5));
  await loadDashboard();
  dash.timer = setInterval(loadDashboard, 30_000);
  if (!again) focusMain();
}
const money = (n) => LANG === "en" ? `$${(Number(n) || 0).toFixed(2)}` : `US$ ${(Number(n) || 0).toFixed(2).replace(".", DECIMAL)}`;
/** Tokens of steps paid by a gateway or an API key, which have no cost here. */
const tokensText = (n) => {
  n = Number(n) || 0;
  if (n >= 1e6) return _t("{0} mi tokens", (n / 1e6).toFixed(1).replace(".", DECIMAL));
  if (n >= 1e3) return _t("{0} mil tokens", Math.round(n / 1e3));
  return `${n} tokens`;
};
const ago = (d) => d ? _t("há {0}", elapsed(d)) : "–";
function tile({ label, value, hint, tone, ic, href }) {
  const inner = [h("span", { class: "tile-head" }, icon(ic), h("span", { text: label })), h("strong", { class: "tile-value num", text: String(value) }), hint ? h("span", { class: "xs muted", text: hint }) : null];
  return href ? h("a", { class: `card tile tile-${tone || "plain"} card-interactive`, href }, ...inner) : h("div", { class: `card tile tile-${tone || "plain"}` }, ...inner);
}
const NEED = {
  decision: (n) => ({ ic: "hand", title: n.stage === "mockup_checkpoint" ? _t("Ver o mockup") : { release: _t("Aprovar a release"), rounds_exhausted: _t("Decidir como seguir"), confirm: _t("Confirmar documento") }[n.checkpointKind] || _t("Decisão pendente") }),
  question: (n) => ({ ic: "hand", title: _t("Responder perguntas: {0}", STEP_TYPE[n.stepType] || n.stepType) }),
  permission: (n) => ({ ic: "shield", title: _t("Autorizar um comando") }),
  start: (n) => ({ ic: "play", title: _t("Começar a release {0}", n.seq) }),
};
/** The address of one pending item: the Painel with it open. */
const needKey = (n) => `${n.projectId}/${n.kind}/${n.stepId || ""}`;
const needHref = (n) => `#/inbox/${needKey(n)}`;
/** An empty state directly under the page title: its heading is a second-level one. */
function topEmpty(...args) { const e = empty(...args); const h3 = e.querySelector("h3"); if (h3) h3.replaceWith(h("h2", { class: "h-empty", text: h3.textContent })); return e; }

/**
 * The open item of the inbox: its project's data is loaded into the page's state, so the same cards as in the
 * project (permission, questions, decision) answer it right here.
 */
const inbox = { key: null, node: null, loading: null };
async function loadInboxItem(n) {
  const key = needKey(n);
  if (inbox.key === key && inbox.node) return inbox.node;
  inbox.key = key; inbox.node = null;
  const job = (async () => {
    const pid = n.projectId;
    const [p, l, step] = await Promise.all([api("GET", `/api/projects/${pid}`), api("GET", `/api/projects/${pid}/lifecycle`),
      n.stepId ? api("GET", `/api/projects/${pid}/steps/${n.stepId}`) : null]);
    if (inbox.key !== key) return null;
    if (!state.project || state.project.id !== pid) { tabCache.clear(); state.steps = new Map(); pilot.loaded = null; }
    state.project = p; state.lifecycle = l;
    if (step) keepStep(step);
    return inboxCard(n);
  })();
  inbox.loading = job;
  try { inbox.node = await job; } catch (e) { inbox.node = errorCard(e, () => { inbox.key = null; drawDashboard(); }); }
  return inbox.node;
}
function inboxCard(n) {
  const pid = n.projectId;
  if (n.kind === "start") return planningCard(state.lifecycle) || card({}, empty("check-circle", _t("Já decidido"), _t("Esta decisão não está mais pendente.")));
  if (n.kind === "decision") {
    const cp = state.lifecycle && state.lifecycle.openCheckpoint;
    return cp ? renderCheckpoint(pid, cp) : card({}, empty("check-circle", _t("Já decidido"), _t("Esta decisão não está mais pendente.")));
  }
  const step = state.steps.get(n.stepId);
  const ask = step && step.asks.find((a) => !a.answered && (a.kind === "permission") === (n.kind === "permission"));
  return ask ? renderAsk(step, ask) : card({}, empty("check-circle", _t("Já respondido"), _t("Este pedido não está mais pendente.")));
}
/** j/k walk the inbox; Enter opens the project of the open item. */
document.addEventListener("keydown", (e) => {
  if (!state.route || state.route.page !== "dashboard" || !dash.data || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (document.querySelector("dialog[open]")) return;
  // In the order of the strips on screen.
  const list = towerBays(dash.data).wait.flatMap((x) => x.needs);
  if (!list.length || (e.key !== "j" && e.key !== "k")) return;
  const i = list.findIndex((n) => needKey(n) === dash.sel);
  const next = list[Math.min(list.length - 1, Math.max(0, i + (e.key === "j" ? 1 : -1)))];
  e.preventDefault();
  location.hash = needHref(next);
});

/** How far each phase is along the strip's route, in percent. */
const ROUTE_AT = { conception: 12, planning: 31, construction: 50, quality: 69, stable: 88, operate: 88 };
/**
 * The projects sorted into the bays of the control tower. What waits for the person comes first, whatever else the
 * project does; then what stopped, what moves, what is in the air (nothing left to do) and what never took off.
 */
function towerBays(d) {
  const bays = { wait: [], stop: [], run: [], air: [], idle: [] };
  const by = (list) => { const m = new Map(); for (const x of list) { if (!m.has(x.projectId)) m.set(x.projectId, []); m.get(x.projectId).push(x); } return m; };
  const needs = by(d.needsYou), flights = by(d.inFlight);
  for (const p of d.projects) {
    const x = { p, needs: needs.get(p.id) || [], flights: flights.get(p.id) || [] };
    bays[x.needs.length ? "wait" : p.running || p.queued ? "run" : p.paused || p.engine === "blocked" ? "stop"
      : !p.engine || p.engine === "idle" ? "idle" : p.engine === "done" ? "air" : "run"].push(x);
  }
  // The most urgent wait on top (the server's order); the other bays keep the latest activity first.
  const at = new Map(d.needsYou.map((n, i) => [needKey(n), i]));
  bays.wait.sort((a, b) => at.get(needKey(a.needs[0])) - at.get(needKey(b.needs[0])));
  return bays;
}
/** What the project does now, in a few words, and since when. */
function stripNow({ p, needs, flights }) {
  if (needs.length) return { text: needs.length > 1 ? _t("{0} e mais {1}", NEED[needs[0].kind](needs[0]).title, needs.length - 1) : NEED[needs[0].kind](needs[0]).title, when: needs[0].createdAt };
  const s = flights.find((f) => f.state !== "queued") || flights[0];
  if (s) { const what = s.taskKey ? (s.taskTitle || s.taskKey) : STEP_TYPE[s.type] || s.type; return { text: s.state === "queued" ? _t("Na fila: {0}", what) : what, when: s.createdAt }; }
  if (p.paused) return { text: _t("Pausado"), when: p.lastActivity };
  if (p.engine === "blocked") return { text: p.note ? humanFailure(p.note) : _t("Um passo falhou."), when: p.lastActivity };
  if (!p.engine || p.engine === "idle") return { text: "", when: null };
  if (p.engine === "done") return { text: _t("Pronto"), when: p.lastActivity };
  return { text: p.decision || p.questions || p.starting ? _t("Esperando outra pessoa") : PHASE_VERB[p.phase] || _t("Construindo"), when: p.lastActivity };
}
/** One project, one strip. A strip that waits for the person opens its answer right under it; the others open the project. */
function strip(x, tone) {
  const { p, needs } = x, now = stripNow(x), at = p.engine && p.engine !== "idle" ? ROUTE_AT[p.phase] || 12 : 0;
  const open = needs.some((n) => needKey(n) === dash.sel);
  const row = h("a", { class: "fstrip", "data-strip": p.id, href: open ? "#/" : needs.length ? needHref(needs[0]) : `#/p/${p.id}/overview`, "aria-expanded": needs.length ? String(open) : null },
    h("span", { class: `fstrip-tone fstrip-${tone}`, "aria-hidden": "true" }),
    h("span", { class: "fstrip-name" }, h("strong", { title: p.name, text: p.name }), h("span", { class: "small muted fstrip-sub", text: now.text })),
    h("span", { class: "fstrip-route", title: at ? PHASES[p.phase] || _t("Pronto") : _t("Não iniciado") }, h("span", { class: "fstrip-line" }, h("span", { class: "fstrip-done", style: `width:${at}%` }),
      h("img", { src: "/brand/ill/runway-plane.webp", alt: "", style: `left:${at || 9}%` }))),
    h("span", { class: "fstrip-now small", title: now.text }, h("span", { text: now.text })),
    h("span", { class: "fstrip-when xs muted num", text: now.when ? ago(now.when) : "" }),
    h("span", { class: "fstrip-go" }, icon(needs.length ? (open ? "chevron-up" : "chevron-down") : "chevron-right", "icon-sm")));
  if (!open) return h("li", {}, row);
  const current = needs.find((n) => needKey(n) === dash.sel);
  const pane = h("div", { class: "fstrip-pane", "aria-live": "polite" });
  if (inbox.key === needKey(current) && inbox.node) pane.append(inbox.node);
  else {
    pane.append(card({}, skeleton(3)));
    loadInboxItem(current).then((node) => { if (node && pane.isConnected && inbox.key === needKey(current)) pane.replaceChildren(node); });
  }
  return h("li", {}, row, h("div", { class: "fstrip-open" },
    h("div", { class: "row fstrip-tabs" },
      ...(needs.length > 1 ? needs.map((n) => h("a", { class: "chip", href: needHref(n), "aria-current": n === current ? "true" : null }, icon(NEED[n.kind](n).ic, "icon-sm"), NEED[n.kind](n).title)) : []),
      h("span", { class: "grow" }), iconLink(`#/p/${p.id}/overview`, "folder", _t("Abrir projeto"))),
    pane));
}

function drawDashboard() {
  const d = dash.data;
  if (!d) return setView(h("div", { class: "page-head" }, h("h1", { text: _t("Painel") })), errorCard(dash.error, () => loadDashboard()));
  const t = d.totals;
  // Nothing yet: the pre-flight checklist (model, machine, first project) instead of an empty page.
  if (!t.projects && (isAdmin() || !(state.me && state.me.provider))) {
    const left = (state.me && state.me.provider ? 0 : 1) + (isAdmin() ? (t.machinesOnline ? 0 : 1) + 1 : 0);
    return setView(h("div", { class: "page-head" }, h("div", { class: "stack-sm", style: "gap:var(--space-1)" }, h("h1", { text: greeting() }),
      h("span", { class: "muted", text: left === 1 ? _t("Falta um passo para o primeiro voo.") : _t("Faltam {0} passos para o primeiro voo.", left) }))), preflightCard(t));
  }
  if (!t.projects) return setView(h("h1", { class: "visually-hidden", text: _t("Painel") }), card({}, topEmpty("ill:empty-projects", _t("Nenhum projeto ainda"), _t("Quando alguém adicionar você a um projeto, o andamento aparece aqui."))));

  // The open item was answered: the next one of the same project takes its place.
  if (dash.sel && !d.needsYou.some((n) => needKey(n) === dash.sel)) {
    const next = d.needsYou.find((n) => n.projectId === dash.sel.split("/")[0]);
    dash.sel = next ? needKey(next) : null;
    history.replaceState(null, "", next ? needHref(next) : "#/");
  }
  if (!dash.sel) { inbox.key = null; inbox.node = null; }
  // Someone is writing an answer: the page waits for them.
  const focus = document.activeElement;
  if (dash.sel && focus && focus.closest(".fstrip-pane") && focus.matches("input, textarea, select") && inbox.key === dash.sel) return;

  const bays = towerBays(d);
  // The instruments: how many wait, move and stopped. Each one shows only its bay.
  const gauge = (id, ic, label) => h("button", { type: "button", class: `gauge gauge-${id}${bays[id].length ? "" : " gauge-zero"}`, "data-gauge": id, "aria-pressed": String(dash.only === id),
    onclick: () => { dash.only = dash.only === id ? null : id; drawDashboard(); } }, icon(ic), h("strong", { class: "num", text: String(bays[id].length) }), h("span", { class: "small muted", text: label }));
  const off = t.machines !== null && t.machinesOnline < t.machines;
  const bar = h("div", { class: "gauges" },
    gauge("wait", "hand", _t("esperando você")), gauge("run", "activity", _t("em andamento")), gauge("stop", "alert", bays.stop.length === 1 ? _t("parado") : _t("parados")),
    t.machines !== null ? h("a", { class: `gauge${off || !t.machines ? " gauge-off" : ""}`, href: "#/settings/machines" }, icon("server"), h("strong", { class: "num", text: `${t.machinesOnline}/${t.machines}` }), h("span", { class: "small muted", text: _t("agentes online") })) : null,
    h("span", { class: "grow" }),
    t.running ? h("button", { type: "button", class: "gauge gauge-end", onclick: stopAll }, icon("stop"), h("span", { class: "small", text: _t("Parar tudo") })) : null);
  const bay = (id, title) => bays[id].length && (!dash.only || dash.only === id) ? h("section", { class: `bay bay-${id}` },
    h("h2", {}, h("span", { class: `dot fstrip-${id}`, "aria-hidden": "true" }), title, h("span", { class: "muted num", text: String(bays[id].length) })),
    h("ul", {}, ...bays[id].map((x) => strip(x, id)))) : null;
  const list = [bay("wait", _t("Precisa de você")), bay("stop", _t("Parados")), bay("run", _t("Em andamento")), bay("air", _t("No ar")), bay("idle", _t("Não iniciados"))].filter(Boolean);
  const key = focus && $("view").contains(focus) ? focus.dataset.strip ? `[data-strip="${focus.dataset.strip}"]` : focus.dataset.gauge ? `[data-gauge="${focus.dataset.gauge}"]` : null : null;
  setView(h("div", { class: "tower" }, h("h1", { class: "visually-hidden", text: _t("Painel") }), bar, sinceCard(),
    ...(list.length ? list : [h("p", { class: "tower-none muted", text: _t("Nada aqui") })])));
  // The strips are new elements: the keyboard stays where it was.
  const again = key && $("view").querySelector(key);
  if (again) again.focus({ preventScroll: true });
}

/** The color and the word of a project's state, for the dots of the side menu. */
function projectTone(p) {
  const idle = !p.engine || p.engine === "idle";
  const tone = idle ? "idle" : p.decision || p.questions || p.starting ? "wait" : p.paused || (p.engine === "blocked" && !p.running) ? "stop" : p.engine === "done" && !p.running && !p.queued ? "air" : "run";
  return { tone, label: { idle: _t("Não iniciado"), wait: _t("Esperando decisão"), stop: p.paused ? _t("Pausado") : _t("Parado"), air: _t("Pronto"), run: PHASE_VERB[p.phase] || _t("Construindo") }[tone] };
}
/** One state per project, in the same words everywhere: Construindo, Esperando você, Pausado, Parado, Pronto. */
function projectState(p) {
  if (!p.engine || p.engine === "idle") return badge("idle", _t("Não iniciado"));
  if (p.paused) return badge("paused", _t("Pausado"));
  if (p.decision || p.questions) return badge("waiting", p.decision && !p.decision.mine ? _t("Esperando decisão") : _t("Esperando você"));
  if (p.starting) return badge("waiting", p.starting.mine ? _t("Esperando você") : _t("Em planejamento"));
  if (p.engine === "blocked") return badge("blocked", _t("Parado"));
  if (p.engine === "done") return badge("done", _t("Pronto"));
  return badge("running", `${PHASE_VERB[p.phase] || _t("Construindo")}`);
}
const PHASE_VERB = { conception: _t("Concebendo"), planning: _t("Planejando"), construction: _t("Construindo"), quality: _t("Testando"), stable: _t("Construindo"), operate: _t("Mantendo") };

// ── Projects ──
// The projects page can show a list, small cards or medium cards; the choice is kept in this browser.
const PROJECT_VIEWS = [
  { id: "list", label: _t("Lista"), ic: "list" },
  { id: "small", label: _t("Cards pequenos"), ic: "grid-small" },
  { id: "medium", label: _t("Cards médios"), ic: "grid" },
];
function projectsView() {
  const v = localStorage.getItem("autopilot.projectsView");
  return PROJECT_VIEWS.some((x) => x.id === v) ? v : "medium";
}
function viewPicker(current, onpick) {
  return h("div", { class: "segmented", role: "group", "aria-label": _t("Visualização") },
    ...PROJECT_VIEWS.map((v) => h("button", { type: "button", class: "seg-btn", "data-view": v.id, "aria-pressed": String(v.id === current), title: v.label, "aria-label": v.label,
      onclick: () => onpick(v.id) }, icon(v.ic), h("span", { class: "seg-label", text: v.label }))));
}
// A project's state, from the projects list itself (never the whole lifecycle per card).
function projectStatus(p) {
  if (!p.engine) return h("div", { class: "row" });
  // One state, the same words as the project page and the Painel.
  return h("div", { class: "row" }, projectState(p));
}
// Green: the project's agent is connected. Red: it is away. Grey: the project has no agent yet.
function agentInfo(a) {
  if (!a) return { cls: "dot-off", text: _t("Nenhum agente escolhido") };
  return a.online ? { cls: "dot-on", text: _t("Agente {0} conectado", a.hostname) }
    : { cls: "dot-down", text: _t("Agente {0} desconectado{1}", a.hostname, a.lastSeen ? _t(" · visto {0}", ago(a.lastSeen)) : "") };
}
function agentDot(p) {
  const i = agentInfo(p.agent);
  return h("span", { class: `dot ${i.cls}`, role: "img", "aria-label": i.text, title: i.text, "data-agent-dot": p.id });
}
function updateAgentDots(projectId) {
  const p = state.projects.find((x) => x.id === projectId);
  if (!p) return;
  const i = agentInfo(p.agent);
  for (const el of document.querySelectorAll(`[data-agent-dot="${projectId}"]`)) {
    el.className = `dot ${i.cls}`; el.title = i.text; el.setAttribute("aria-label", i.text);
  }
}
const rolesText = (p) => p.my_roles.length ? p.my_roles.map((r) => ROLES[r]).join(", ") : _t("Administrador");
function projectsBody(view, list) {
  if (view === "list") {
    return h("ul", { class: "card card-flush project-list", "aria-label": _t("Projetos") }, ...list.map((p) => h("li", {},
      h("a", { class: "project-row", href: `#/p/${p.id}` },
        h("span", { class: "project-row-name" }, h("span", { class: "name-line" }, agentDot(p), h("strong", { text: p.name })), p.description ? h("span", { class: "xs muted", text: p.description }) : null),
        projectStatus(p),
        // Roles only when they limit what the person can do (a manager sees nothing here).
        h("span", { class: "xs muted project-row-roles", text: p.my_roles.includes("manager") || !p.my_roles.length ? "" : rolesText(p) })))));
  }
  if (view === "small") {
    return h("div", { class: "grid-cards-sm" }, ...list.map((p) => h("a", { class: "card card-interactive card-sm", href: `#/p/${p.id}`, title: p.description || p.name },
      h("div", { class: "card-sm-title" }, h("div", { class: "name-line" }, agentDot(p), h("h2", { class: "h-card-sm", text: p.name })), h("span", { class: "xs muted mono", text: p.key })),
      projectStatus(p))));
  }
  return h("div", { class: "grid-2" }, ...list.map((p) => h("a", { class: "card card-interactive", href: `#/p/${p.id}` },
    h("div", { class: "row-between" }, h("div", { class: "name-line" }, agentDot(p), h("h2", { text: p.name })), h("span", { class: "badge badge-muted mono", text: p.key })),
    p.description ? h("p", { class: "muted small", text: p.description }) : null,
    projectStatus(p),
    h("p", { class: "xs muted", text: p.my_roles.length ? _t("Seus papéis: {0}", rolesText(p)) : _t("Você vê como administrador") }))));
}
const PROJECT_FILTERS = [["", _t("Todos")], ["decision", _t("Precisam de decisão")], ["running", _t("Em execução")], ["blocked", _t("Parados por problema")], ["quiet", _t("Sem atividade agora")]];
const PROJECTS_PAGE = 48;
/** The projects that match the search and filter, in the chosen order. */
function projectsShown(ui) {
  const norm = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const q = norm(ui.q.trim());
  const match = {
    "": () => true,
    decision: (p) => !!p.decision,
    running: (p) => !!(p.running || p.queued),
    blocked: (p) => p.engine === "blocked",
    quiet: (p) => !p.decision && !p.running && !p.queued && p.engine !== "blocked",
  }[ui.filter] || (() => true);
  const list = state.projects.filter((p) => match(p) && (!q || norm(p.name).includes(q) || norm(p.key).includes(q)));
  // What needs the person first, then the latest activity.
  const needs = (p) => (p.decision ? 2 : 0) + (p.engine === "blocked" ? 1 : 0);
  return ui.sort === "name" ? list.sort((a, b) => a.name.localeCompare(b.name, LOCALE))
    : list.sort((a, b) => needs(b) - needs(a) || +new Date(b.lastActivity || b.created_at || 0) - +new Date(a.lastActivity || a.created_at || 0));
}
function renderProjects() {
  if (!state.projectsUi) state.projectsUi = { q: "", filter: "", sort: "activity", shown: PROJECTS_PAGE };
  const ui = state.projectsUi;
  // The agents and the project states may have changed since the list was loaded: refresh them.
  api("GET", "/api/projects").then((list) => {
    let changed = false;
    for (const fresh of list) {
      const p = state.projects.find((x) => x.id === fresh.id);
      if (!p) continue;
      p.agent = fresh.agent; updateAgentDots(p.id);
      for (const k of ["phase", "engine", "decision", "running", "queued", "lastActivity"]) if (p[k] !== fresh[k]) { p[k] = fresh[k]; changed = true; }
    }
    if (changed && state.route.page === "projects") draw();
  }).catch(() => {});
  const canCreate = isAdmin();
  const formCard = canCreate ? newProjectForm() : null;
  // #/projects/new (the Painel's button and the command palette) opens the form right away.
  if (formCard) formCard.hidden = !state.route.create;
  const view = "list";
  const slot = h("div", { class: "stack" });
  // Search, filters and order show once there are enough projects to need them.
  const many = state.projects.length > 8;
  function draw() {
    const list = projectsShown(ui);
    const page = list.slice(0, ui.shown);
    const more = list.length > page.length ? h("div", { class: "row", style: "justify-content:center" },
      btn("", () => { ui.shown += PROJECTS_PAGE; draw(); }, { variant: "ghost", ic: "chevron-down", title: _t("Mostrar mais ({0})", list.length - page.length), ariaLabel: _t("Mostrar mais {0} projetos", list.length - page.length) })) : null;
    slot.replaceChildren(...(page.length ? [projectsBody(view, page), more].filter(Boolean) : [card({}, empty("folder", _t("Nenhum projeto encontrado"), ui.q ? _t("Tente outro nome ou chave.") : null))]));
  }
  const set = (patch) => { Object.assign(ui, patch, { shown: PROJECTS_PAGE }); draw(); };
  let tools = null;
  if (many) {
    const search = h("input", { class: "input", type: "search", value: ui.q, placeholder: _t("Nome ou chave"), "aria-label": _t("Buscar projetos") });
    let t = 0;
    search.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => set({ q: search.value }), 150); });
    const filter = h("select", { class: "select", "aria-label": _t("Mostrar projetos"), onchange: () => set({ filter: filter.value }) },
      ...PROJECT_FILTERS.map(([v, label]) => h("option", { value: v, text: label, selected: ui.filter === v })));
    const sort = h("select", { class: "select", "aria-label": _t("Ordem"), onchange: () => set({ sort: sort.value }) },
      h("option", { value: "activity", text: _t("Atividade recente"), selected: ui.sort === "activity" }), h("option", { value: "name", text: _t("Nome"), selected: ui.sort === "name" }));
    tools = h("div", { class: "toolbar", role: "search" }, search, filter, sort);
  }
  const head = h("div", { class: "page-head" },
    h("h1", { text: _t("Projetos") }),
    h("div", { class: "row" },
      canCreate ? btn(_t("Novo projeto"), () => { formCard.hidden = !formCard.hidden; if (!formCard.hidden) formCard.querySelector("input").focus(); }, { variant: "primary", ic: "plus" }) : null));
  if (state.projects.length) draw();
  const body = state.projects.length ? slot : card({}, topEmpty("ill:empty-projects", _t("Nenhum projeto ainda"),
    canCreate ? _t("Crie o primeiro projeto para descrever uma ideia e deixar o Auto Pilot conduzir a concepção.") : _t("Quando alguém adicionar você a um projeto, ele aparece aqui."),
    canCreate ? btn(_t("Criar projeto"), () => { formCard.hidden = false; formCard.querySelector("input").focus(); }, { variant: "primary", ic: "plus" }) : null));
  setView(head, formCard, tools, body);
  if (formCard && !formCard.hidden) formCard.querySelector("input").focus();
}
/**
 * Two steps: the name and the agent that runs the project, then its folder on that agent
 * (the agent's folders are suggested as the person types). The project is created with both.
 */
/** The strategies of a new project, with what each asks of reviews (cut-offs from the server). */
function levelOptions(initial = "standard") {
  let value = initial;
  const LEVELS = [
    ["prototype", _t("Econômico"), _t("Provas de conceito e mockups. O caminho mais curto até ver funcionando.")],
    ["standard", _t("Equilibrado"), _t("Pronto para uso real. Testes e revisão em cada tarefa.")],
    ["premium", _t("Máxima qualidade"), _t("Software maduro e de missão crítica.")],
  ];
  const opts = LEVELS.map(([k, label, desc]) => h("button", { type: "button", class: "option level-option", role: "radio", "aria-checked": String(k === value), "data-level": k,
    onclick: () => { value = k; for (const o of opts) o.setAttribute("aria-checked", String(o.dataset.level === value)); } },
    h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
    h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: label }), h("span", { class: "opt-desc", text: desc }),
      state.me && state.me.strategies && state.me.strategies[k] ? strategyMarks(state.me.strategies[k]) : null)));
  const el = h("div", { class: "field" }, h("span", { class: "label", id: "levelLabel", text: _t("Estratégia") }),
    h("div", { class: "options level-options", role: "radiogroup", "aria-labelledby": "levelLabel" }, ...opts));
  return { el, value: () => value };
}

function newProjectForm() {
  // The idea comes first: it is what the person came to do. Taking over code already in the folder needs none.
  const idea = h("textarea", { class: "textarea idea-input", name: "idea", rows: 4, placeholder: _t("O problema, quem usa e o que precisa fazer.") });
  let takeOver = false;
  const ideaLabel = h("label", { for: "newIdea", class: "idea-label", text: _t("O que você quer construir?") });
  idea.id = "newIdea";
  const example = (text, onpick) => h("button", { type: "button", class: "chip-example", onclick: onpick || (() => { takeOver = false; syncIdea(); idea.value = text; idea.focus(); }) }, text);
  const takeOverChip = example(_t("Continuar um projeto que já existe"), () => { takeOver = !takeOver; syncIdea(); idea.focus(); });
  const syncIdea = () => {
    ideaLabel.textContent = takeOver ? _t("O que você quer mudar (opcional)") : _t("O que você quer construir?");
    takeOverChip.setAttribute("aria-pressed", String(takeOver));
  };
  syncIdea();
  const ideaField = h("div", { class: "field idea-field" }, ideaLabel, idea,
    h("div", { class: "chip-examples" },
      example(_t("Um site de agendamento para um consultório, com lembrete por e-mail.")),
      example(_t("Uma API de estoque com entradas, saídas e alerta de estoque mínimo.")),
      takeOverChip));
  const level = levelOptions();
  const name = h("input", { class: "input", name: "name", required: true, autocomplete: "off" });
  const key = h("input", { class: "input mono", name: "key", pattern: "[a-z0-9][a-z0-9-]{1,39}", autocomplete: "off" });
  const slug = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  name.addEventListener("input", () => { if (!key.dataset.touched) key.value = slug(name.value); });
  key.addEventListener("input", () => { key.dataset.touched = "1"; });
  const keyField = field(_t("Nome curto"), key, _t("Letras minúsculas, números e hífen. Vira o nome das branches e pastas."));
  keyField.hidden = true;
  const sel = h("select", { class: "select", name: "agent" });
  const agentSlot = h("div", { class: "field" }, h("label", { text: _t("Agente") }), skeleton(1));
  let agents = [];
  const agentOf = () => agents.find((a) => a.id === sel.value);
  const loadAgents = async () => {
    try { agents = (await api("GET", "/api/machines")).filter((m) => !m.revoked_at); }
    catch (e) { agentSlot.replaceChildren(h("label", { text: _t("Agente") }), h("p", { class: "small", text: humanError(e)[0] })); return; }
    const first = agents.find((a) => a.online) || agents[0];
    sel.replaceChildren(...agents.map((a) => h("option", { value: a.id, text: `${a.hostname}${a.online ? "" : _t(" (offline)")}`, selected: a === first })));
    if (!agents.length) {
      agentSlot.replaceChildren(h("label", { text: _t("Agente") }), h("p", { class: "small row" }, _t("Nenhum agente pareado ainda."), iconLink("#/machines", "plus", _t("Adicionar agente"))));
    } else if (agents.length === 1) {
      // One agent: nothing to choose, it is just shown.
      agentSlot.replaceChildren(h("label", { text: _t("Agente") }), h("div", { class: "row" }, h("strong", { text: first.hostname }), first.online ? null : h("span", { class: "muted", text: _t("offline") })), sel);
      sel.hidden = true;
    } else {
      sel.id = "newProjectAgent";
      agentSlot.replaceChildren(h("label", { for: sel.id, text: _t("Agente") }), sel);
    }
  };

  let step = 1, picker = null;
  const back = btn(_t("Voltar"), () => show(1), { variant: "ghost" });
  const submit = btn(_t("Continuar"), null, { variant: "primary", type: "submit" });
  const one = h("div", { class: "stack" }, ideaField, h("div", { class: "form-grid" }, field(_t("Nome"), name), agentSlot, keyField), level.el);
  const two = h("div", { class: "form-grid" });
  const buttons = h("div", { class: "btn-group" });
  const cancel = btn(_t("Cancelar"), () => { form.hidden = true; show(1); }, { variant: "ghost" });
  function show(n) {
    step = n;
    one.hidden = n !== 1; two.hidden = n !== 2;
    submit.lastChild.textContent = n === 1 ? _t("Continuar") : _t("Decolar");
    buttons.replaceChildren(...(n === 1 ? [submit, cancel] : [submit, back]));
    if (n === 1) return;
    picker = folderPicker(agentOf, key.value || slug(name.value));
    two.replaceChildren(picker.field);
    picker.input.focus();
  }
  // A taken short name goes back to the first step, with a free suggestion filled in.
  const keyTaken = () => {
    show(1); keyField.hidden = false; key.value = `${slug(name.value)}-2`.slice(0, 40); key.focus();
    throw new Error(_t("Já existe um projeto com esse nome curto. Escolha outro."));
  };
  const form = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    if (!key.value) key.value = slug(name.value) || "projeto";
    if (step === 1) {
      if (!takeOver && idea.value.trim().length < 10) { toast(_t("Descreva a ideia com pelo menos 10 caracteres."), "error"); idea.focus(); return; }
      if (!agentOf()) { toast(_t("Escolha o agente que vai rodar o projeto."), "error"); return; }
      show(2);
      return;
    }
    const path = picker.value();
    const body = { key: key.value, name: name.value, machineId: sel.value, path };
    let created = null;
    const ok = await act(submit, async () => {
      if (!path) { picker.input.focus(); throw new Error(_t("Escolha uma pasta só deste projeto.")); }
      try { await api("POST", "/api/projects", { ...body, check: true }); }
      catch (err) { if (err.status === 409) keyTaken(); throw err; }
      // A folder the agent does not have yet is created only after the person confirms it.
      if (!(await picker.ensure(path))) return;
      try { created = await api("POST", "/api/projects", body); }
      catch (err) { if (err.status === 409) keyTaken(); throw err; }
      state.projects = await api("GET", "/api/projects");
    }, null);
    if (!ok || !created) return;
    if (!created.id) { toast(_t("Projeto criado.")); renderProjects(); return; }
    // An empty folder takes off from the idea right away; a folder with code asks how to start, with the idea kept.
    const pid = created.id, start = { idea: idea.value.trim(), preset: level.value(), takeOver };
    let started = false;
    if (!takeOver) {
      const ws = await workspaceScan(pid);
      if (ws.state === "empty") {
        started = await act(submit, () => api("POST", `/api/projects/${pid}/lifecycle/start`, { idea: start.idea, mode: "idea", preset: start.preset, language: LANG }), null);
      }
    }
    if (!started) sessionStorage.setItem(`autopilot.start.${pid}`, JSON.stringify(start));
    toast(started ? _t("Decolamos. O Cap. Tom começa com algumas perguntas sobre a ideia.") : _t("Projeto criado."));
    location.hash = `#/p/${pid}/overview`;
  } }, cardHead(_t("Novo projeto")), one, two, buttons);
  show(1);
  loadAgents();
  return form;
}

// ── Machines ──
// Executions in progress on each agent: shows whether it is in use right now. Kept current as steps move.
const machineActivitySlots = new Map();
function machineActivity(m) {
  if (m.revoked_at || (!m.running && !m.waiting)) return null;
  const line = m.waiting ? _t(" (+{0} na fila)", m.waiting) : "";
  return m.running
    ? badge("running", _t("{0} em andamento{1}", m.running, line), { title: _t("Execuções em andamento neste agente agora") })
    : badge("queued", _t("{0} na fila", m.waiting), { title: _t("Execuções esperando a vez") });
}
let machineActivityTimer = null;
function machineActivityPoke() {
  if (state.route.page !== "machines" || machineActivityTimer) return;
  machineActivityTimer = setTimeout(async () => {
    machineActivityTimer = null;
    let ms;
    try { ms = await api("GET", "/api/machines"); } catch { return; }
    if (state.route.page !== "machines") return;
    for (const m of ms) machineActivitySlots.get(m.id)?.replaceChildren(...[machineActivity(m)].filter(Boolean));
  }, 800);
}
/** How to install and pair an agent with a fresh pairing code (Agentes page and the project's "choose an agent" dialog). */
function pairingSteps(c) {
  return [
    h("p", { class: "small", text: _t("Copie e cole no terminal da máquina. O comando baixa o agente deste servidor (um binário único) e faz algumas perguntas: rodar como serviço ou só quando você iniciar, qual usuário roda o agente e onde ficam os projetos. Depois pareia a máquina. Só precisa de git.") }),
    h("span", { class: "eyebrow", text: _t("Linux e macOS") }),
    codeBlock(c.install.unix),
    disclosure("Windows (PowerShell, experimental)", [codeBlock(c.install.windows)]),
    disclosure(_t("Já tem o agente instalado?"), [codeBlock(`autopilot-agent pair ${c.serverUrl} ${c.code}`)]),
    h("p", { class: "small muted", text: _t("O código vale 10 minutos e só pode ser usado uma vez.") }),
  ];
}
async function renderMachines() {
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Agentes") })), card({}, skeleton(4)));
  let ms;
  try { ms = await api("GET", "/api/machines"); } catch (e) { fail(e); return setView(errorCard(e, renderMachines)); }
  if (state.route.page !== "machines") return;
  const pairOut = h("div", { hidden: true });
  // After a code is created: watch for the new machine, then "Pronto" closes the card and shows it in the list.
  const pairStatus = h("div", { class: "small", role: "status", "aria-live": "polite" });
  // Capt. Tom waits with the person: thinking while the code is unused, happy when the agent connects, worried when the code expires.
  const setPair = (mood, ...kids) => pairStatus.replaceChildren(tomWait(h("p", {}, ...kids), { mood, live: false }));
  let watching = 0;
  const done = btn(_t("Pronto"), () => { watching++; renderMachines(); }, { variant: "primary" });
  const watchPairing = async (known, until) => {
    const me = ++watching;
    setPair("tom-thinking", badge("pending", _t("Aguardando o agente…")), h("span", { class: "muted", text: _t(" Rode o comando na máquina; esta tela avisa quando o agente parear e conectar.") }));
    while (me === watching && state.route.page === "machines" && Date.now() < until + 60_000) {
      await new Promise((r) => setTimeout(r, 3000));
      if (me !== watching || state.route.page !== "machines") return;
      let list;
      try { list = await api("GET", "/api/machines"); } catch { continue; }
      const fresh = list.find((m) => !known.has(m.id));
      if (!fresh) continue;
      if (fresh.online) {
        setPair("tom-celebrating", badge("done", _t("Pareado e online")), h("span", {}, " ", h("strong", { text: fresh.hostname }), _t(" já está conectado. Clique em Pronto; depois escolha este agente nas Configurações de cada projeto.")));
        done.focus();
        return;
      }
      setPair("tom-thinking", badge("pending", _t("Pareado")), h("span", { class: "muted" }, " ", h("strong", { text: fresh.hostname }), _t(" foi registrado; aguardando o agente conectar…")));
    }
    if (me === watching && Date.now() >= until) setPair("tom-concerned", badge("failed", _t("Código expirado")), h("span", { class: "muted", text: _t(" Nenhum agente usou o código. Gere outro se precisar.") }));
  };
  const pairBtn = isAdmin() ? btn(_t("Adicionar agente"), async () => {
    await act(pairBtn, async () => {
      const c = await api("POST", "/api/pairing-codes", {});
      pairOut.hidden = false;
      pairOut.replaceChildren(card({ class: "card-attention" }, cardHead(_t("Instale o agente na máquina que vai executar os passos")),
        ...pairingSteps(c), pairStatus, h("div", { class: "row-between" }, h("span"), done)));
      watchPairing(new Set(ms.map((m) => m.id)), Date.parse(c.expiresAt) || Date.now() + 600_000);
    });
  }, { variant: "primary", ic: "plus" }) : null;
  const online = ms.filter((m) => m.online && !m.revoked_at).length;
  // Agents not on the version this server hands out update themselves when asked (when nothing runs there).
  const stale = ms.filter((m) => !m.revoked_at && m.outdated && !(m.update && m.update.state === "pending"));
  const updateAll = isAdmin() && stale.length > 1 ? btn(_t("Atualizar todos ({0})", stale.length), async () => {
    await act(updateAll, () => api("POST", "/api/machines/update", {}), _t("Os agentes se atualizam quando estiverem livres."));
    renderMachines();
  }, { ic: "download" }) : null;
  const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: _t("Agentes") }),
    h("p", { class: "muted small", text: _t("{0} de {1} online. Os agentes executam os comandos dos passos para os projetos atribuídos; o Cap. Tom roda no servidor.", online, ms.filter((m) => !m.revoked_at).length) })),
    h("div", { class: "row" }, updateAll, pairBtn));
  if (!ms.length) return setView(head, pairOut, card({}, empty("ill:agent-offline", _t("Nenhum agente pareado"),
    isAdmin() ? _t("Instale o agente com um comando copiado daqui. É um binário único que só precisa de git e conecta por um túnel só de saída.") : _t("Peça a um administrador para parear um agente."),
    pairBtn ? btn(_t("Gerar código de pareamento"), () => pairBtn.click(), { variant: "secondary" }) : null)));
  const list = h("ul", { class: "list" });
  const entries = [];
  machineActivitySlots.clear();
  for (const m of ms) {
    const st = m.revoked_at ? badge("rejected", _t("Revogado")) : m.online ? badge("done", "Online") : badge("failed", "Offline");
    // Projects choose their agent (Configurações of the project); here they are only listed, with their folder.
    const mine = m.projects || [];
    const badges = () => h("div", { class: "row xs" }, ...mine.map((p) => h("a", { class: "badge badge-muted", href: `#/p/${p.id}/settings`, title: _t("{0}: abrir as configurações do projeto", p.name) },
      h("span", { class: "mono", text: p.key }), h("span", { class: "muted", text: _t(" · pasta {0}", p.path || p.key) }))));
    // A busy agent serves many projects: their count, opened on demand.
    const projectsLine = !mine.length ? h("div", { class: "xs muted", text: _t("Nenhum projeto usa este agente. Escolha-o nas Configurações de um projeto.") })
      : mine.length <= 4 ? badges() : disclosure(_t("{0} projetos", mine.length), h("div"), { onopen: (box) => { if (!box.dataset.loaded) { box.dataset.loaded = "1"; box.replaceChildren(badges()); } } });
    const up = m.revoked_at ? null : m.update;
    const updateBtn = isAdmin() && !m.revoked_at && m.outdated && !(up && up.state === "pending") ? btn("", async () => {
      await act(updateBtn, () => api("POST", `/api/machines/${m.id}/update`, {}), m.online ? _t("O agente se atualiza assim que estiver livre.") : _t("O agente se atualiza quando conectar."));
      renderMachines();
    }, { variant: "ghost", size: "sm", ic: "download", title: up ? _t("Tentar de novo") : _t("Atualizar agente"), ariaLabel: up ? _t("Tentar atualizar de novo") : _t("Atualizar agente") }) : null;
    // Reiniciar: asks first only when steps run there (they would be cut).
    const restartBtn = isAdmin() && !m.revoked_at && m.online ? btn("", async () => {
      const go = (force) => api("POST", `/api/machines/${m.id}/restart`, { force });
      try { await go(false); }
      catch (e) {
        if (!(e && e.body && e.body.busy)) return fail(e);
        if (!(await confirmDialog({ title: _t("Reiniciar {0}?", m.hostname), text: _t("O agente está rodando passos agora. Eles serão interrompidos."), ok: _t("Reiniciar mesmo assim") }))) return;
        try { await go(true); } catch (e2) { return fail(e2); }
      }
      toast(_t("O agente está reiniciando."));
    }, { variant: "ghost", size: "sm", ic: "refresh", title: _t("Reiniciar agente"), ariaLabel: _t("Reiniciar o agente {0}", m.hostname) }) : null;
    // Current version always shown (short: "0.3.0+abc1234"); amber when it is not the one this server hands out.
    const version = m.agentVersion && !m.revoked_at ? h("span", {
      class: `badge ${m.outdated ? "badge-warning" : "badge-muted"} mono`,
      title: m.outdated ? _t("Versão do agente → versão nova") : _t("Versão do agente"),
    }, m.outdated ? `${shortVersion(m.agentVersion)} → ${shortVersion(m.latestVersion)}` : shortVersion(m.agentVersion)) : null;
    const updating = up && up.state === "pending" ? badge("running", m.online ? _t("Atualizando") : _t("Atualiza ao conectar"))
      : up && up.state === "failed" ? badge("failed", _t("Atualização falhou")) : null;
    const why = up && up.state === "failed" ? h("div", { class: "xs muted", text: up.error }) : null;
    // Steps at once on this agent: never unlimited; 2 is the recommended default.
    const parallel = isAdmin() && !m.revoked_at ? h("select", { class: "select select-sm", title: _t("Passos ao mesmo tempo neste agente"), "aria-label": _t("Passos ao mesmo tempo em {0}", m.hostname),
      onchange: async () => {
        const n = Number(parallel.value);
        if (!(await act(null, () => api("PUT", `/api/machines/${m.id}/parallel`, { maxParallel: n }), _t("{0} agora roda até {1} ao mesmo tempo.", m.hostname, n)))) parallel.value = String(m.maxParallel);
        else m.maxParallel = n;
      } },
      ...[1, 2, 3, 4, 6, 8, 12, 16].concat(m.maxParallel).filter((n, i, a) => a.indexOf(n) === i).sort((x, y) => x - y)
        .map((n) => h("option", { value: String(n), selected: n === m.maxParallel, text: n === 1 ? _t("1 por vez") : n === 2 ? _t("2 por vez (recomendado)") : _t("{0} por vez", n) }))) : null;
    const use = h("span", { style: "display:contents" }, machineActivity(m));
    machineActivitySlots.set(m.id, use);
    const li = h("li", {}, icon("server"), h("div", { class: "grow stack-sm", style: "flex:1 1 0;min-width:0" }, h("strong", { text: m.hostname }), projectsLine, why), h("div", { class: "row", style: "flex-shrink:0" }, use, parallel, version, updateBtn, restartBtn, updating, st));
    const removeBtn = isAdmin() ? btn(_t("Remover"), async () => {
      if (!(await confirmDialog({ title: _t("Remover {0}?", m.hostname), text: _t("O agente sai da lista, é desconectado e deixa os projetos que o usavam. O histórico dos passos que ele rodou continua. Para usá-lo de novo, será preciso instalar o agente com um novo código."), ok: _t("Remover agente") }))) return;
      if (await act(removeBtn, () => api("DELETE", `/api/machines/${m.id}`), _t("Agente removido."))) renderMachines();
    }, { variant: m.revoked_at ? "secondary" : "danger", size: "sm" }) : null;
    if (isAdmin() && m.revoked_at) li.append(removeBtn);
    if (isAdmin() && !m.revoked_at) {
      const revoke = btn(_t("Revogar"), async () => {
        if (!(await confirmDialog({ title: _t("Revogar {0}?", m.hostname), text: _t("O agente é desconectado na hora e não volta sozinho. Para usá-lo de novo, será preciso pareá-lo outra vez."), ok: _t("Revogar agente") }))) return;
        if (await act(revoke, () => api("POST", `/api/machines/${m.id}/revoke`, {}), _t("Agente revogado."))) renderMachines();
      }, { variant: "danger", size: "sm" });
      li.append(h("div", { style: "flex-basis:100%" }, disclosure(_t("Revogar ou remover"), [
        h("p", { class: "small muted", text: _t("Revogar desconecta o agente e o mantém na lista; remover também o tira da lista.") }),
        h("div", { class: "row" }, revoke, removeBtn)])));
    }
    entries.push({ m, li });
  }
  // Many agents: search by name and filter by state.
  const ui = state.machinesUi || (state.machinesUi = { q: "", filter: "" });
  const FILTERS = [["", _t("Todos")], ["busy", _t("Em uso")], ["online", _t("Conectados")], ["offline", _t("Desconectados")], ["outdated", _t("Desatualizados")], ["revoked", _t("Revogados")]];
  const match = { "": () => true, busy: (m) => !m.revoked_at && (m.running > 0 || m.waiting > 0), online: (m) => m.online && !m.revoked_at, offline: (m) => !m.online && !m.revoked_at, outdated: (m) => !m.revoked_at && m.outdated, revoked: (m) => !!m.revoked_at };
  const norm = (t) => (t || "").toLowerCase();
  const draw = () => {
    const shown = entries.filter(({ m }) => (match[ui.filter] || match[""])(m) && (!ui.q || norm(m.hostname).includes(norm(ui.q)) || (m.projects || []).some((p) => norm(p.key).includes(norm(ui.q)))));
    list.replaceChildren(...(shown.length ? shown.map((x) => x.li) : [h("li", { class: "small muted", text: _t("Nenhum agente com esse filtro.") })]));
  };
  let tools = null;
  if (ms.length > 8) {
    const search = h("input", { class: "input", type: "search", value: ui.q, placeholder: _t("Nome do agente ou projeto"), "aria-label": _t("Buscar agentes") });
    search.addEventListener("input", () => { ui.q = search.value.trim(); draw(); });
    const filter = h("select", { class: "select", "aria-label": _t("Mostrar agentes"), onchange: () => { ui.filter = filter.value; draw(); } },
      ...FILTERS.map(([v, t]) => h("option", { value: v, text: t, selected: ui.filter === v })));
    tools = h("div", { class: "toolbar", role: "search" }, search, filter);
  } else Object.assign(ui, { q: "", filter: "" });
  draw();
  setView(head, pairOut, tools, card({ class: "card-flush" }, list));
}

// ── People (server administrators) ──
const personHref = (id) => `#/settings/people/${id}`;
/** Where a person stands, in one badge: disabled, waiting for their first login, or active. */
function personAccessBadge(u) {
  if (u.disabled) return badge("rejected", _t("Desativado"));
  if (!u.signedIn) return badge("waiting", usesPassword(u) ? _t("Convite pendente") : _t("Nunca entrou"));
  return badge("done", _t("Ativo"));
}
async function renderPeople(again) {
  // Searched and paged on the server: a server can have thousands of accounts.
  const ui = state.peopleUi || (state.peopleUi = { q: "", filter: "", offset: 0 });
  if (!again) setView(h("div", { class: "page-head" }, h("h1", { text: _t("Pessoas") })), card({}, skeleton(4)));
  let page;
  const qs = new URLSearchParams({ offset: String(ui.offset), ...(ui.q ? { q: ui.q } : {}), ...(ui.filter ? { filter: ui.filter } : {}) });
  try { page = await api("GET", `/api/users?${qs}`); } catch (e) { fail(e); return setView(errorCard(e, renderPeople)); }
  if (state.route.page !== "people" || state.route.personId) return;
  state.people = page.items;
  const set = (patch) => { Object.assign(ui, patch); renderPeople(true); };
  const search = h("input", { class: "input", type: "search", value: ui.q, placeholder: _t("Nome ou e-mail"), "aria-label": _t("Buscar pessoas") });
  const searchForm = h("form", { role: "search", onsubmit: (e) => { e.preventDefault(); set({ q: search.value.trim(), offset: 0 }); } }, search,
    ui.q ? btn("", () => set({ q: "", offset: 0 }), { size: "sm", variant: "ghost", ic: "x", title: _t("Limpar busca"), ariaLabel: _t("Limpar busca") }) : null);
  const filter = h("select", { class: "select", "aria-label": _t("Mostrar"), onchange: () => set({ filter: filter.value, offset: 0 }) },
    ...[["", _t("Todas ({0})", page.counts.all)], ["admins", _t("Administradores ({0})", page.counts.admins)], ["disabled", _t("Desativadas ({0})", page.counts.disabled)]]
      .map(([v, t]) => h("option", { value: v, text: t, selected: ui.filter === v })));
  const rows = state.people.map((u) => h("tr", {},
    td(_t("Nome"), h("div", { class: "row" }, h("span", { class: "avatar", "aria-hidden": "true", text: initials(u.name) }),
      h("a", { href: personHref(u.id), text: u.name }),
      u.isAdmin ? h("span", { class: "badge badge-muted", text: _t("Administrador") }) : null,
      u.guest && authMode() === "oidc" ? h("span", { class: "badge badge-muted", text: _t("Convidado") }) : null)),
    td(_t("E-mail"), u.email),
    td(_t("Provedor"), u.subscription ? badge("done", _t("Configurado")) : badge("rejected", _t("Sem provedor"))),
    td(_t("Acesso"), personAccessBadge(u)),
    td("", iconLink(personHref(u.id), "edit", _t("Editar {0}", u.name)), "num")));
  const add = authMode() === "none" ? null : btn("", () => inviteDialog(), { variant: "primary", ic: "plus", title: _t("Convidar pessoa"), ariaLabel: _t("Convidar pessoa") });
  const lead = { oidc: _t("Quem entra pelo login único (SSO) ganha a conta no primeiro acesso. Convidados entram com e-mail e senha."),
    password: _t("Cada pessoa entra com e-mail e senha. Convide para gerar o link onde ela cria a senha."),
    none: _t("Este servidor roda sem login: quem usa esta máquina entra como administrador.") }[authMode()];
  setView(h("div", { class: "page-head" }, h("div", {}, h("h1", { text: _t("Pessoas") }),
    h("p", { class: "muted small", text: lead })), add),
    h("div", { class: "toolbar" }, searchForm, filter),
    card({ class: "card-flush" }, rows.length ? table([_t("Nome"), _t("E-mail"), _t("Provedor"), _t("Acesso"), ""], rows) : empty("users", _t("Ninguém encontrado"), ui.q ? _t("Tente outro nome ou e-mail.") : null),
      pager({ offset: page.offset, limit: page.limit, total: page.total, label: _t("pessoas"), onpage: (o) => set({ offset: o }) })));
  if (again && ui.q && document.activeElement === document.body) search.focus();
}

/** The link a guest opens to choose a password: shown once, to copy and send. */
function passwordLinkBox(r, text) {
  return h("div", { class: "stack-sm" }, h("p", { class: "small", text }),
    h("div", { style: "display:flex;gap:var(--space-2, 8px);align-items:center" }, h("input", { class: "input mono", style: "flex:1;min-width:0", readOnly: true, value: r.link, "aria-label": "Link", onfocus: (e) => e.target.select() }), copyButton(r.link)),
    h("p", { class: "xs muted", text: _t("Vale uma vez, até {0}.", fmtDate(r.expiresAt)) }));
}

/** Invites a guest: name, e-mail and whether they administer the server; answers with their link. */
function inviteDialog() {
  let d = $("inviteDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "inviteDialog", "aria-labelledby": "inviteTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Convidar pessoa"), id: "inviteTitle" });
  const name = h("input", { class: "input", required: true, maxLength: 120, autocomplete: "off" });
  const email = h("input", { class: "input", type: "email", required: true, maxLength: 254, autocomplete: "off" });
  const admin = h("input", { type: "checkbox" });
  const send = btn(_t("Gerar convite"), null, { variant: "primary", type: "submit", ic: "mail" });
  const body = h("div", { class: "dialog-body stack" }, field(_t("Nome"), name), field(_t("E-mail"), email),
    h("label", { class: "check" }, admin, h("span", { text: _t("Administra o servidor") })));
  const actions = h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close()), send);
  let made = null;
  d.replaceChildren(h("form", { onsubmit: async (e) => {
    e.preventDefault();
    await act(send, async () => { made = await api("POST", "/api/users/guests", { name: name.value.trim(), email: email.value.trim(), isAdmin: admin.checked }); });
    if (!made) return;
    body.replaceChildren(passwordLinkBox(made, _t("Envie este link para {0}. Ao abrir, a pessoa cria a senha e entra.", name.value.trim())));
    actions.replaceChildren(btn(_t("Concluir"), () => d.close(), { variant: "primary" }));
  } }, head, body, actions));
  d.addEventListener("close", () => { if (made && state.route.page === "people" && !state.route.personId) renderPeople(true); }, { once: true });
  d.showModal();
  name.focus();
}

/** One person: their details, access, password link (guests), model provider and removal. */
async function renderPerson(id, lastTest) {
  const back = iconLink("#/settings/people", "chevron-left", _t("Voltar para Pessoas"));
  if (!lastTest) setView(h("div", { class: "page-head" }, h("div", { class: "row" }, back, h("h1", { text: _t("Pessoa") }))), card({}, skeleton(4)));
  let u, sub;
  const rerender = (t) => renderPerson(id, t || true);
  try {
    u = await api("GET", `/api/users/${id}`);
    sub = await claudeCredentialCards(lastTest === true ? null : lastTest, rerender, { base: `/api/users/${id}/claude-credential`, who: u.name });
  } catch (e) { fail(e); return setView(errorCard(e, () => renderPerson(id))); }
  if (state.route.personId !== id) return;
  const me = u.id === state.me.user.id;

  // Details
  const name = h("input", { class: "input", required: true, maxLength: 120, value: u.name });
  const email = h("input", { class: "input", type: "email", required: true, maxLength: 254, value: u.email });
  const save = btn(_t("Salvar"), null, { variant: "primary", type: "submit", ic: "check" });
  const details = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    if (await act(save, () => api("PATCH", `/api/users/${id}`, { name: name.value.trim(), email: email.value.trim() }), _t("Dados salvos."))) rerender();
  } }, cardHead(_t("Dados")), field(_t("Nome"), name), field(_t("E-mail"), email), h("div", {}, save));

  // Access
  const admin = h("input", { type: "checkbox", checked: u.isAdmin, disabled: me });
  admin.addEventListener("change", async () => {
    if (!(await act(null, () => api("PATCH", `/api/users/${id}`, { isAdmin: admin.checked }), admin.checked ? _t("{0} agora administra o servidor.", u.name) : _t("{0} deixou de administrar o servidor.", u.name)))) admin.checked = !admin.checked;
  });
  const access = me ? null : btn(u.disabled ? _t("Reativar") : _t("Desativar"), async () => {
    if (!u.disabled && !(await confirmDialog({ title: _t("Desativar {0}?", u.name), text: _t("A pessoa sai na hora de todas as sessões e não consegue entrar de novo até ser reativada. Os papéis nos projetos ficam guardados."), ok: _t("Desativar") }))) return;
    if (await act(access, () => api("PATCH", `/api/users/${id}`, { disabled: !u.disabled }), u.disabled ? _t("Acesso reativado.") : _t("Acesso desativado."))) rerender();
  }, { variant: u.disabled ? "secondary" : "danger", size: "sm" });
  const linkOut = h("div", { "aria-live": "polite" });
  const linkBtn = usesPassword(u) ? btn(u.signedIn ? _t("Gerar link de nova senha") : _t("Gerar novo convite"), async () => {
    let r;
    if (await act(linkBtn, async () => { r = await api("POST", `/api/users/${id}/password-link`); }))
      linkOut.replaceChildren(passwordLinkBox(r, u.signedIn ? _t("Envie este link. A senha atual vale até a pessoa criar a nova.") : _t("Envie este link. O anterior deixou de valer.")));
  }, { size: "sm", ic: "key" }) : null;
  const accessCard = card({}, cardHead(_t("Acesso"), access),
    h("dl", { class: "kv" },
      h("dt", { text: _t("Situação") }), h("dd", {}, personAccessBadge(u)),
      h("dt", { text: _t("Entra com") }), h("dd", { text: authMode() === "none" ? _t("Sem login (localhost)") : !usesPassword(u) ? _t("Login único (SSO)") : u.guest && authMode() === "oidc" ? _t("E-mail e senha (convidado)") : _t("E-mail e senha") }),
      h("dt", { text: _t("Projetos") }), h("dd", { class: "num", text: String(u.projects) })),
    h("label", { class: "check" }, admin, h("span", { text: _t("Administra o servidor") })),
    linkBtn ? h("div", { class: "stack-sm" }, h("div", {}, linkBtn), linkOut) : null);

  // Removal
  const remove = me ? null : btn(_t("Remover"), async () => {
    if (!(await confirmDialog({ title: _t("Remover {0}?", u.name), text: _t("A conta e o provedor de modelos dela são apagados. Quem já participou de projetos não pode ser removido: desative o acesso."), ok: _t("Remover") }))) return;
    if (await act(remove, () => api("DELETE", `/api/users/${id}`), _t("Pessoa removida."))) location.hash = "#/settings/people";
  }, { variant: "danger", size: "sm", ic: "trash" });

  setView(h("div", { class: "page-head" }, h("div", { class: "row" }, back, h("h1", { text: u.name }))),
    details, accessCard, ...sub, remove ? card({}, cardHead(_t("Remover pessoa"), remove)) : null);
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
  if (more > 0) ul.append(h("li", {}, h("span", { class: "small muted", text: _t("e mais {0} commit(s)", more) })));
  return ul;
}
let updatePoll = null;
// ── Estratégia: models, effort, corrections and cut-offs of each project (server: tuning.ts) ──
// Levels, each shown with the real model behind it for this person's provider (state.me.models), so the page
// always says what runs. Nothing is left to "the provider's default".
const MODEL_LEVEL_NAMES = { strong: _t("Forte"), medium: _t("Médio"), fast: _t("Rápido") };
/** "claude-sonnet-5-5" (or a gateway's "system.ai.claude-sonnet-5-5") → "Sonnet 5.5"; other names as they are. */
function modelLabel(id) {
  const m = /(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?/i.exec(id || "");
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id || "";
}
/** A model level and its real model: "Médio · Sonnet 5.5". */
function levelLabel(k) {
  if (!MODEL_LEVEL_NAMES[k]) return k || "";
  const real = modelLabel(state.me && state.me.models && state.me.models[k]);
  return real ? `${MODEL_LEVEL_NAMES[k]} · ${real}` : MODEL_LEVEL_NAMES[k];
}
const modelNames = () => Object.fromEntries(Object.keys(MODEL_LEVEL_NAMES).map((k) => [k, levelLabel(k)]));
const EFFORT_NAMES = { low: _t("Baixo"), medium: _t("Médio"), high: _t("Alto"), xhigh: _t("Muito alto"), max: _t("Máximo") };
const DIMENSION_NAMES = [["security", _t("Segurança")], ["spec", _t("Especificação")], ["tests", _t("Testes")], ["testability", _t("Testabilidade")], ["a11y", _t("Acessibilidade")], ["default", _t("Demais dimensões")]];
/** The three strategies, by the quality preset each one sets: from a proof of concept to mission-critical software. */
const STRATEGIES = [
  { id: "prototype", ill: "economy", name: _t("Econômico"), desc: _t("Provas de conceito e mockups. Caminho curto, sem revisões.") },
  { id: "standard", ill: "balanced", name: _t("Equilibrado"), desc: _t("O dia a dia. Testes e revisão em cada tarefa.") },
  { id: "premium", ill: "max", name: _t("Máxima qualidade"), desc: _t("Software maduro e de missão crítica. Modelos fortes e notas altas.") },
];
/**
 * How a task flies under a project's strategy, drawn as a made-up map: each step is a city and each hand-off an air
 * route between two cities. A small plane leaves Tarefa, flies to the build and the review, takes the correction loop
 * once (failed, fixed, reviewed again) and lands at Aprovada; the routes stream in their direction. The names and
 * numbers are the live settings. With reduced motion the map stays still.
 */
function strategyFlow(v, climbs) {
  const lvl = levelLabel;
  const cities = {
    task: { x: 96, y: 196, title: _t("Tarefa"), sub: _t("código"), below: true },
    build: { x: 300, y: 92, title: lvl(v.models.build), sub: v.effort ? _t("constrói · esforço {0}", (EFFORT_NAMES[v.effort] || v.effort).toLowerCase()) : _t("constrói"), tone: "accent" },
    review: { x: 540, y: 150, title: _t("Revisão"), sub: _t("nota mínima {0}", v.cutoffs.gate) },
    done: { x: 800, y: 78, title: _t("Aprovada"), sub: _t("segue para o marco"), tone: "success" },
    fail: { x: 600, y: 282, title: _t("Reprovou?"), sub: _t("achados e notas"), tone: "danger", below: true },
    fix: { x: 340, y: 268, title: climbs ? _t("Sobe um degrau") : _t("Mesmo modelo"), sub: _t("corrige"), tone: "accent", below: true },
    you: { x: 870, y: 262, title: _t("Sua decisão"), sub: _t("se não passar"), tone: "attention", below: true },
  };
  return flightMap({
    label: _t("Plano de voo"), cities,
    routes: {
      go1: ["task", "build", -30], go2: ["build", "review", -26], land: ["review", "done", -28],
      down: ["review", "fail", -18, "map-route-bad"], back: ["fail", "fix", -26, "map-route-loop"], again: ["fix", "review", -30, "map-route-loop"],
      you: ["fail", "you", 22, "map-route-out"],
    },
    legs: ["go1", "go2", "down", "back", "again", "land"],
    note: ["again", v.escalation.reviewRounds === 1 ? _t("em 1 rodada") : _t("até {0} rodadas", v.escalation.reviewRounds)],
  });
}
/**
 * A made-up map of islands: cities joined by air routes that stream in their direction, and a small plane that flies
 * the legs in order. `routes` are [from, to, bend, class]; `legs`, the route names of the plane's trip, the last one
 * landing at its destination. With reduced motion the map stays still.
 */
function flightMap({ cities: C, routes, legs: trip_, label, note }) {
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, val] of Object.entries(attrs)) if (val !== null && val !== undefined) e.setAttribute(k, val);
    for (const c of kids) if (c) e.append(c);
    return e;
  };
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const DUR = "10s", FLY = 0.86; // the plane flies for 86% of the loop, then rests at Aprovada
  // A route is a gentle arc from one city to the next, bowed to one side.
  const arc = (a, b, bend) => {
    const p = C[a], q = C[b], mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2, dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy);
    return { p, q, c: { x: mx - (dy / len) * bend, y: my + (dx / len) * bend } };
  };
  const at = (r, t) => ({ x: (1 - t) ** 2 * r.p.x + 2 * (1 - t) * t * r.c.x + t * t * r.q.x, y: (1 - t) ** 2 * r.p.y + 2 * (1 - t) * t * r.c.y + t * t * r.q.y });
  const lengthOf = (r) => { let s = 0, a = r.p; for (let i = 1; i <= 24; i++) { const b = at(r, i / 24); s += Math.hypot(b.x - a.x, b.y - a.y); a = b; } return s; };
  const d = (r) => `M${r.p.x},${r.p.y} Q${r.c.x.toFixed(1)},${r.c.y.toFixed(1)} ${r.q.x},${r.q.y}`;
  const R = Object.fromEntries(Object.entries(routes).map(([k, [from, to, bend]]) => [k, arc(from, to, bend)]));

  const svg = el("svg", { class: "flow-map route-map", viewBox: "0 0 980 340", role: "img", "aria-label": label });
  // The land: a few soft islands on the sea, with faint meridians.
  svg.append(el("rect", { class: "map-sea", x: 0, y: 0, width: 980, height: 340, rx: 14 }));
  for (let x = 70; x < 980; x += 110) svg.append(el("path", { class: "map-grid", d: `M${x},0 Q${x + 18},170 ${x},340` }));
  for (let y = 60; y < 340; y += 80) svg.append(el("path", { class: "map-grid", d: `M0,${y} Q490,${y - 14} 980,${y}` }));
  for (const p of [
    "M30,150 C40,92 140,70 210,96 C262,116 250,170 214,214 C176,262 84,270 48,236 C22,212 24,180 30,150Z",
    "M222,40 C300,14 420,30 470,70 C512,104 470,136 410,140 C340,146 250,128 222,96 C206,76 206,52 222,40Z",
    "M440,118 C500,100 600,104 640,138 C676,168 650,206 596,214 C540,222 468,206 446,176 C430,154 428,128 440,118Z",
    "M690,40 C760,12 880,26 920,62 C950,92 914,130 856,134 C790,140 712,124 690,96 C676,76 676,50 690,40Z",
    "M250,230 C310,204 440,214 520,232 C600,250 690,248 760,226 C830,206 930,214 950,252 C966,290 900,322 820,324 C700,328 560,322 440,316 C340,312 262,300 240,272 C228,256 232,240 250,230Z",
  ]) svg.append(el("path", { class: "map-land", d: p }));

  // Air routes, streaming in their direction; the correction loop in the accent colour, the way out to a person dotted.
  const route = (r, cls) => svg.append(el("path", { d: d(r), class: `map-route ${cls || ""}`.trim() },
    still ? null : el("animate", { attributeName: "stroke-dashoffset", from: "24", to: "0", dur: "1.2s", repeatCount: "indefinite" })));
  for (const [k, [, , , cls]] of Object.entries(routes)) route(R[k], cls);
  if (note) {
    const mid = at(R[note[0]], 0.5);
    svg.append(el("text", { x: mid.x - 18, y: mid.y + 4, class: "flow-note map-label", "text-anchor": "end" }, note[1]));
  }

  // The plane's trip, as one path through the legs, and when (0..1 of the loop) it reaches each city.
  const legs = trip_.map((k) => [routes[k][1], R[k]]);
  const lens = legs.map(([, r]) => lengthOf(r)), total = lens.reduce((a, b) => a + b, 0);
  const start = routes[trip_[0]][0], land = legs.at(-1)[0];
  const visits = Object.fromEntries(Object.keys(C).map((k) => [k, k === start ? [0] : []]));
  let run = 0;
  legs.forEach(([city], i) => { run += lens[i]; visits[city].push((run / total) * FLY); });
  const trip = `M${C[start].x},${C[start].y} ` + legs.map(([, r]) => `Q${r.c.x.toFixed(1)},${r.c.y.toFixed(1)} ${r.q.x},${r.q.y}`).join(" ");

  for (const [k, n] of Object.entries(C)) {
    const g = el("g", { class: `map-city${n.tone ? " map-" + n.tone : ""}` });
    // A glow that lights up while the plane is in town (twice for the review); the destination keeps it on arrival.
    if (!still && visits[k].length) {
      const glow = el("circle", { class: "map-glow", cx: n.x, cy: n.y, r: 18, opacity: "0" });
      const times = [0], vals = ["0"];
      if (k === land) { times.push(FLY - 0.02, FLY, 0.99); vals.push("0", "1", "1"); }
      else for (const t of visits[k]) { const a = Math.max(times.at(-1) + 0.001, t - 0.02), b = Math.max(a + 0.001, t + 0.03), c = b + 0.05; times.push(a, b, c); vals.push("0", "1", "0"); }
      times.push(1); vals.push("0");
      glow.append(el("animate", { attributeName: "opacity", dur: DUR, repeatCount: "indefinite", keyTimes: times.map((t) => t.toFixed(3)).join(";"), values: vals.join(";") }));
      g.append(glow);
    }
    g.append(el("circle", { class: "map-dot", cx: n.x, cy: n.y, r: 7 }), el("circle", { class: "map-core", cx: n.x, cy: n.y, r: 2.5 }));
    const ty = n.below ? n.y + 24 : n.y - 28;
    g.append(el("text", { x: n.x, y: ty, class: "flow-title map-label", "text-anchor": "middle" }, n.title));
    g.append(el("text", { x: n.x, y: ty + 15, class: "flow-sub map-label", "text-anchor": "middle" }, n.sub));
    svg.append(g);
  }
  if (!still) {
    svg.append(el("g", { class: "flow-plane" },
      el("path", { d: "M-11,-1.6 L-3,-1.6 L-7,-9 L-3.5,-9 L4,-1.6 L10,-1.6 Q13,0 10,1.6 L4,1.6 L-3.5,9 L-7,9 L-3,1.6 L-11,1.6 L-13,4.5 L-15,4.5 L-13.5,0 L-15,-4.5 L-13,-4.5 Z" }),
      el("animateMotion", { dur: DUR, repeatCount: "indefinite", rotate: "auto", path: trip, keyPoints: "0;1;1", keyTimes: `0;${FLY};1`, calcMode: "linear" })));
  }
  return h("div", { class: "flow-wrap" }, svg);
}
/** How much Claude thinks under a strategy, as 1 to 3 fuel pumps. */
const EFFORT_WEIGHT = { low: 1, medium: 2, high: 3, xhigh: 3, max: 3 };
/** A strategy's minimum score and effort, at a glance. */
function strategyMarks(st) {
  const w = EFFORT_WEIGHT[st.effort] || 2;
  const label = _t("Esforço: {0}", EFFORT_NAMES[st.effort] || st.effort);
  return h("span", { class: "row strategy-marks" },
    h("span", { class: "badge badge-accent num", text: _t("Nota mínima {0}", st.cutoffs.gate) }),
    h("span", { class: "effort-fuel", role: "img", "aria-label": label, title: label },
      ...[1, 2, 3].map((n) => icon("fuel", n <= w ? "on" : "off"))));
}
/** Model levels and effort on a scale, for the proposal's before and after. */
const ADVICE_MODEL_LEVEL = { fast: 1, medium: 2, strong: 3 };
const ADVICE_EFFORT_LEVEL = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
/** What a proposal of strategy-advice.ts changes, in a few words. */
function adviceTitle(a) {
  if (a.what === "effort" || (a.change && a.change.what === "effort")) return _t("Subir o esforço para {0}?", EFFORT_NAMES[a.to ?? a.change.to]);
  const to = levelLabel(a.to ?? a.change.to);
  return a.work === "docs" ? _t("Usar o modelo {0} nos documentos?", to) : _t("Usar o modelo {0} no código?", to);
}
/**
 * A proposal to raise the model or effort, from first tries that keep failing in this project. The person accepts it
 * (the strategy changes) or turns it down (the history starts again).
 */
function adviceCard(a) {
  const why = a.work === "docs" ? _t("Os documentos não passaram na primeira revisão em {0} das últimas {1}.", a.fails, a.samples)
    : a.cause === "tests" ? _t("Os testes falharam na primeira tentativa em {0} dos últimos {1} marcos.", a.fails, a.samples)
    : a.cause === "build" ? _t("O build falhou na primeira tentativa em {0} dos últimos {1} marcos.", a.fails, a.samples)
    : _t("O código não alcançou a nota na primeira tentativa em {0} dos últimos {1} marcos.", a.fails, a.samples);
  const how = a.change.what === "model" ? _t("A correção com o modelo {0} resolveu {1}.", levelLabel(a.change.to), a.fixed) : "";
  const answer = (accept, b) => act(b, async () => {
    await api("POST", `/api/projects/${state.project.id}/advice`, { id: a.id, accept });
    await refreshLifecycle();
  }, accept ? _t("Estratégia ajustada.") : undefined);
  const yes = btn(_t("Ajustar"), () => answer(true, yes), { variant: "primary", ic: "check" });
  const no = btn(_t("Agora não"), () => answer(false, no), { variant: "ghost" });
  // Exactly what changes, drawn: today's model and effort, an arrow, the proposed ones (what changes stands out).
  const area = a.work === "docs" ? _t("Documentos") : _t("Código");
  const meter = (n, of, ic, label) => h("span", { class: "advice-meter", role: "img", "aria-label": label, title: label },
    ...Array.from({ length: of }, (_, k) => ic ? icon(ic, k < n ? "on" : "off") : h("span", { class: `advice-bar${k < n ? " on" : ""}`, style: `height:${6 + k * 4}px` })));
  const side = (row, label) => {
    const m = a[row].model, e = a[row].effort;
    const line = (k, name, value, gauge) => h("div", { class: `advice-line${row === "next" && a.now[k] !== a.next[k] ? " is-changed" : ""}` },
      h("span", { class: "advice-key", text: name }), h("strong", { text: value }), gauge);
    return h("div", { class: `advice-side advice-${row}` },
      h("div", { class: "advice-head" }, h("span", { class: "advice-when", text: label })),
      line("model", _t("Modelo"), levelLabel(m), meter(ADVICE_MODEL_LEVEL[m] ?? 3, 3, null, levelLabel(m))),
      line("effort", _t("Esforço"), EFFORT_NAMES[e] || e, meter(ADVICE_EFFORT_LEVEL[e] ?? 3, 5, "fuel", EFFORT_NAMES[e] || e)));
  };
  const table = h("div", { class: "advice-compare" }, side("now", _t("Hoje")), h("span", { class: "advice-arrow", "aria-hidden": "true" }, icon("chevron-right")), side("next", _t("Proposto")));
  return card({ class: "card-attention" }, cardHead(adviceTitle(a), h("span", { class: "row advice-area" }, icon(a.work === "docs" ? "file" : "code"), _t("Ajuste fino › {0}", area))),
    h("p", { text: `${why} ${how}`.trim() }),
    table,
    h("div", { class: "row", style: "justify-content:flex-end" }, no, yes));
}
/** Configurações › Estratégia: one choice that sets the project's path, models, effort, corrections and cut-offs. */
function settingsStrategy(l) {
  // A started project that came down to Econômico keeps its path: its card shows the strategy it runs.
  const pr = l.project, preset = l.strategyId || pr.quality_preset || "standard";
  const ready = (state.me && state.me.strategies) || {};
  const saved = l.strategy;
  const v = structuredClone(saved);
  const base = ready[preset] || saved;
  // Once started, a prototype leaves its short path only by "Passar para Equilibrado", and the others do not enter it.
  const started = pr.engine !== "idle";
  const locked = (id) => started && pr.quality_preset === "prototype" && id !== "prototype";
  const pick = async (id) => {
    if (id === preset || locked(id)) return;
    await settingsPatch({ preset: id }, async () => { await refreshLifecycle(); await reloadProjectHeader(); });
  };
  const options = h("div", { class: "options strategy-options", role: "radiogroup", "aria-label": _t("Estratégia") }, ...STRATEGIES.map((x) =>
    h("button", { type: "button", class: "option", role: "radio", "aria-checked": String(x.id === preset), disabled: locked(x.id),
      title: locked(x.id) ? _t("Use Passar para Equilibrado na Visão geral.") : undefined,
      onclick: () => pick(x.id) },
      h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
      h("img", { class: "ill strategy-ill", src: `/brand/ill/strategy-${x.ill}.webp`, alt: "", width: 96, height: 72, decoding: "async" }),
      h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: x.name }), h("span", { class: "opt-desc", text: x.desc }),
        ready[x.id] ? strategyMarks(ready[x.id]) : null))));

  // Adjustments over the chosen strategy, saved with the button; a field that differs from it is marked.
  const get = (path, o) => path.reduce((x, k) => x[k], o);
  const put = (path, val) => { path.slice(0, -1).reduce((x, k) => x[k], v)[path.at(-1)] = val; };
  const controls = [];
  const flowBox = h("div");
  // With the automatic adjustment on, a correction goes a step up (course.js).
  const course = courseData().data, climbs = !course || course.on;
  const mark = (el, path, show) => {
    const changed = get(path, v) !== get(path, base);
    el.classList.toggle("is-changed", changed);
    el.title = changed ? _t("Na estratégia: {0}", show(get(path, base))) : "";
  };
  const select = (path, names, label) => {
    const show = (m) => names[m] || m;
    const el = h("select", { class: "select", "aria-label": label }, ...Object.keys(names).map((m) => h("option", { value: m, text: show(m), selected: m === get(path, v) })));
    el.addEventListener("change", () => { put(path, el.value); mark(el, path, show); sync(); });
    mark(el, path, show); controls.push(el);
    return el;
  };
  const modelSelect = (path, label, blank) => select(path, blank ? { "": blank, ...modelNames() } : modelNames(), label);
  const num = (path, min, max, label) => {
    const el = h("input", { class: "input input-num", type: "number", min, max, step: 1, required: true, value: get(path, v), "aria-label": label });
    el.addEventListener("input", () => { if (el.value !== "" && el.checkValidity()) put(path, Number(el.value)); mark(el, path, String); sync(); });
    mark(el, path, String); controls.push(el);
    return el;
  };
  const adjust = h("div", { class: "stack-lg" },
    h("div", { class: "form-grid" },
      field(_t("Documentos"), modelSelect(["models", "docs"], _t("Documentos"))),
      field(_t("Código"), modelSelect(["models", "build"], _t("Código"))),
      field(_t("Revisões e gates"), modelSelect(["models", "review"], _t("Revisões e gates"))),
      field(_t("Resumos"), modelSelect(["models", "summary"], _t("Resumos"))),
      field(_t("Auditores críticos"), modelSelect(["models", "auditDeep"], _t("Auditores críticos"), _t("Igual às revisões"))),
      field(_t("Auditores leves"), modelSelect(["models", "auditLight"], _t("Auditores leves"), _t("Igual às revisões"))),
      field(_t("Esforço"), select(["effort"], EFFORT_NAMES, _t("Esforço"))),
      field(_t("Modelo nas correções dos documentos"), modelSelect(["escalation", "model"], _t("Modelo nas correções dos documentos"), _t("Não trocar")))),
    h("div", { class: "form-grid" },
      field(_t("Nota mínima dos documentos"), num(["cutoffs", "review"], 0, 100, _t("Nota mínima dos documentos"))),
      field(_t("Nota mínima dos gates"), num(["cutoffs", "gate"], 0, 100, _t("Nota mínima dos gates"))),
      field(_t("Rodadas antes de pedir decisão"), num(["escalation", "reviewRounds"], 1, 10, _t("Rodadas antes de pedir decisão"))),
      field(_t("Tentativas de resolver conflito"), num(["escalation", "conflictRounds"], 1, 10, _t("Tentativas de resolver conflito")))));
  const save = btn(_t("Salvar"), async () => {
    const bad = controls.find((c) => c.matches("input") && !c.checkValidity());
    if (bad) return bad.reportValidity();
    await settingsPatch({ strategy: v }, refreshLifecycle);
  }, { variant: "primary", ic: "check" });
  const reset = btn("", async () => { await settingsPatch({ strategy: base }, refreshLifecycle); },
    { variant: "ghost", ic: "undo", title: _t("Voltar aos valores da estratégia"), ariaLabel: _t("Voltar aos valores da estratégia") });
  function sync() {
    save.disabled = JSON.stringify(v) === JSON.stringify(saved);
    reset.disabled = JSON.stringify(saved) === JSON.stringify(base);
    flowBox.replaceChildren(strategyFlow(v, climbs));
  }
  sync();
  const custom = JSON.stringify(saved) !== JSON.stringify(base);
  return [...(l.advice || []).map(adviceCard), options,
    card({}, cardHead(_t("Plano de voo")), flowBox,
      disclosure(custom ? _t("Ajuste fino (em uso)") : _t("Ajuste fino"), h("div", { class: "stack-lg" }, adjust, h("div", { class: "row", style: "justify-content:flex-end" }, reset, save)), { open: custom }))];
}
// ── Administração › Notas mínimas: the minimum of each review dimension, for the whole server ──
async function renderTuning() {
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Notas mínimas") })), card({}, skeleton(3)));
  let s;
  try { s = await api("GET", "/api/admin/tuning"); } catch (e) { fail(e); return setView(errorCard(e, renderTuning)); }
  if (state.route.page !== "tuning") return;
  drawTuning(s);
}
function drawTuning(s) {
  const v = structuredClone(s.value), d = s.defaults;
  const inputs = DIMENSION_NAMES.map(([k, name]) => {
    const el = h("input", { class: "input input-num", type: "number", min: 0, max: 100, step: 1, required: true, value: v.minimums[k], "aria-label": name });
    const mark = () => { const changed = v.minimums[k] !== d.minimums[k]; el.classList.toggle("is-changed", changed); el.title = changed ? `Original: ${d.minimums[k]}` : ""; };
    el.addEventListener("input", () => { if (el.value !== "" && el.checkValidity()) v.minimums[k] = Number(el.value); mark(); sync(); });
    mark();
    return [el, field(name, el)];
  });
  const save = btn(_t("Salvar"), () => act(save, async () => {
    const bad = inputs.find(([el]) => !el.checkValidity());
    if (bad) { bad[0].reportValidity(); throw new Error(_t("Corrija o valor marcado.")); }
    drawTuning(await api("PUT", "/api/admin/tuning", v));
  }, _t("Salvo. Vale para os próximos passos.")), { variant: "primary", ic: "check" });
  const reset = btn(_t("Restaurar originais"), async () => {
    if (!(await confirmDialog({ title: _t("Voltar aos números originais?"), text: _t("As notas mínimas voltam aos valores de fábrica. Vale para os próximos passos."), ok: _t("Restaurar"), danger: false }))) return;
    await act(reset, async () => drawTuning(await api("DELETE", "/api/admin/tuning")), _t("Valores originais restaurados."));
  }, { variant: "secondary", ic: "undo" });
  function sync() {
    save.disabled = JSON.stringify(v) === JSON.stringify(s.value);
    reset.disabled = JSON.stringify(s.value) === JSON.stringify(d) && JSON.stringify(v) === JSON.stringify(d);
  }
  sync();
  setView(h("div", { class: "page-head" }, h("div", { class: "stack-sm", style: "gap:var(--space-1)" }, h("h1", { text: _t("Notas mínimas") }),
      h("p", { class: "muted", text: _t("Uma revisão só passa com cada dimensão na sua nota mínima. Modelos e rigor ficam na estratégia de cada projeto.") }))),
    card({}, h("div", { class: "form-grid" }, ...inputs.map(([, f]) => f))),
    h("div", { class: "row", style: "justify-content:flex-end" }, reset, save));
}
// ── Execução: how many tasks the server runs at once ──
async function renderExecution() {
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Execução") })), card({}, skeleton(2)));
  let s;
  try { s = await api("GET", "/api/admin/execution"); } catch (e) { fail(e); return setView(errorCard(e, () => renderExecution())); }
  if (state.route.page !== "execution") return;
  const max = h("input", { class: "input input-num", type: "number", min: 1, max: s.limit, required: true, value: s.maxParallel });
  const save = btn(_t("Salvar"), null, { variant: "primary", type: "submit" });
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Execução") })),
    h("form", { class: "card stack", onsubmit: async (e) => {
      e.preventDefault();
      await act(save, async () => {
        const r = await api("PUT", "/api/admin/execution", { maxParallel: Number(max.value) });
        max.value = r.maxParallel;
      }, _t("Paralelismo salvo."));
    } }, cardHead(_t("Paralelismo")),
      h("div", { class: "form-grid" }, field(_t("Tarefas ao mesmo tempo"), max, _t("Vale para o servidor inteiro, de 1 a {0}. As demais esperam na fila.", s.limit))),
      h("div", { class: "row" }, save)));
}

// Theme: automatic (system), light or dark; applied before paint by theme.js.
function renderTheme() {
  const cur = () => document.documentElement.dataset.theme || "auto";
  const opt = (id, label, ic) => h("button", { type: "button", class: "option", role: "radio", "aria-checked": String(id === cur()), onclick: (e) => {
    if (id === "auto") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = id;
    try { localStorage.setItem("autopilot.theme", id); } catch {}
    for (const b of e.currentTarget.parentNode.children) b.setAttribute("aria-checked", String(b === e.currentTarget));
    announce(_t("Tema: {0}.", label));
  } }, h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }), icon(ic), h("span", { class: "opt-label", text: label }));
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Tema") })),
    card({}, h("div", { class: "options", role: "radiogroup", "aria-label": _t("Tema") }, opt("auto", _t("Automático"), "monitor"), opt("light", _t("Claro"), "sun"), opt("dark", _t("Escuro"), "moon"))));
  focusMain();
}

// Language: English by default, or Português (Brasil); changing it reloads the page.
function renderLanguage() {
  const opt = (id, label) => h("button", { type: "button", class: "option", role: "radio", lang: id, "aria-checked": String(id === LANG), onclick: () => setLang(id) },
    h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }), h("span", { class: "opt-label", text: label }));
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Idioma") })),
    card({}, h("div", { class: "options", role: "radiogroup", "aria-label": _t("Idioma") }, opt("en", "English"), opt("pt-BR", "Português (Brasil)"))));
  focusMain();
}

async function renderUpdates(check) {
  clearTimeout(updatePoll);
  setView(h("div", { class: "page-head" }, h("h1", { text: _t("Atualizações") })), card({}, skeleton(4)));
  let s;
  try { s = await api("GET", "/api/admin/update"); } catch (e) { fail(e); return setView(errorCard(e, () => renderUpdates())); }
  if (state.route.page !== "updates") return;
  const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: _t("Atualizações") }),
    h("p", { class: "muted small", text: _t("Busca a versão mais recente do Auto Pilot no repositório git do servidor, instala as dependências e reinicia. As migrações do banco rodam quando o servidor volta; se a versão nova não subir, o servidor volta sozinho para a anterior.") })));
  if (!s.available) return setView(head, alertBox("warning", "alert", _t("Atualização indisponível"), h("span", { class: "small", text: _t("Este servidor não foi iniciado a partir de um checkout git com atualização configurada.") })));
  const job = s.job;
  if (job.phase === "waiting") return renderUpdateWaiting(head, s);
  if (job.phase === "updating" || job.phase === "restarting" || (s.pending && job.phase !== "failed")) return renderUpdateProgress(head, s);

  const notes = [];
  if (!s.enabled) notes.push(alertBox("warning", "alert", _t("Atualização pela interface desligada"), h("span", { class: "small", text: _t("O servidor roda com AUTOPILOT_UPDATES=off. Atualize pela linha de comando ou remova essa variável.") })));
  if (s.problem) notes.push(alertBox("danger", "alert", _t("Não foi possível ler o repositório do servidor"), h("span", { class: "small mono", text: s.problem })));
  if (s.dirty && s.dirty.length) notes.push(alertBox("warning", "alert", _t("Há arquivos alterados à mão no servidor"),
    h("span", { class: "small", text: _t("A atualização só roda num checkout limpo, para não apagar essas mudanças. Desfaça-as ou faça commit delas no repositório.") }),
    h("span", { class: "xs mono", text: s.dirty.slice(0, 8).join(", ") })));
  const r = s.lastResult;
  if (r && r.ok) notes.push(alertBox("success", "check-circle", _t("Última atualização concluída"), h("span", { class: "small" }, _t("De "), h("span", { class: "mono", text: shortSha(r.from) }), _t(" para "), h("span", { class: "mono", text: shortSha(r.to) }), _t(" em {0}.", fmtDate(r.finishedAt)))));
  if (r && !r.ok) notes.push(alertBox("danger", "x-circle", r.rolledBack ? _t("A última atualização falhou e o servidor voltou para a versão anterior") : _t("A última atualização falhou"),
    h("span", { class: "small" }, _t("Em {0}, para ", fmtDate(r.finishedAt)), h("span", { class: "mono", text: shortSha(r.to) }), r.rolledBack ? _t(". Nada mudou no servidor.") : "."),
    r.error ? disclosure(_t("Detalhes do erro"), [codeBlock(r.error, { copy: true, log: true })]) : null));

  const cur = s.current;
  const installed = card({}, cardHead(_t("Versão instalada")),
    cur ? h("dl", { class: "kv" },
      h("dt", { text: "Commit" }), h("dd", {}, h("span", { class: "mono", text: shortSha(cur.sha) }), ` · ${cur.subject}`),
      h("dt", { text: _t("Data") }), h("dd", { text: fmtDate(cur.date) }),
      h("dt", { text: "Branch" }), h("dd", { class: "mono", text: s.branch || "?" }),
      h("dt", { text: _t("Repositório") }), h("dd", { class: "mono", text: s.remote || "?" }),
      h("dt", { text: _t("Dependências") }), h("dd", { class: "mono", text: s.install || _t("não instala") }))
      : h("p", { class: "small muted", text: _t("Versão desconhecida.") }));

  const out = h("div", { class: "stack" });
  const checkBtn = btn(_t("Procurar atualizações"), () => doCheck(), { variant: "secondary", ic: "refresh", disabled: !!s.problem });
  const latest = card({}, cardHead(_t("Versão mais recente"), checkBtn), out);
  const showCheck = (c) => {
    if (!c) { out.replaceChildren(h("p", { class: "small muted", text: _t("Clique em Procurar atualizações para buscar a última versão no repositório.") })); return; }
    const when = h("p", { class: "xs muted", text: _t("Verificado em {0}.", fmtDate(c.at)) });
    if (c.ahead > 0) { out.replaceChildren(alertBox("warning", "alert", _t("O servidor tem commits que não estão no repositório"), h("span", { class: "small", text: _t("{0} commit(s) locais. A atualização só avança a versão e não mistura histórico; resolva isso no servidor.", c.ahead) })), when); return; }
    if (c.behind === 0) { out.replaceChildren(h("div", { class: "row" }, badge("done", _t("Atualizado")), h("span", { class: "small", text: _t("O servidor já está na versão mais recente.") })), when); return; }
    const go = btn(_t("Atualizar agora"), () => doApply(go, c), { variant: "primary", ic: "play", disabled: !s.enabled || (s.dirty && s.dirty.length > 0) });
    out.replaceChildren(...[
      h("div", { class: "row-between" }, h("div", { class: "row" }, badge("waiting", `${c.behind} ${c.behind === 1 ? _t("commit novo") : _t("commits novos")}`),
        h("span", { class: "small" }, _t("até "), h("span", { class: "mono", text: shortSha(c.target) }))), go),
      commitList(c.commits, c.behind - c.commits.length), when].filter(Boolean));
  };
  async function doCheck() {
    const ok = await act(checkBtn, async () => { const c = await api("POST", "/api/admin/update/check", {}); s.lastCheck = c; showCheck(c); });
    if (!ok && !s.lastCheck) showCheck(null);
  }
  async function doApply(button, c) {
    const n = s.runningSteps || 0;
    const ok = await confirmDialog({ title: _t("Atualizar o Auto Pilot?"), danger: false,
      text: n
        ? _t("{0}. O servidor espera {1}, sem começar passos novos, e então atualiza e reinicia.", n === 1 ? _t("Há 1 passo em andamento") : _t("Há {0} passos em andamento", n), n === 1 ? _t("ele terminar") : _t("eles terminarem"))
        : _t("O servidor avança {0} commit(s), instala as dependências se mudaram e reinicia. A página fica indisponível por alguns segundos.", c.behind),
      ok: n ? _t("Atualizar quando terminarem") : _t("Atualizar e reiniciar") });
    if (!ok) return;
    let started = false;
    await act(button, async () => {
      try { await api("POST", "/api/admin/update/apply", {}); started = true; }
      catch (e) { if (e.status === 409 && /mais recente/.test(e.message)) { await doCheck(); return; } throw e; }
    });
    if (started) renderUpdates();
  }
  // Opening the page checks right away; re-renders after an action don't.
  const autoCheck = check && !s.problem;
  if (autoCheck && !s.lastCheck) out.replaceChildren(h("p", { class: "small muted", text: _t("Procurando atualizações…") }));
  else showCheck(s.lastCheck);
  setView(head, ...notes, installed, latest);
  if (autoCheck) doCheck();
}
/** A graceful update waiting for the running steps; "Forçar" restarts now and interrupts them. */
function renderUpdateWaiting(head, s) {
  const n = s.runningSteps || 0;
  const target = s.lastCheck && s.lastCheck.target;
  const force = btn(_t("Forçar agora"), async () => {
    const cur = s.runningSteps || 0;
    const ok = await confirmDialog({ title: _t("Forçar a atualização?"), ok: _t("Forçar agora"),
      text: cur ? _t("{0} como falho{1}.", cur === 1 ? _t("O passo em andamento será interrompido e fica") : _t("Os {0} passos em andamento serão interrompidos e ficam", cur), cur === 1 ? "" : "s") : _t("O servidor atualiza e reinicia agora.") });
    if (!ok) return;
    await act(force, () => api("POST", "/api/admin/update/force", {}));
    renderUpdates();
  }, { variant: "danger", ic: "play" });
  const cancel = btn(_t("Cancelar"), async () => {
    await act(cancel, () => api("POST", "/api/admin/update/cancel", {}), _t("Atualização cancelada."));
    renderUpdates();
  }, { variant: "secondary", ic: "x" });
  setView(head, card({ class: "card-attention" }, cardHead(_t("Esperando os passos terminarem"), badge("waiting", _t("aguardando"))),
    tomWait([h("p", { class: "small" }, _t("{0}. Nenhum passo novo começa; o servidor atualiza{1}", n === 1 ? _t("1 passo em andamento") : _t("{0} passos em andamento", n), target ? _t(" para ") : ""),
      target ? h("span", { class: "mono", text: shortSha(target) }) : null, _t(" e reinicia assim que terminarem.")),
    s.waitingOnPeople ? h("p", { class: "small muted", text: s.waitingOnPeople === n
      ? (n === 1 ? _t("Ele espera uma resposta de alguém.") : _t("Todos esperam uma resposta de alguém."))
      : _t("{0} {1} uma resposta de alguém.", s.waitingOnPeople, s.waitingOnPeople === 1 ? _t("deles espera") : _t("deles esperam")) }) : null],
    { mood: "tom-thinking", size: "md" }),
    h("div", { class: "row" }, force, cancel)));
  const poll = async () => {
    if (state.route.page !== "updates") return;
    let next;
    try { next = await api("GET", "/api/admin/update"); } catch { updatePoll = setTimeout(poll, 2000); return; }
    if (next.job.phase !== "waiting") return renderUpdates();
    if (next.runningSteps !== s.runningSteps || next.waitingOnPeople !== s.waitingOnPeople) return renderUpdateWaiting(head, next);
    updatePoll = setTimeout(poll, 2000);
  };
  clearTimeout(updatePoll);
  updatePoll = setTimeout(poll, 2000);
}
const updateSeen = new Map();
/** The update as four stages, from what its log says so far. */
function updateStepper(s) {
  const log = (s.job.log || []).join("\n");
  const failed = /falhou:/.test(log);
  const stages = [
    [_t("Baixar a versão nova"), /avançando de/.test(log)],
    [_t("Instalar dependências"), /instalando dependências|dependências sem mudança/.test(log) && /reiniciando|dependências sem mudança/.test(log)],
    [_t("Reiniciar o servidor"), s.job.phase === "restarting" && false],
    [_t("Conferir se a versão nova subiu"), false],
  ];
  let current = stages.findIndex(([, done]) => !done);
  if (s.job.phase === "restarting") current = 2;
  // The log has no times: each stage's end is when this page first saw it done.
  const began = s.job.startedAt || null;
  const rows = stages.map(([label], i) => {
    const st = i < current ? "ok" : i === current ? (failed ? "fail" : "running") : "todo";
    const key = `${began}:${i}`;
    if (st === "ok" && !updateSeen.has(key)) updateSeen.set(key, Date.now());
    const end = st === "ok" ? updateSeen.get(key) : null;
    return { end, live: st === "running", el: h("li", { class: `tl-item tl-${st}` }, h("span", { class: "tl-dot", "aria-hidden": "true" }, st === "running" ? h("span", { class: "spinner" }) : icon(st === "ok" ? "check" : st === "fail" ? "x" : "circle", "icon-sm")),
      h("div", { class: "tl-body" }, h("p", { class: "tl-title", text: label }), st === "fail" ? h("p", { class: "tl-meta", text: _t("A atualização falhou. Ative o modo detalhado para ver o log.") }) : null),
      h("span", { class: "tl-side" }, tmWhen(end))) };
  });
  return h("ol", { class: "timeline" }, began ? tlEdge("start", began) : null, ...withGaps(rows, began));
}
function renderUpdateProgress(head, s) {
  const phase = s.job.phase === "restarting" ? _t("Reiniciando o servidor") : _t("Atualizando");
  const target = s.pending ? s.pending.to : s.lastCheck && s.lastCheck.target;
  setView(head, card({ class: "card-attention" }, cardHead(phase, badge("running", s.job.phase === "restarting" ? _t("reiniciando") : _t("em andamento"))),
    tomWait(h("p", { class: "small" }, _t("Indo para "), h("span", { class: "mono", text: shortSha(target) }), _t(". Esta página recarrega sozinha quando o servidor voltar.")), { size: "md" }),
    h("div", { class: "row-between" }, h("span", { class: "eyebrow", text: state.verbose ? "Log" : _t("Etapas") }), verboseSwitch()),
    state.verbose ? (s.job.log && s.job.log.length ? codeBlock(s.job.log.join("\n"), { copy: false, log: true }) : h("p", { class: "small muted", text: _t("Sem registro ainda.") })) : updateStepper(s)));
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
    if (n.current && target && n.current.sha === target) { toast(_t("Auto Pilot atualizado. Recarregando a página.")); setTimeout(() => location.reload(), 1200); return; }
    renderUpdates();
  };
  updatePoll = setTimeout(poll, 1500);
}

// ── Each person's own model provider (subscription, API key or gateway) ──
// Errors a step fails with when its payer has no provider, or it refused the token (model-provider.ts); old wording included.
const CREDENTIAL_ERROR = /Sem provedor de modelos|O provedor de modelos recusou|Sem subscrição do Claude|A API da Anthropic recusou o token/;
/** What to do about a credential error: the page with this person's own provider. */
function credentialFix(text) {
  if (!text || !CREDENTIAL_ERROR.test(text)) return null;
  return h("div", {}, h("a", { class: "btn btn-secondary btn-sm", href: "#/claude" }, icon("key"), _t("Abrir meu provedor de modelos")));
}
/** The project's warning while this person, who moves it, has no provider of their own. */
function credentialBanner() {
  const p = state.project;
  if (!p || p.claude_ready !== false || !(can("run_steps") || can("confirm_checkpoints"))) return null;
  return alertBox("danger", "key", _t("Você está sem provedor de modelos"),
    h("span", { class: "small", text: _t("O que você iniciar neste projeto vai falhar até você configurar o seu.") }),
    h("div", {}, h("a", { class: "btn btn-primary btn-sm", href: "#/claude" }, icon("key"), _t("Configurar"))));
}

const LEVEL_NAMES = [["strong", _t("Modelo forte")], ["medium", _t("Modelo médio")], ["fast", _t("Modelo rápido")]];
/** Per kind: what the token is called and what it looks like. */
const TOKEN_FIELD = {
  subscription: ["Token", "sk-ant-oat01-…"],
  anthropic_api: [_t("Chave da API"), "sk-ant-api03-…"],
  databricks: [_t("Token de acesso pessoal"), "dapi…"],
  litellm: [_t("Chave"), "sk-…"],
  custom: ["Token", ""],
};
const URL_FIELD = {
  databricks: [_t("Endereço do workspace"), "dbc-1234.cloud.databricks.com"],
  litellm: [_t("Endereço"), "https://litellm.exemplo.com"],
  custom: [_t("Endereço"), "https://gateway.exemplo.com"],
};

/** This person's model provider: its state, a test, the models per level, and the form to set or change it. */
async function claudeCredentialCards(lastTest, rerender, { base = "/api/me/claude-credential", who = null } = {}) {
  // who: the person's name when an administrator manages someone else's provider.
  // lastTest "run": the provider was just saved, so Testar starts by itself.
  const runNow = lastTest === "run";
  if (runNow) lastTest = null;
  const fails = who ? _t("O que {0} iniciar nos projetos", who) : _t("O que você iniciar nos projetos");
  const [c, kinds] = await Promise.all([api("GET", base), api("GET", "/api/model-provider-kinds")]);
  const kindOf = (k) => kinds.find((x) => x.kind === k) || kinds[0];
  const k = c.configured ? kindOf(c.kind) : null;
  const oauth = c.configured && c.auth === "oauth";
  const testOut = h("div", { class: "stack-sm", "aria-live": "polite" });
  // Databricks with OAuth: the person signs in again themselves (never an administrator for them).
  const signInAgain = (size = "sm") => oauth && !who ? btn(_t("Entrar de novo"), (e) => beginSignIn(e.currentTarget, c.baseUrl), { variant: "secondary", size, ic: "key" }) : null;
  const resultBox = (t) => alertBox(t.ok ? "success" : "danger", t.ok ? "check-circle" : "x-circle", t.ok ? _t("Provedor funcionando") : _t("O provedor não funcionou"),
    h("span", { class: "small", text: t.message }), ...(t.notes || []).map((n) => h("span", { class: "small", text: n })), t.detail ? disclosure(_t("Detalhes"), [codeBlock(t.detail, { copy: true, log: true })]) : null,
    // Only a refused token or sign-in is fixed by signing in again; a 403 (budget, a model not allowed) is not.
    !t.ok && t.reason === "auth" ? h("div", {}, signInAgain()) : null);
  // A level on a model that failed the last Testar: the best models that answered, for the person to confirm.
  const suggestOut = h("div", { "aria-live": "polite" });
  const showSuggest = (sug) => {
    if (!sug || who) return suggestOut.replaceChildren();
    const names = Object.fromEntries(LEVEL_NAMES);
    const use = btn(_t("Usar estes modelos"), async () => {
      if (await act(use, () => api("PUT", base, { kind: c.kind, models: sug.models }), _t("Modelos salvos."))) rerender();
    }, { variant: "primary", size: "sm", ic: "check" });
    const other = btn(_t("Escolher outros"), () => { const el = $(`model-${sug.changed[0]}`); if (el) { el.scrollIntoView({ block: "center" }); el.focus(); } }, { variant: "secondary", size: "sm" });
    suggestOut.replaceChildren(alertBox("warning", "alert", _t("Usar estes modelos?"),
      h("dl", { class: "kv" }, ...sug.changed.map((l) => [h("dt", { text: names[l] }),
        h("dd", {}, h("span", { class: "mono", text: sug.models[l] }), " ", h("span", { class: "xs muted", text: _t("no lugar de {0}", c.models[l]) }))])),
      h("div", { class: "btn-group" }, use, other)));
  };
  const showTest = (t) => testOut.replaceChildren(...(t ? [resultBox(t)] : []));
  const testBtn = btn(_t("Testar"), () => runTest(), { variant: "secondary", ic: "refresh", disabled: !c.configured, title: _t("Roda o Claude Code por este provedor (usa alguns tokens)") });

  // Testar shows each check as it runs, like a task's steps.
  const STEP_NAMES = { access: oauth ? _t("Login no Databricks") : _t("Acesso ao provedor"), reply: _t("Resposta do Claude Code"), ...Object.fromEntries(LEVEL_NAMES) };
  // A gateway's step per model: the model's name, and which levels use it.
  const levelsOf = (m) => LEVEL_NAMES.filter(([l]) => c.models && c.models[l] === m).map(([, n]) => n).join(", ");
  const stepItem = (s) => {
    const st = s.state === "running" ? "running" : s.state === "ok" ? "ok" : "fail";
    const perModel = !STEP_NAMES[s.id] && s.model === s.id;
    return h("li", { class: `tl-item tl-${st}` }, h("span", { class: "tl-dot", "aria-hidden": "true" }, st === "running" ? h("span", { class: "spinner" }) : icon(st === "ok" ? "check" : "x", "icon-sm")),
      h("div", { class: "tl-body" }, h("p", { class: `tl-title${perModel ? " mono" : ""}`, text: STEP_NAMES[s.id] || s.id }),
        s.state === "fail" && s.note ? h("p", { class: "tl-meta", text: s.note })
          : perModel ? (levelsOf(s.id) ? h("p", { class: "tl-meta", text: levelsOf(s.id) }) : null)
          : s.model ? h("p", { class: "tl-meta mono", text: s.model }) : null),
      h("span", { class: "tl-side" }, tmWhen(s.end)));
  };
  async function runTest() {
    if (testBtn.disabled) return;
    testBtn.setAttribute("aria-busy", "true"); testBtn.disabled = true;
    const steps = new Map(), began = Date.now();
    const list = h("ol", { class: "timeline", "aria-label": _t("Etapas do teste") });
    // Each check's end is when its answer came; the line between two says how long it took.
    const draw = (end) => list.replaceChildren(tlEdge("start", began), ...withGaps([...steps.values()].map((x) => ({ el: stepItem(x), end: x.end || null, live: x.state === "running" })), began),
      ...(end ? [tmGap([...steps.values()].reduce((m, x) => x.end || m, began), end), tlEdge("end", end, began)] : []));
    testOut.replaceChildren(list);
    let result = null;
    try {
      const r = await fetch(`${base}/test`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/x-ndjson" }, body: "{}" });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j.error || ""), { status: r.status }); }
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.step) { const was = steps.get(m.step.id); steps.set(m.step.id, { ...m.step, end: m.step.state === "running" ? null : was && was.end || Date.now() }); draw(); }
          if (m.result) result = m.result;
        }
      }
    } catch (err) { result = { ok: false, message: humanError(err)[0] }; }
    finally { if (testBtn.isConnected) { testBtn.removeAttribute("aria-busy"); testBtn.disabled = false; } }
    result = result || { ok: false, message: _t("O teste parou sem resposta.") };
    if (steps.size) draw(Date.now());
    testOut.replaceChildren(...(steps.size ? [list] : []), resultBox(result));
    showSuggest(result.suggest);
  }

  const removeBtn = c.configured ? btn(_t("Remover"), async () => {
    if (!(await confirmDialog({ title: _t("Remover o provedor?"), text: _t("{0} passa a falhar até um novo provedor ser salvo.", fails), ok: _t("Remover provedor") }))) return;
    if (await act(removeBtn, () => api("DELETE", base), _t("Provedor removido."))) rerender();
  }, { variant: "danger", size: "sm" }) : null;
  // Databricks with OAuth: leave the sign-in, so the next one starts from nothing.
  const signOutBtn = oauth && !c.signedOut ? btn(_t("Sair"), async () => {
    if (!(await confirmDialog({ title: _t("Sair do Databricks?"), text: who ? _t("Os passos de {0} esperam até {1} entrar de novo.", who, who) : _t("Os seus passos esperam e continuam sozinhos depois que você entrar de novo."), ok: _t("Sair") }))) return;
    if (await act(signOutBtn, () => api("POST", `${base}/oauth/sign-out`, {}), _t("Você saiu do Databricks."))) rerender();
  }, { variant: "secondary", size: "sm", ic: "logout" }) : null;
  // The provider refused for good (a budget ran out): the steps pause until someone continues.
  const resumeBtn = c.paused ? btn(_t("Continuar"), async () => {
    if (await act(resumeBtn, () => api("POST", `${base}/resume`, {}), _t("Os passos continuam."))) rerender();
  }, { variant: "primary", size: "sm", ic: "play" }) : null;
  const current = card({}, cardHead(who ? _t("Provedor de modelos") : _t("Seu provedor"), oauth && !c.expired ? signInAgain(undefined) : null, signOutBtn, testBtn, removeBtn),
    c.paused ? alertBox("warning", "pause", who ? _t("Os passos de {0} estão pausados", who) : _t("Seus passos estão pausados"),
      h("span", { class: "small", text: _t("Nada mais vai ao provedor. Continue quando o limite for liberado ou a permissão for dada; os passos seguem de onde pararam.") }),
      c.paused.note ? h("span", { class: "small muted", text: c.paused.note }) : null,
      h("div", { class: "btn-group" }, resumeBtn)) : null,
    oauth && c.expired ? alertBox(c.signedOut ? "warning" : "danger", "key", c.signedOut ? (who ? _t("{0} saiu do Databricks", who) : _t("Você saiu do Databricks")) : _t("O login do Databricks expirou"),
      h("span", { class: "small", text: who ? _t("Os passos de {0} esperam até {1} entrar de novo.", who, who) : _t("Os seus passos esperam e continuam sozinhos depois que você entrar de novo.") }),
      who ? null : h("div", {}, btn(_t("Entrar com Databricks"), (e) => beginSignIn(e.currentTarget, c.baseUrl), { variant: "primary", size: "sm", ic: "key" }))) : null,
    !c.configured ? alertBox("danger", "alert", _t("Nenhum provedor configurado"), h("span", { class: "small", text: _t("{0} falha até o provedor ser salvo.", fails) }))
      : h("dl", { class: "kv" },
        h("dt", { text: _t("Tipo") }), h("dd", { text: k.label }),
        k.gateway ? [h("dt", { text: _t("Endereço") }), h("dd", { class: "mono", text: c.baseUrl })] : null,
        oauth ? [h("dt", { text: _t("Acesso") }), h("dd", { text: _t("Login OAuth") })] : [h("dt", { text: "Token" }), h("dd", { class: "mono", text: c.tokenHint })],
        c.check && !lastTest ? [h("dt", { text: _t("Último teste") }), h("dd", {}, badge(c.check.ok ? "done" : "rejected", c.check.ok ? _t("Funcionou") : _t("Falhou"), { title: c.check.note || "" }), " ", fmtDate(c.check.at))] : null),
    testOut, suggestOut);
  showTest(lastTest);
  showSuggest(c.suggest);
  if (runNow && c.configured) setTimeout(runTest, 0);

  // The model per level, picked from what the gateway offers.
  // Fills each level with the best model the provider offers (left out: the ones the last test saw fail); saving stays with the person.
  let autoPick = null;
  const autoBtn = btn("", () => autoPick && autoPick(), { variant: "ghost", size: "sm", ic: "sparkle", disabled: true, title: _t("Escolher os modelos automaticamente"), ariaLabel: _t("Escolher os modelos automaticamente") });
  const modelsCard = c.configured && k.gateway && !(oauth && c.expired) ? card({}, cardHead(_t("Modelos"), autoBtn)) : null;
  if (modelsCard) {
    const body = h("div", { class: "stack" }, skeleton(3));
    modelsCard.append(body);
    api("GET", `${base}/models`).then(({ models, error, auto }) => {
      const listed = models.length > 0;
      const unavailable = new Set(Object.entries(c.modelChecks || {}).filter(([, v]) => !v.ok).map(([m]) => m));
      const pick = Object.fromEntries(LEVEL_NAMES.map(([l]) => {
        const now = c.models[l];
        return [l, modelCombo(now, models, `model-${l}`, { unavailable })];
      }));
      if (auto) {
        autoBtn.disabled = false;
        autoPick = () => {
          const same = LEVEL_NAMES.every(([l]) => pick[l].input.value.trim() === auto[l]);
          for (const [l] of LEVEL_NAMES) pick[l].input.value = auto[l];
          toast(same ? _t("Os modelos escolhidos já são os melhores disponíveis.") : _t("Modelos escolhidos. Salve para usar."));
        };
      }
      const saveModels = btn(_t("Salvar e testar"), null, { variant: "primary", type: "submit", ic: "check" });
      body.replaceChildren(h("form", { class: "stack", onsubmit: async (e) => {
        e.preventDefault();
        const chosen = Object.fromEntries(LEVEL_NAMES.map(([l]) => [l, pick[l].input.value.trim()]));
        if (await act(saveModels, () => api("PUT", base, { kind: c.kind, models: chosen }), _t("Modelos salvos. Testando…"))) rerender("run");
      } },
        listed ? null : h("p", { class: "small muted", text: error ? _t("Não consegui listar os modelos do provedor: {0}", error) : _t("O provedor não listou nenhum modelo. Digite os nomes.") }),
        h("div", { class: "form-grid" }, ...LEVEL_NAMES.map(([l, name]) => comboField(name, pick[l]))),
        h("div", {}, saveModels)));
    }, (err) => body.replaceChildren(errorCard(err, () => rerender())));
  }

  // A gateway's price against the list price: the usage button's estimates follow it.
  const priceCard = c.configured && k.gateway && !who ? (() => {
    const pct = h("input", { class: "input input-num", type: "number", step: 1, min: -100, max: 1000, value: String(c.priceAdjustPct || 0) });
    const save = btn(_t("Salvar"), null, { variant: "secondary", type: "submit" });
    return card({}, cardHead(_t("Preço estimado")), h("form", { class: "row", style: "gap:var(--space-3);align-items:flex-end", onsubmit: async (e) => {
      e.preventDefault();
      const n = Math.round(Number(pct.value) || 0);
      if (await act(save, () => api("PUT", `${base}/price-adjust`, { pct: n }), _t("Ajuste salvo."))) { if (typeof usagePoke === "function") usagePoke(); }
    } }, field(_t("Ajuste sobre o preço de lista (%)"), pct, _t("-20 para 20% mais barato que a Anthropic")), h("div", {}, save)));
  })() : null;

  /** Starts the Databricks sign-in and opens the dialog that walks the person through it. */
  async function beginSignIn(button, baseUrl) {
    let s;
    if (!(await act(button, async () => { s = await api("POST", `${base}/oauth/start`, { baseUrl }); }))) return;
    signInDialog(s);
  }
  function signInDialog({ url, auto }) {
    let d = $("signInDialog");
    if (!d) { d = h("dialog", { class: "dialog", id: "signInDialog", "aria-labelledby": "signInTitle" }); document.body.append(d); }
    const { head } = dialogHead(d, { title: _t("Entrar com Databricks"), id: "signInTitle" });
    let poll = null;
    const finished = () => { clearInterval(poll); d.close(); toast(_t("Login feito. Testando…")); rerender("run"); };
    const address = h("input", { class: "input mono", autocomplete: "off", spellcheck: false, placeholder: "http://localhost:8020/?code=…" });
    const finish = btn(_t("Concluir"), null, { variant: "primary", type: "submit", ic: "check" });
    const status = h("div", { "aria-live": "polite" });
    const waiting = () => status.replaceChildren(tomWait(h("p", { class: "small muted", text: _t("Esperando você entrar no Databricks…") }), { mood: "tom-thinking", live: false }));
    const open = h("a", { class: "btn btn-primary", href: url, target: "_blank", rel: "noopener", onclick: () => { if (auto) waiting(); else address.focus(); } }, icon("key"), _t("Abrir o Databricks"));
    const pasteField = field(_t("Endereço da página em localhost"), address);
    const steps = h("ol", { class: "stack-sm small", style: "padding-left:1.25em;margin:0" },
      h("li", { text: _t("Clique em Abrir o Databricks. O login abre numa aba nova.") }),
      h("li", { text: _t("Entre com a sua conta e autorize o acesso.") }),
      auto ? h("li", { text: _t("Volte para esta tela: o Auto Pilot conclui o login sozinho.") })
        : h("li", { text: _t("A aba termina numa página de erro em localhost. É o esperado: copie o endereço dessa página e cole abaixo.") }));
    d.replaceChildren(h("form", { onsubmit: async (e) => {
      e.preventDefault();
      if (!address.value.trim()) { toast(_t("Cole o endereço que apareceu no navegador."), "error"); address.focus(); return; }
      if (await act(finish, () => api("POST", `${base}/oauth/finish`, { address: address.value.trim() }))) finished();
    } }, head,
      h("div", { class: "dialog-body stack" }, steps, h("div", {}, open), status,
        auto ? disclosure(_t("A aba mostrou um erro em localhost?"), [h("p", { class: "small", text: _t("Copie o endereço dessa página e cole aqui.") }), pasteField, h("div", {}, finish)]) : pasteField),
      h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close()), auto ? null : finish)));
    d.addEventListener("close", () => clearInterval(poll), { once: true });
    if (auto) poll = setInterval(async () => {
      if (!d.open) return clearInterval(poll);
      let st;
      try { st = await api("GET", `${base}/oauth/status`); } catch { return; }
      if (st.done) finished();
      else if (st.error) { clearInterval(poll); status.replaceChildren(alertBox("danger", "x-circle", _t("O login não foi concluído"), h("span", { class: "small", text: st.error }))); }
    }, 2000);
    d.showModal();
  }

  // The form: the kind and how to get in. Models come after, from what the provider offers.
  let kind = c.configured ? c.kind : "subscription";
  const kindSelect = h("select", { class: "select" }, ...kinds.map((x) => h("option", { value: x.kind, text: x.label, selected: x.kind === kind })));
  const tokenInput = h("input", { class: "input mono", type: "password", autocomplete: "off", spellcheck: false });
  const urlInput = h("input", { class: "input mono", autocomplete: "off", spellcheck: false });
  const fields = h("div", { class: "stack" });
  // Databricks: sign in with OAuth, or paste a personal token.
  let auth = oauth ? "oauth" : c.configured && c.kind === "databricks" ? "token" : "oauth";
  const authPick = h("div", { class: "segmented", role: "group", "aria-label": _t("Como entrar") },
    ...[["oauth", _t("Entrar com Databricks")], ["token", _t("Token pessoal")]].map(([id, label]) => h("button", { type: "button", class: "seg-btn seg-text", "data-auth": id, "aria-pressed": String(auth === id),
      onclick: () => { auth = id; drawFields(); } }, label)));
  const steps = h("ol", { class: "stack-sm small prose", style: "padding-left:1.25em;margin:0" },
    h("li", {}, _t("Num computador com o Claude Code instalado, rode no terminal:"), codeBlock("claude setup-token")),
    h("li", { text: _t("Entre com a sua conta da assinatura do Claude (Pro ou Max) na página que abrir no navegador.") }),
    h("li", { text: _t("O comando mostra um token que começa com sk-ant-oat01- e vale por um ano. Copie a linha inteira e cole abaixo.") }));
  const signsInNow = () => kind === "databricks" && auth === "oauth" && !who && (!(oauth && !c.expired) || otherWorkspace(urlInput.value, c.baseUrl));
  const drawFields = () => {
    const spec = kindOf(kind);
    const same = c.configured && c.kind === kind;
    const [tokenLabel, tokenPh] = TOKEN_FIELD[kind] || TOKEN_FIELD.custom;
    const signsIn = kind === "databricks" && auth === "oauth" && !who;
    for (const b of authPick.children) b.setAttribute("aria-pressed", String(b.dataset.auth === auth));
    // The saved token stays when the kind does not change and the field is left empty.
    tokenInput.required = !same || (kind === "databricks" && auth === "token" && oauth);
    tokenInput.placeholder = same && !tokenInput.required ? _t("Deixe vazio para manter o atual") : tokenPh;
    tokenInput.value = "";
    let urlField = null;
    if (spec.gateway) {
      const [urlLabel, urlPh] = URL_FIELD[kind] || URL_FIELD.custom;
      urlInput.placeholder = urlPh;
      urlInput.required = true;
      urlInput.value = same ? c.baseUrl : "";
      urlField = field(urlLabel, urlInput);
    }
    save.replaceChildren(icon(signsInNow() ? "key" : "check"), signsInNow() ? _t("Entrar com Databricks") : _t("Salvar e testar"));
    fields.replaceChildren(...[
      kind === "subscription" ? steps : null,
      kind === "databricks" && !who ? field(_t("Como entrar"), authPick) : null,
      urlField,
      signsIn ? null : field(tokenLabel, tokenInput)].filter(Boolean));
  };
  const save = btn(_t("Salvar e testar"), null, { variant: "primary", type: "submit", ic: "check" });
  kindSelect.addEventListener("change", () => { kind = kindSelect.value; drawFields(); });
  drawFields();

  const form = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    if (c.configured && c.kind !== kind && !(await confirmDialog({ title: _t("Trocar de provedor?"), text: _t("{0} deixa de ser usado. {1} passa a rodar por {2}.", kindOf(c.kind).label, fails, kindOf(kind).label), ok: _t("Trocar"), danger: false }))) return;
    const spec = kindOf(kind);
    // A new Databricks sign-in; one already signed in just saves the address.
    if (signsInNow()) return beginSignIn(save, urlInput.value.trim());
    const body = { kind, token: tokenInput.value.trim() || undefined };
    if (spec.gateway) body.baseUrl = urlInput.value.trim();
    if (await act(save, () => api("PUT", base, body), _t("Provedor salvo. Testando…"))) rerender("run");
  } },
    cardHead(c.configured ? _t("Trocar o provedor") : _t("Configurar o provedor")),
    field(_t("Tipo"), kindSelect),
    fields,
    h("div", {}, save));
  return [current, modelsCard, priceCard, form].filter(Boolean);
}

/**
 * A model name: a combobox over the models the provider lists (type to filter,
 * arrows to move, Enter to pick, Escape to close). A name the list lacks can
 * still be typed, for a provider that lists nothing.
 */
function modelCombo(value, options, id, { unavailable = new Set() } = {}) {
  // Models that failed the last Testar go last, marked.
  options = [...options.filter((m) => !unavailable.has(m)), ...options.filter((m) => unavailable.has(m))];
  const listId = `${id}-list`;
  const input = h("input", { class: "input mono", id, type: "text", role: "combobox", "aria-expanded": "false", "aria-controls": listId, "aria-autocomplete": "list",
    autocomplete: "off", spellcheck: false, required: true, maxLength: 200, value });
  const list = h("ul", { class: "combo-list", id: listId, role: "listbox", hidden: true });
  let matches = [], active = -1;
  const open = (show) => { list.hidden = !show; input.setAttribute("aria-expanded", String(show)); if (!show) { active = -1; input.removeAttribute("aria-activedescendant"); } };
  const highlight = (i) => {
    active = i;
    for (const [j, li] of [...list.children].entries()) li.setAttribute("aria-selected", String(j === i));
    if (i >= 0 && list.children[i]) { input.setAttribute("aria-activedescendant", `${id}-opt${i}`); list.children[i].scrollIntoView({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
  };
  const pick = (m) => { input.value = m; open(false); input.dispatchEvent(new Event("change", { bubbles: true })); };
  // On focus, every model; once the person types, the ones that contain the text.
  const draw = (all) => {
    const q = input.value.trim().toLowerCase();
    matches = all ? options : options.filter((m) => m.toLowerCase().includes(q));
    list.replaceChildren(...matches.map((m, i) => h("li", { id: `${id}-opt${i}`, role: "option", class: "combo-opt", "aria-selected": "false",
      onmousedown: (e) => { e.preventDefault(); pick(m); } }, h("span", { class: "mono grow", text: m }),
      unavailable.has(m) ? h("span", { class: "xs muted", text: _t("Indisponível") }) : null)));
    open(matches.length > 0 && document.activeElement === input);
    highlight(Math.max(0, matches.indexOf(input.value)));
  };
  input.addEventListener("focus", () => draw(true));
  input.addEventListener("click", () => { if (list.hidden) draw(true); });
  input.addEventListener("input", () => draw(false));
  input.addEventListener("blur", () => setTimeout(() => open(false), 100));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.hidden) return draw(true);
      if (matches.length) highlight((active + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
    } else if (e.key === "Enter" && !list.hidden && active >= 0 && matches[active]) { e.preventDefault(); pick(matches[active]); }
    else if (e.key === "Escape" && !list.hidden) { e.preventDefault(); e.stopPropagation(); open(false); }
  });
  return { el: h("div", { class: "combo" }, input, list), input };
}
/** A field around a combobox: the label points at its input. */
function comboField(label, combo) {
  return h("div", { class: "field" }, h("label", { for: combo.input.id, text: label }), combo.el);
}

/** Whether two Databricks addresses name different workspaces (a new sign-in is needed). */
function otherWorkspace(a, b) {
  const host = (x) => { try { return new URL(/^[a-z]+:\/\//i.test(x.trim()) ? x.trim() : `https://${x.trim()}`).host.toLowerCase(); } catch { return x; } };
  return host(a || "") !== host(b || "");
}

/** "Provedor de modelos": what each person sees about their own provider. The steps they cause run with it. */
async function renderClaude(lastTest) {
  const head = h("div", { class: "page-head" }, h("h1", { text: _t("Provedor de modelos") }));
  setView(head, card({}, skeleton(4)));
  let cards;
  try { cards = await claudeCredentialCards(lastTest, (t) => renderClaude(t)); }
  catch (e) { fail(e); return setView(head, errorCard(e, () => renderClaude())); }
  if (state.route.page !== "claude") return;
  setView(head, ...cards);
}

function errorCard(e, retry) {
  const [msg, detail] = humanError(e);
  return h("div", { class: "alert alert-danger", role: "alert" }, icon("alert"),
    h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: _t("Não foi possível carregar") }), h("span", { class: "small", text: msg }),
      detail ? h("span", { class: "xs mono muted", text: detail }) : null, h("div", {}, btn(_t("Tentar de novo"), retry, { size: "sm", ic: "refresh" }))));
}

// ── Project ──
async function openProject(id) {
  const known = state.projects && state.projects.find((x) => x.id === id);
  if (known) projectNav({ id, name: known.name }, null, state.route.tab);
  else setLocalNav(null);
  setView(skeleton(1), card({}, skeleton(5)));
  try {
    const [p, page, l] = await Promise.all([api("GET", `/api/projects/${id}`), api("GET", `/api/projects/${id}/steps?limit=50`), api("GET", `/api/projects/${id}/lifecycle`)]);
    if (!state.route || state.route.id !== id) return;
    const sameProject = state.project && state.project.id === id;
    if (!sameProject) { tabCache.clear(); state.backlogUi = null; state.issuesUi = null; state.qualityUi = null; } else invalidateTabData();
    state.project = p; state.lifecycle = l;
    state.steps = new Map();
    pilot.loaded = null; // the conversation's steps went with the others: it loads again when shown
    for (const s of [...page.items, ...page.active]) keepStep(s);
  } catch (e) { fail(e); return setView(errorCard(e, () => openProject(id))); }
  renderProject(false);
  focusMain();
}

/** The project's own record again (roles and what this person may do change with the settings). */
async function reloadProjectHeader() {
  if (!state.project) return;
  try { state.project = await api("GET", `/api/projects/${state.project.id}`); scheduleRender(); } catch { /* the next full load fixes it */ }
}

async function refreshLifecycle() {
  if (!state.project) return;
  const pid = state.project.id;
  invalidateTabData();
  try {
    const l = await api("GET", `/api/projects/${pid}/lifecycle`);
    if (!state.project || state.project.id !== pid) return;
    // Nothing changed for this page (another part of the project moved): no redraw.
    const same = JSON.stringify(l) === JSON.stringify(state.lifecycle);
    state.lifecycle = l;
    mockupSync();
    // An idea being drawn is not part of the lifecycle: its card in the Backlog follows it.
    const plan = tabCache.get(`${pid}|backlog:plan`);
    if (!same) scheduleRender();
    else if (state.route.tab === "backlog" && plan) tabData("backlog:plan", plan.path);
  } catch (e) { fail(e); }
}
// A burst of changes on the server (a task finishing moves the task, the milestone and the
// board) loads the lifecycle once.
let lifecycleTimer = null;
function lifecyclePoke() {
  if (lifecycleTimer) return;
  lifecycleTimer = setTimeout(() => { lifecycleTimer = null; refreshLifecycle(); }, 300);
}
// Data a tab loads apart from the lifecycle (backlog, issues, quality), kept per project.
// What is on screen keeps showing while a fresh copy loads after a change; only the tabs
// and parts being shown are fetched again.
const tabCache = new Map();
function tabData(key, path) {
  const pid = state.project.id, id = `${pid}|${key}`;
  let e = tabCache.get(id);
  if (!e || e.path !== path) { e = { path, data: null, error: null, stale: true, loading: false }; tabCache.set(id, e); }
  if (e.stale && !e.loading) {
    e.stale = false; e.loading = true;
    let changed = true;
    api("GET", path).then((d) => { changed = !e.data || e.error || JSON.stringify(d) !== JSON.stringify(e.data); e.data = d; e.error = null; }, (err) => { e.error = err; })
      .finally(() => { e.loading = false; if (changed && tabCache.get(id) === e && state.project && state.project.id === pid) scheduleRender(); });
  }
  return e;
}
function invalidateTabData() { for (const e of tabCache.values()) e.stale = true; }
/** Loading and error states of a tab's data; null when the data is there. */
function tabDataState(e, lines = 4) {
  if (e.data) return null;
  if (e.error) return errorCard(e.error, () => { e.stale = true; e.error = null; scheduleRender(); });
  return card({}, skeleton(lines));
}
/** "1–50 de 312" with previous and next icon buttons. */
function pager({ offset, limit, total, onpage, label = _t("itens") }) {
  if (total <= limit) return null;
  const end = Math.min(offset + limit, total);
  return h("div", { class: "pager" }, h("span", { class: "xs muted num", text: _t("{0}–{1} de {2} {3}", offset + 1, end, total, label) }),
    h("div", { class: "row btn-group" },
      btn("", () => onpage(Math.max(0, offset - limit)), { size: "sm", variant: "ghost", ic: "chevron-left", title: _t("Anteriores"), ariaLabel: _t("Anteriores"), disabled: offset === 0 }),
      btn("", () => onpage(offset + limit), { size: "sm", variant: "ghost", ic: "chevron-right", title: _t("Próximos"), ariaLabel: _t("Próximos"), disabled: end >= total })));
}
// Live updates must not wipe what someone is typing: wait until they leave the field.
// Many updates at once (steps of a busy project) make one redraw per frame.
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderWhenFree(); });
}
function renderWhenFree() {
  const a = document.activeElement;
  if (a && $("view").contains(a) && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type !== "checkbox") || a.tagName === "SELECT") && a.value) {
    if (!state.pendingRefresh) { state.pendingRefresh = true; a.addEventListener("blur", () => { state.pendingRefresh = false; renderProject(true); }, { once: true }); }
    return;
  }
  if (state.route && state.route.page === "project") renderProject(true);
  // The inbox shows one project's card: after an answer, the Painel reloads and moves to the next item.
  else if (state.route && state.route.page === "dashboard") { inbox.key = null; loadDashboard(); }
}

function engineBadge(engine) {
  const key = { idle: "idle", running: "running", waiting: "waiting", blocked: "blocked", done: "done" }[engine] || "pending";
  return badge(key, ENGINE[engine] || engine);
}

const CONSTRUCTION_STAGE = { organize_release: _t("Organização das releases"), implement: _t("Implementação"), qa_gate: _t("Testes de cada etapa"), diagnose_gate: _t("Investigação de falhas"), release_review: _t("Revisão da release"), finalize_release: _t("Publicação"), deploy_release: "Deploy", draw_diagrams: _t("Diagramas"), idea: _t("Ideias em prova"), pilot_chat: _t("Conversa com o Cap. Tom"), avulso: _t("Passos avulsos") };
/** A stage's name for people (never its key). */
function stageName(l, key) {
  if (!key) return "–";
  if (key.startsWith("gate:")) return _t("Testes do marco");
  if (key.startsWith("release:")) return _t("Aprovação da release");
  const st = (l.stages || []).find((x) => x.key === key);
  return st ? st.label : CONSTRUCTION_STAGE[key] || key;
}
/** A document title as people write it: "ARCHITECTURE" becomes "Architecture". */
const docTitle = (t) => (t && t === t.toUpperCase() && t.length > 3 ? t.charAt(0) + t.slice(1).toLowerCase() : t);
function renderProject(keepScroll) {
  const p = state.project, l = state.lifecycle, pr = l.project, tab = state.route.tab;
  const y = window.scrollY;
  runwayShow();
  projectNav(p, l, tab);
  const panel = h("div", { id: "tabpanel", class: "stack-lg" });
  if (tab === "overview" && pr.engine !== "idle") {
    // The overview in two columns: the timeline alone on the left, everything else on the right.
    setView(overviewLayout(l));
  } else {
    // Decisions show in full on the overview only; the menu item carries their count elsewhere.
    const attention = tab === "overview" ? renderAttention(l) : null;
    const render = { overview: tabOverview, backlog: tabBacklog, quality: tabQuality, conventions: tabConventions, issues: tabIssues, docs: tabDocs, diagrams: tabDiagrams, files: () => tabFiles(), git: tabGit, costs: tabCosts, time: tabTime, accuracy: tabAccuracy, course: tabCourse, settings: tabSettings }[tab];
    panel.append(...[].concat(render(l)).filter(Boolean));
    setView(attention, panel);
  }
  if (keepScroll) window.scrollTo(0, y);
  refreshStepsDialog();
  appDockSync();
}

/** Rules waiting for whoever manages the project. */
const newRules = (l) => (l && l.counts && canManage() && !(l.project.settings && l.project.settings.conventions && l.project.settings.conventions.enabled === false) ? l.counts.newRules || 0 : 0);
/** The project's sections in the side menu; its name is on the runway. */
function projectNav(p, l, tab) {
  // Git joins them only when the project's folder is a repository.
  const git = typeof gitEnabled === "function" && gitEnabled(p.id);
  setLocalNav({
    project: true,
    sig: `${p.id}:${p.name}:${tab}:${state.route.section || ""}:${l ? pendingCount(l) : 0}:${l && l.counts ? `${l.counts.failedGates}:${newRules(l)}` : 0}:${git}`,
    // Four sections; Qualidade joins them only while tests failed (or while it is open), Issues live in the Backlog.
    items: TABS.filter(([key]) => key === tab || (key === "quality" ? !!(l && l.counts && l.counts.failedGates) : key === "git" ? git : key !== "issues"))
      .map(([key, label, ic]) => ({ key, href: `#/p/${p.id}/${key}`, label, ic, current: key === tab || (key === "backlog" && tab === "issues"),
      count: key === "overview" && l ? pendingCount(l) : key === "quality" && l && l.counts ? l.counts.failedGates : key === "conventions" ? newRules(l) : 0 }))
      // Configurações opens into its sections while it is the page on screen.
      .flatMap((x) => x.key === "settings" && tab === "settings" && canManage() ? [{ ...x, current: false }, ...settingsSections().map((sub) => ({
        key: `settings-${sub.id}`, href: `#/p/${p.id}/settings/${sub.id}`, label: sub.label, ic: sub.ic, sub: true, current: sub.id === settingsSection().id }))] : [x])
      .flatMap((x) => x.key in TAB_GROUPS ? [{ heading: TAB_GROUPS[x.key] }, x] : [x]),
  });
}

/** The way on for a stopped project, inside the card that says why it stopped (the throttle does the same). */
function primaryAction(l) {
  const pid = state.project.id, pr = l.project;
  if (pr.engine === "blocked" && can("resume")) {
    const b = btn(_t("Continuar"), () => act(b, async () => { await api("POST", `/api/projects/${pid}/lifecycle/${pr.settings && pr.settings.paused ? "unpause" : "resume"}`); await refreshLifecycle(); }, _t("Projeto retomado.")), { variant: "primary", ic: "play" });
    return b;
  }
  return null;
}

/** Who may answer an ask: questions need answer_questions; tool permissions need authorize_sensitive. */
const canAnswer = (ask) => can(ask.kind === "permission" ? "authorize_sensitive" : "answer_questions");
const canDecide = (cp) => can(cp.kind === "release" ? "approve_release" : "confirm_checkpoints");
/** Only what this person can act on. */
function pendingCount(l) {
  let n = l.openCheckpoint && canDecide(l.openCheckpoint) ? 1 : 0;
  if (l.awaitingStart && canManage()) n++;
  for (const s of state.steps.values()) if (!isPilotStep(s)) n += s.asks.filter((a) => !a.answered && canAnswer(a)).length;
  return n;
}
/** One word for where the project is, the same on every page. */
function projectStateBadge(l) {
  const pr = l.project;
  if (pr.engine === "idle") return badge("idle", _t("Não iniciado"));
  if (pr.settings && pr.settings.paused) return badge("paused", _t("Pausado"));
  if (pr.engine === "blocked") return badge("blocked", _t("Parado"));
  if (pendingCount(l)) return badge("waiting", _t("Esperando você"));
  // A step waiting for the provider or the plan: nothing moves, whatever the phase says.
  const hs = heldStep();
  if (hs) { const b = badge("paused", _t("Pausado")); b.title = holdText(held(hs)); return b; }
  // "Pronto" only when nothing is left to do: a task in progress means the project is working.
  if (pr.engine === "done" && !l.plan.some((t) => t.key && t.status === "doing")) return badge("done", _t("Pronto"));
  return badge("running", PHASE_VERB[pr.phase] || _t("Construindo"));
}
/** Spending close to the project's limit (80% or more): a chip by the name, with the costs on a click. */
function budgetChip(l) {
  const limit = Number(l.project.settings && l.project.settings.budget && l.project.settings.budget.limitUsd) || 0;
  const spent = l.costs.reduce((n, c) => n + Number(c.costUsd || 0), 0);
  if (!limit || spent < limit * 0.8) return null;
  return h("a", { class: "chip chip-warning num", href: `#/p/${state.project.id}/costs`, title: _t("Ao chegar no limite, o projeto para até alguém aumentá-lo. Ver custos") },
    icon("coin", "icon-sm"), `${money(spent)} de ${money(limit)}`);
}
/** A dialog with a few choices; resolves to the chosen id, or null when closed. */
function choiceDialog({ title, options }) {
  let d = $("choiceDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "choiceDialog", "aria-labelledby": "choiceTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title, id: "choiceTitle" });
  return new Promise((resolve) => {
    let picked = null;
    d.replaceChildren(head, h("div", { class: "dialog-body stack-sm" }, ...options.map((o) => h("button", { type: "button", class: `move-opt${o.danger ? " move-opt-danger" : ""}`, onclick: () => { picked = o.id; d.close(); } },
      icon(o.ic || "circle"), h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: o.label }), o.desc ? h("span", { class: "opt-desc", text: o.desc }) : null)))));
    d.addEventListener("close", () => resolve(picked), { once: true });
    d.showModal();
  });
}
// "Precisa de você": decisions and questions, above everything else.
function renderAttention(l, { blocked = true } = {}) {
  const pid = state.project.id;
  const items = [];
  if (blocked && l.project.engine === "blocked") {
    items.push(h("div", { class: "alert alert-danger", role: "alert" }, icon("alert"), h("div", { class: "alert-body" },
      h("span", { class: "alert-title", text: _t("O projeto está bloqueado") }),
      h("span", { class: "small", text: humanFailure(l.project.engine_note || _t("Um passo falhou.")) }),
      haikuSummary("blocked", "", l.project.engine_note || ""),
      h("div", {}, explainButton("blocked")),
      humanFailure(l.project.engine_note || "") !== (l.project.engine_note || "") ? disclosure(_t("Detalhes"), codeBlock(l.project.engine_note, { copy: true })) : null,
      credentialFix(l.project.engine_note),
      conflictFix(l),
      checkoutFix(l),
      h("span", { class: "small muted", text: CREDENTIAL_ERROR.test(l.project.engine_note || "") ? (can("resume") ? _t("Depois de configurar a credencial, clique em Continuar.") : _t("Depois que a credencial for configurada, um Product Owner ou administrador clica em Continuar."))
        : conflicted(l).length ? (can("run_steps") ? null : _t("Quem gerencia o projeto precisa resolver o conflito."))
        : isDirtyCheckout(l) ? (can("resume") ? null : _t("Quem gerencia o projeto precisa resolver as alterações."))
        : can("resume") ? _t("Corrija a causa (agente offline, conflito, comando) e clique em Continuar.") : _t("Quem gerencia o projeto precisa clicar em Continuar.") }))));
  }
  if (l.openCheckpoint) items.push(renderCheckpoint(pid, l.openCheckpoint));
  // Questions of the Prompt and the Cap. Tom box are answered there, not on the main page.
  for (const s of state.steps.values()) if (!isPilotStep(s)) for (const ask of s.asks.filter((a) => !a.answered)) items.push(renderAsk(s, ask));
  return items.length ? h("div", { class: "stack" }, ...items) : null;
}

/**
 * A plain-words summary of a dense screen, written by a small model on the server (a few seconds; kept there).
 * Shows a placeholder while it comes and nothing when there is none. `version` changes when the screen's data does.
 */
function haikuSummary(kind, ref = "", version = "") {
  const pid = state.project.id;
  const key = `${pid}:${kind}:${ref}:${version}`;
  const known = summaryCache.get(key);
  const box = h("div", { class: "ask-explain" });
  const fill = (text) => {
    if (!text) { box.remove(); return; }
    box.removeAttribute("aria-busy");
    box.replaceChildren(icon("sparkle"), h("p", { class: "prose", text }));
  };
  if (typeof known === "string" || known === null) { if (!known) return null; fill(known); return box; }
  box.setAttribute("aria-busy", "true");
  box.append(icon("sparkle"), h("span", { class: "skeleton sk-line", style: "width:70%" }));
  let job = known;
  if (!job) {
    job = api("GET", `/api/projects/${pid}/summary/${kind}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`).then((r) => r.text || null, () => null);
    summaryCache.set(key, job);
    job.then((text) => summaryCache.set(key, text));
  }
  job.then(fill);
  return box;
}
const summaryCache = new Map();

/** "Me explique": a longer explanation of what is going on, for when the person is unsure how to answer. */
function explainButton(kind, ref = "", label = _t("Me explique")) {
  return btn(label, () => explainDialog(kind, ref), { variant: "ghost", ic: "sparkle" });
}
async function explainDialog(kind, ref) {
  const pid = state.project.id;
  let d = $("explainDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "explainDialog", "aria-labelledby": "explainTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Entenda antes de decidir"), id: "explainTitle" });
  const body = h("div", { class: "dialog-body" }, h("p", { class: "small muted", text: _t("O Cap. Tom está escrevendo a explicação…") }), skeleton(4));
  d.replaceChildren(head, body);
  d.showModal();
  const key = `${pid}:${kind}:${ref}:detail`;
  let text = summaryCache.get(key);
  if (typeof text !== "string") {
    text = await api("GET", `/api/projects/${pid}/summary/${kind}?detail=1${ref ? `&ref=${encodeURIComponent(ref)}` : ""}`).then((r) => r.text || null, () => null);
    if (text) summaryCache.set(key, text);
  }
  if (!body.isConnected) return;
  if (text) {
    // Still in doubt: they go on asking, and each answer stays above the next question.
    const said = [], log = h("div", { class: "stack", "aria-live": "polite" });
    const input = h("input", { class: "input", maxlength: "1000", placeholder: _t("Ainda em dúvida? Pergunte"), "aria-label": _t("Ainda em dúvida? Pergunte") });
    const ask = btn("", null, { type: "submit", variant: "secondary", ic: "send", title: _t("Perguntar"), ariaLabel: _t("Perguntar") });
    const form = h("form", { class: "ask-line", onsubmit: (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (q.length < 2) return;
      void act(ask, async () => {
        const wait = skeleton(2), turn = h("div", { class: "stack-sm" }, h("strong", { text: q }), wait);
        log.append(turn); input.value = ""; turn.scrollIntoView({ block: "nearest" });
        try {
          const a = (await api("POST", `/api/projects/${pid}/summary/${kind}/question`, { ref, question: q, said: said.slice(-6) })).text;
          if (!a) throw new Error(_t("Não foi possível explicar agora."));
          said.push({ q, a }); wait.replaceWith(h("div", { class: "prose md" }, mdBlocks(a)));
        } catch (err) { turn.remove(); input.value = q; throw err; }
      }).then(() => input.focus());
    } }, input, ask);
    d.append(h("div", { class: "dialog-actions explain-ask" }, form));
    body.replaceChildren(h("div", { class: "md-box" }, mdView(text)), log);
    return;
  }
  body.replaceChildren(h("div", { class: "alert alert-warning" }, icon("alert"), h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: _t("Não foi possível explicar agora.") }),
      h("span", { class: "small", text: _t("Confira o seu provedor de modelos e tente de novo.") }))));
}

/** Where the person is in each review decision and what they chose, by checkpoint: kept while the page redraws. */
const findingDrafts = new Map();
/** An alternative as the note the author gets. */
const optionNote = (o) => (o.description ? `${o.label}: ${o.description}` : o.label);
const findingOptions = (f) => (f.options && f.options.length ? f.options : f.suggestion ? [{ label: f.suggestion }] : []);
function findingDraft(cp, list) {
  let d = findingDrafts.get(cp.id);
  if (!d) {
    d = { step: 0, editing: false, details: false, picks: new Map() };
    for (const f of list) {
      const options = findingOptions(f);
      // What the person said in an earlier round comes chosen again; otherwise the recommended one does.
      const same = f.note ? options.findIndex((o) => optionNote(o) === f.note) : options.length ? 0 : -1;
      d.picks.set(f.id, { pick: same < 0 ? "own" : same, text: f.note && same < 0 ? f.note : "" });
    }
    findingDrafts.set(cp.id, d);
  }
  return d;
}

/**
 * How a finding is told: title, context, question and answers. The reviewer writes them; for a finding that came
 * without them a small model does (a few seconds; `arrived` runs then). If it cannot, the finding speaks for itself.
 */
function findingFrame(cp, f, arrived) {
  if (f.question && f.context) return f;
  const raw = { area: f.area, feature: f.feature, headline: f.title, context: f.detail, question: f.question || _t("Como resolver?"), raw: true };
  const pid = state.project.id, key = `${pid}:finding:${cp.id}/${f.id}`;
  if (summaryCache.get(key) === undefined) {
    const job = api("GET", `/api/projects/${pid}/summary/finding?ref=${encodeURIComponent(`${cp.id}/${f.id}`)}`).then((r) => (r.text ? JSON.parse(r.text) : null)).catch(() => null);
    summaryCache.set(key, job);
    job.then((frame) => summaryCache.set(key, frame));
  }
  const now = summaryCache.get(key);
  if (now instanceof Promise) { now.then(arrived); return { ...raw, loading: true }; }
  return now ? { ...now, retold: true } : raw;
}

/** What a document review needs from the person: one question at a time, then their answers together. */
function reviewDecision(pid, cp) {
  const r = cp.review;
  const list = r.decide.map((id) => r.findings.find((f) => f.id === id));
  const c = card({ class: "card-attention", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" });
  const stage = state.lifecycle.stages.find((s) => s.key === cp.stage);
  const where = (q) => h("p", { class: "small muted" }, q.area || (stage ? _t(stage.label) : _t("Revisão")), q.feature ? [" › ", h("strong", { text: q.feature })] : null);
  const title = (text) => h("h2", { id: "cpTitle", tabindex: "-1", text });
  // Plain words: a link to an item cannot sit inside a button (the details have them).
  const plain = (t) => String(t || "").replace(/[`*]+/g, "");
  if (!canDecide(cp)) {
    const draw = () => c.replaceChildren(h("div", { class: "attention-head" }, icon("hand"), h("h2", { id: "cpTitle", text: _t("Decisão pendente") })),
      h("ul", { class: "decision-list" }, ...list.map((f) => { const q = findingFrame(cp, f, draw); return h("li", {}, where(q), h("strong", { text: plain(q.headline) })); })),
      tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode decidir. Você será avisado aqui quando houver novidade.") }), { mood: "tom-thinking", live: false }));
    draw();
    return c;
  }
  const d = findingDraft(cp, list);
  const n = list.length;
  const go = (step) => { d.step = step; d.editing = false; draw(); $("cpTitle")?.focus(); };
  // The answers as the person reads them: retold in plain words when the finding was, one for each of its own.
  const shown = (f, q = findingFrame(cp, f, draw)) => { const own = findingOptions(f); return q.retold && q.options.length === own.length ? q.options : own; };
  const noteOf = (f, i) => { const own = findingOptions(f)[i], read = shown(f)[i]; return (read === own ? optionNote(own) : `${optionNote(read)}\n\n${optionNote(own)}`).slice(0, 4000); };
  const answered = (f) => { const x = d.picks.get(f.id); return x.dismiss || x.pick !== "own" || !!x.text.trim(); };
  const answer = (f) => { const x = d.picks.get(f.id); return x.dismiss ? _t("Ignorar este ponto") : x.pick === "own" ? x.text.trim() : plain(shown(f)[x.pick].label); };
  const decide = (b, decision) => act(b, async () => {
    const findings = decision !== "fix" ? undefined : list.map((f) => {
      const x = d.picks.get(f.id);
      return x.dismiss ? { id: f.id, dismiss: true } : { id: f.id, note: x.pick === "own" ? x.text.trim() : noteOf(f, x.pick) };
    });
    await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/decide`, { decision, findings });
    findingDrafts.delete(cp.id);
    await refreshLifecycle();
  }, _t("Decisão registrada."));
  const send = () => { const b = btn(_t("Corrigir e continuar"), () => decide(b, "fix"), { variant: "primary" }); return b; };

  function recap() {
    const alone = r.findings.filter((f) => !r.decide.includes(f.id) && !f.advisory && f.severity !== "low");
    c.replaceChildren(title(_t("Posso corrigir assim?")),
      h("ul", { class: "decision-list" }, ...list.map((f, i) => {
        const q = findingFrame(cp, f, draw);
        return h("li", { class: "decision-answer" }, h("div", {}, h("span", { class: "small muted", text: plain(q.headline) }), h("strong", { text: answer(f) })),
          btn("", () => { go(i); d.editing = true; draw(); }, { variant: "ghost", ic: "edit", title: _t("Mudar"), ariaLabel: _t("Mudar: {0}", plain(q.headline)) }));
      })),
      alone.length ? disclosure(alone.length === 1 ? _t("Mais 1 ponto que o Cap. Tom corrige sozinho") : _t("Mais {0} pontos que o Cap. Tom corrige sozinho", alone.length),
        h("ul", { class: "small stack-sm" }, ...alone.map((f) => h("li", { text: f.title })))) : "",
      h("div", { class: "decision-foot" }, btn(_t("Voltar"), () => go(n - 1)), send()));
  }

  function question(f) {
    const q = findingFrame(cp, f, draw);
    const x = d.picks.get(f.id);
    const options = shown(f, q);
    const last = n === 1;
    const next = last ? send() : btn(d.editing ? _t("Salvar") : _t("Continuar"), () => go(d.editing ? n : d.step + 1), { variant: "primary" });
    const own = h("textarea", { class: "textarea", rows: 3, maxlength: "4000", placeholder: _t("Como deve funcionar?"), "aria-label": _t("Como deve funcionar?") });
    own.value = x.text;
    own.addEventListener("input", () => { x.text = own.value; sync(); });
    const ids = [...options.map((_, i) => i), "own"];
    const option = (id, label, desc) => h("button", { type: "button", class: "option", role: "radio", onclick: () => { x.pick = id; x.dismiss = false; sync(); if (id === "own") own.focus(); } },
      h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
      h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "row", style: "gap:var(--space-2)" }, h("span", { class: "opt-label", text: label }),
        id === 0 && options.length > 1 ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null), desc ? h("span", { class: "opt-desc", text: desc }) : null));
    const opts = [...options.map((o, i) => option(i, plain(o.label), plain(o.description))), option("own", _t("Outra resposta"))];
    const sync = () => {
      opts.forEach((b, i) => b.setAttribute("aria-checked", String(!x.dismiss && ids[i] === x.pick)));
      own.hidden = x.dismiss || x.pick !== "own";
      next.disabled = q.loading || !answered(f);
    };
    sync();
    const failing = r.scores.filter((s) => !s.ok);
    const details = disclosure(_t("Detalhes"), h("div", { class: "stack-sm small" },
      q.raw ? null : h("strong", { text: f.title }),
      f.detail && !q.raw ? h("div", { class: "prose md" }, mdBlocks(f.detail)) : null,
      f.section ? h("span", { class: "muted" }, mdInline(f.section)) : null,
      h("span", { class: "muted", text: [...failing.map((s) => _t("{0}: {1}, mínimo {2}", dimLabel(s.dimension), s.score, s.min)), r.round === 1 ? _t("1 revisão") : _t("{0} revisões", r.round)].join(" · ") }),
      h("div", {}, explainButton("checkpoint", cp.id))), { open: d.details });
    details.addEventListener("toggle", () => { d.details = details.open; });
    c.replaceChildren(
      h("div", { class: "decision-top" }, where(q), n > 1 ? h("span", { class: "decision-count num", text: _t("{0} de {1}", d.step + 1, n) }) : null, moreMenu([
        [_t("Ignorar este ponto"), (b) => { x.dismiss = true; if (last) return decide(b, "fix"); go(d.editing ? n : d.step + 1); }],
        [_t("Seguir sem corrigir nada"), async (b) => { if (await confirmDialog({ title: _t("Seguir sem corrigir nada?"), text: _t("Os pontos em aberto vão para o plano."), ok: _t("Seguir"), danger: false })) return decide(b, "accept"); }],
        [_t("Pausar o projeto"), (b) => decide(b, "stop")],
      ])),
      q.loading ? h("div", { role: "status", "aria-busy": "true" }, skeleton(6)) : title(plain(q.headline)),
      ...[...(q.loading ? [] : [
        q.context ? h("div", { class: "decision-context prose md" }, mdBlocks(q.context)) : null,
        h("div", { class: "ask-line-q" }, h("h3", { id: "cpAsk", text: plain(q.question) }),
          peekButton({ title: plain(q.question), options: options.map((o, i) => ({ id: i, label: plain(o.label), description: plain(o.description), preview: findingOptions(f)[i]?.preview })), picked: () => (x.dismiss ? null : x.pick), pick: (i) => { x.pick = i; x.dismiss = false; sync(); } })),
        h("div", { class: "options", role: "radiogroup", "aria-labelledby": "cpAsk" }, ...opts, own)]),
        details,
        h("div", { class: "decision-foot" }, d.step > 0 && !d.editing ? btn(_t("Voltar"), () => go(d.step - 1)) : null, next)].filter(Boolean));
  }
  const draw = () => {
    // The question arrives while the person may be writing: the words and the focus stay.
    const typing = c.contains(document.activeElement) && document.activeElement.matches("textarea");
    if (d.step < n) question(list[d.step]); else recap();
    if (typing) c.querySelector("textarea")?.focus();
  };
  draw();
  return c;
}

/** The "…" of a card: the ways out that few people need. Each item is [label, action(button)]. */
function moreMenu(items) {
  const toggle = btn("", () => (menu.hidden ? open() : close(true)), { variant: "ghost", ic: "more", title: _t("Mais opções"), ariaLabel: _t("Mais opções") });
  toggle.setAttribute("aria-haspopup", "menu");
  toggle.setAttribute("aria-expanded", "false");
  const entries = items.map(([label, run]) => h("button", { type: "button", role: "menuitem", onclick: () => { close(true); run(toggle); } }, label));
  const menu = h("div", { class: "menu", role: "menu", hidden: true }, ...entries);
  const box = h("div", { class: "more-menu" }, toggle, menu);
  const outside = (e) => { if (!box.contains(e.target)) close(false); };
  function open() { menu.hidden = false; toggle.setAttribute("aria-expanded", "true"); document.addEventListener("pointerdown", outside); entries[0].focus(); }
  function close(back) { menu.hidden = true; toggle.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", outside); if (back) toggle.focus(); }
  menu.addEventListener("keydown", (e) => {
    const i = entries.indexOf(document.activeElement);
    const to = { ArrowDown: (i + 1) % entries.length, ArrowUp: (i - 1 + entries.length) % entries.length, Home: 0, End: entries.length - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); entries[to].focus(); }
    else if (e.key === "Escape") { e.stopPropagation(); close(true); }
    else if (e.key === "Tab") close(false);
  });
  return box;
}

/** Two versions of a document, compared. */
async function docChangeDialog(pid, { kind, from, to }) {
  let d = $("docChangeDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "docChangeDialog", "aria-labelledby": "docChangeTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("O que mudou nos requisitos"), id: "docChangeTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(6));
  d.replaceChildren(head, body);
  d.showModal();
  try {
    const [a, b] = await Promise.all([from, to].map((v) => api("GET", `/api/projects/${pid}/artifacts/${kind}/${v}`)));
    const host = h("div", { class: "cv-diff" }, miniDiff(lineDiff(a.content, b.content)));
    body.replaceChildren(host);
    loadEditor().then((E) => host.replaceChildren(E.diffEditor({ a: a.content, b: b.content, path: `${kind}.md`, unified: window.matchMedia("(max-width: 767px)").matches }).dom), () => {});
  } catch (e) { body.replaceChildren(errorCard(e, () => docChangeDialog(pid, { kind, from, to }))); }
}

/** A request about the mockup not sent yet: kept in the browser, because the person may show the mockup around first. */
const mockupDraft = {
  key: (pid) => `autopilot.mockup.${pid}`,
  read(pid) { try { return localStorage.getItem(this.key(pid)) || ""; } catch { return ""; } },
  write(pid, text) { try { if (text) localStorage.setItem(this.key(pid), text); else localStorage.removeItem(this.key(pid)); } catch { /* private mode: only this visit */ } },
};
/** The open mockup dialog: `mockupSync` keeps it up to date while the project moves. */
let mockupOpen = null;
/**
 * The mockup and the conversation about it. The person tries it, asks for changes in their own words, sees it
 * redrawn right here, as many times as it takes, and confirms it when it works for them.
 */
function mockupDialog(pid) {
  const checkpoint = () => { const l = state.lifecycle; const cp = l && l.project.id === pid && l.openCheckpoint; return cp && cp.mockup ? cp : null; };
  async function decide(b, decision, text, done) {
    const cp = checkpoint();
    if (!cp) return;
    await act(b, async () => {
      await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/decide`, { decision, note: text });
      if (done) done();
      await refreshLifecycle();
    }, decision === "approve" ? _t("Mockup confirmado.") : decision === "stop" ? _t("Projeto pausado.") : null);
  }
  return mockupWindow(pid, {
    title: "Mockup", path: "mockup", draft: pid, reopen: () => mockupDialog(pid),
    status: () => {
      const st = state.lifecycle && state.lifecycle.stages.find((s) => s.key === "mockup"), cp = checkpoint();
      return { working: !cp && !!st && ["pending", "running"].includes(st.status), failed: !!st && st.status === "failed", mine: !!cp && canDecide(cp), retry: can("resume") };
    },
    redraw: (b, text, done) => decide(b, "request_changes", text, done),
    retry: () => api("POST", `/api/projects/${pid}/lifecycle/resume`),
    confirm: { label: _t("Confirmar mockup"), go: (b, close) => decide(b, "approve", undefined, close) },
    stop: { label: _t("Parar por aqui"), go: async (b, close) => {
      if (await confirmDialog({ title: _t("Parar o projeto aqui?"), text: _t("Ele fica pausado, e você pode continuar quando quiser."), ok: _t("Parar por aqui"), danger: false })) await decide(b, "stop", undefined, close);
    } },
  });
}
/** An idea in proof: the same conversation, that ends with a request or with nothing. */
function ideaDialog(pid, id) {
  const root = `/api/projects/${pid}/ideas/${id}`;
  return mockupWindow(pid, {
    title: _t("Ideia em prova"), path: `ideas/${id}`, pages: `ideas/${id}/mockup`, draft: `${pid}.${id}`, reopen: () => ideaDialog(pid, id),
    status: (talk) => ({ working: talk.state === "drawing", failed: talk.state === "failed", mine: talk.status === "open" && canReport(), retry: canReport() }),
    redraw: (b, text, done) => act(b, async () => { await api("POST", `${root}/redraw`, { note: text }); done(); await refreshLifecycle(); }),
    retry: () => api("POST", `${root}/redraw`, {}),
    confirm: { label: _t("Virar pedido"), go: (b, close, talk) => { close(); newItemDialog({ idea: talk }); } },
    stop: { label: _t("Descartar"), go: async (b, close) => {
      if (!(await confirmDialog({ title: _t("Descartar a ideia?"), text: _t("O protótipo e as imagens saem do Backlog."), ok: _t("Descartar") }))) return;
      await act(b, async () => { await api("POST", `${root}/discard`); close(); await refreshLifecycle(); scheduleRender(); }, _t("Ideia descartada."));
    } },
  });
}
/**
 * `o` says what is on show: where it comes from (path, pages), how it stands (status), and what its three ways on do
 * (redraw, confirm, stop).
 */
async function mockupWindow(pid, o) {
  let d = $("mockupDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl dialog-tall", id: "mockupDialog", "aria-labelledby": "mockupTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: o.title, id: "mockupTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(6));
  d.replaceChildren(head, body);
  if (!d.open) d.showModal();
  const load = () => api("GET", `/api/projects/${pid}/${o.path}`);
  let talk;
  // A change that comes while the window loads is not lost: it loads again.
  let moved = false;
  const opening = { async sync() { moved = true; } };
  mockupOpen = opening;
  // While an idea has no version yet, the window waits for the first one.
  const waiting = { async sync() { if (state.project && state.project.id === pid && mockupOpen === waiting) await o.reopen(); } };
  try {
    do { moved = false; talk = await load(); } while (moved && mockupOpen === opening);
    // Closed, or opened again, meanwhile.
    if (mockupOpen !== opening) return;
    if (!d.open) { mockupOpen = null; return; }
    if (!talk.versions.length) {
      const st = o.status(talk);
      if (!st.working && !st.failed) throw new Error(_t("documento não encontrado"));
      const again = btn(_t("Tentar de novo"), () => act(again, async () => { await o.retry(); await refreshLifecycle(); }), { variant: "primary", ic: "refresh" });
      const drop = st.mine ? btn(o.stop.label, () => o.stop.go(drop, () => d.close(), talk), { variant: "ghost" }) : null;
      body.replaceChildren(st.failed ? card({}, empty("alert", _t("O desenho falhou."), "")) : tomWait(h("p", { text: _t("O Cap. Tom está desenhando o protótipo. Você pode fechar e voltar depois.") }), { mood: "tom-working", size: "lg" }));
      d.append(h("div", { class: "dialog-actions" }, drop, st.failed && st.retry ? again : null));
      mockupOpen = waiting;
      d.addEventListener("close", () => { if (mockupOpen === waiting) mockupOpen = null; }, { once: true });
      return;
    }
  } catch (e) { if (mockupOpen === opening) mockupOpen = null; body.replaceChildren(errorCard(e, () => o.reopen())); return; }

  const latest = () => talk.versions[talk.versions.length - 1];
  let shown = latest(), current = shown.screens[0].id;
  const url = (v = shown) => `/api/projects/${pid}/${o.pages || o.path}/${v.version}`;
  const frame = h("iframe", { class: "mockup-frame", title: o.title, sandbox: "allow-scripts", src: url() });
  const busyMark = h("div", { class: "mockup-busy", role: "status", hidden: true }, h("span", { class: "spinner", "aria-hidden": "true" }), _t("O Cap. Tom está redesenhando…"));
  const stage = h("div", { class: "mockup-stage" }, frame, busyMark);
  const tabs = h("div", { class: "segmented mockup-tabs", role: "group", "aria-label": _t("Telas") });
  const note = h("p", { class: "mockup-note" });
  const log = h("ol", { class: "mockup-log", "aria-label": _t("Conversa sobre o mockup") });
  const ask = h("textarea", { class: "textarea", id: "mockupAsk", rows: 3, maxLength: 3000, placeholder: _t("Ex.: botão em cima, três colunas em vez de duas"),
    oninput: () => mockupDraft.write(o.draft, ask.value), onkeydown: (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send.click(); } } });
  ask.value = mockupDraft.read(o.draft);
  const send = btn(_t("Redesenhar"), () => {
    if (!ask.value.trim()) { ask.focus(); return; }
    const s = shown.screens.find((k) => k.id === current);
    return o.redraw(send, `**${s.title}**: ${ask.value.trim()}`, () => { ask.value = ""; mockupDraft.write(o.draft, ""); });
  }, { variant: "secondary", ic: "send" });
  const form = h("div", { class: "stack-sm" }, field(_t("O que você quer mudar?"), ask), h("div", { class: "row", style: "justify-content:flex-end" }, send));
  const actions = h("div", { class: "dialog-actions" });
  const full = iconLink(url(), "external", _t("Abrir em tela cheia"));
  full.target = "_blank"; full.rel = "noopener";

  const confirm = btn(o.confirm.label, () => {
    // A request left in the box would be lost: the person sends it or gives it up.
    if (ask.value.trim()) { ask.focus(); toast(_t("Envie ou apague o seu pedido antes de confirmar."), "error"); return; }
    return o.confirm.go(confirm, () => d.close(), talk);
  }, { variant: "primary", ic: "check" });
  const stop = btn(o.stop.label, () => o.stop.go(stop, () => d.close(), talk), { variant: "ghost" });
  const retry = btn(_t("Tentar de novo"), () => act(retry, async () => { await o.retry(); await refreshLifecycle(); }), { variant: "primary", ic: "refresh" });

  function screenShown(id) {
    if (!shown.screens.some((s) => s.id === id)) return;
    current = id;
    for (const t of tabs.children) t.setAttribute("aria-pressed", String(t.dataset.screen === id));
  }
  function showVersion(v) {
    // The new version opens on the screen the person was looking at.
    const keep = v.screens.some((s) => s.id === current) ? current : v.screens[0].id;
    shown = v;
    frame.src = `${url()}#${keep}`;
    full.href = url();
    draw();
    screenShown(keep);
  }
  const said = (who, text, extra) => h("li", { class: `mockup-msg${extra === "mine" ? " is-mine" : ""}` },
    h("div", { class: "mockup-msg-head" }, h("span", { text: who }), extra instanceof Node ? extra : null), mdView(text));
  function draw() {
    const { working, failed, mine, retry: mayRetry } = o.status(talk);
    const old = shown !== latest();
    tabs.replaceChildren(...shown.screens.map((s) => h("button", { type: "button", class: "seg-btn seg-text", "data-screen": s.id, "aria-pressed": String(s.id === current), onclick: () => { frame.src = `${url()}#${s.id}`; screenShown(s.id); } }, s.title)));
    note.replaceChildren(icon(old ? "clock" : "info", "icon-sm"), old ? _t("Você está vendo a versão {0}.", shown.version) : _t("É um protótipo para testar se a ideia funciona. O resultado final pode ser diferente."),
      ...(old ? [btn(_t("Ver a versão atual"), () => showVersion(latest()), { variant: "ghost", size: "sm" })] : []));
    const tom = _t("Cap. Tom");
    log.replaceChildren(...talk.versions.flatMap((v) => {
      const see = v === shown || talk.versions.length < 2 ? null : btn("", () => showVersion(v), { variant: "ghost", size: "sm", ic: "monitor", title: _t("Ver a versão {0}", v.version), ariaLabel: _t("Ver a versão {0}", v.version) });
      return [v.request ? said(_t("Você"), v.request, "mine") : null, v.answer ? said(`${tom} · ${_t("versão {0}", v.version)}`, v.answer, see) : null].filter(Boolean);
    }), ...(talk.pending ? [said(_t("Você"), talk.pending, "mine")] : []), ...(failed ? [said(tom, _t("O redesenho falhou."))] : []));
    log.scrollTop = log.scrollHeight;
    stage.classList.toggle("is-busy", working);
    busyMark.hidden = !working;
    form.hidden = !(mine || working);
    ask.disabled = send.disabled = working;
    confirm.disabled = working || old;
    const buttons = failed && mayRetry ? [retry] : mine || working ? [stop, confirm] : [];
    stop.disabled = working;
    actions.replaceChildren(...buttons);
    actions.hidden = !buttons.length;
  }
  // Links inside the mockup move it too: the tabs follow the screen on show.
  const follow = (e) => { if (e.source === frame.contentWindow && e.data && typeof e.data.mockupScreen === "string") screenShown(e.data.mockupScreen); };
  addEventListener("message", follow);
  const me = { async sync() {
    if (!state.lifecycle || state.lifecycle.project.id !== pid) return;
    const before = latest().version;
    try { talk = await load(); } catch { return; }
    if (mockupOpen !== me) return;
    if (latest().version !== before) showVersion(latest());
    else { shown = talk.versions.find((v) => v.version === shown.version) || latest(); draw(); }
  } };
  mockupOpen = me;
  d.addEventListener("close", () => { removeEventListener("message", follow); if (mockupOpen === me) mockupOpen = null; d.replaceChildren(); }, { once: true });
  const devices = h("div", { class: "segmented mockup-devices", role: "group", "aria-label": _t("Tamanho da tela") },
    ...[["monitor", _t("Computador")], ["smartphone", _t("Celular")]].map(([ic, label]) => h("button", { type: "button", class: "seg-btn", title: label, "aria-label": label, "aria-pressed": String(ic === "monitor"), onclick: (e) => {
      stage.classList.toggle("is-phone", ic === "smartphone");
      for (const b of devices.children) b.setAttribute("aria-pressed", String(b === e.currentTarget));
    } }, icon(ic))));
  head.replaceChildren(head.firstChild, h("div", { class: "row" }, devices, full, x));
  body.replaceChildren(note, h("div", { class: "mockup-cols" }, h("div", { class: "mockup-view" }, tabs, stage), h("div", { class: "mockup-talk" }, log, form)));
  d.append(actions);
  draw();
}
function mockupSync() { if (mockupOpen) void mockupOpen.sync(); }
/** While it is drawn: the first time it can be skipped; a redraw is followed in the mockup itself. */
function mockupStepButton(s) {
  // A prototype of an idea never holds the project.
  if (s.stage === "idea") return null;
  const drawn = state.lifecycle && state.lifecycle.artifacts.some((a) => a.kind === "mockup");
  if (drawn) return btn(_t("Abrir o mockup"), () => mockupDialog(state.project.id), { variant: "secondary", ic: "monitor" });
  return can("confirm_checkpoints") ? skipMockupButton() : null;
}
/** The mockup is ready to try: the card only opens it, because the decision is taken using it. */
function mockupCard(pid, cp) {
  const doc = state.lifecycle && state.lifecycle.artifacts.find((a) => a.kind === "mockup");
  const allowed = canDecide(cp);
  return card({ class: "card-attention", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" },
    h("div", { class: "attention-head" }, icon("hand"), h("h2", { id: "cpTitle", text: _t("Teste o mockup") })),
    doc && doc.summary ? h("div", { class: "summary md-box" }, mdView(doc.summary)) : null,
    allowed ? null : tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode decidir. Você será avisado aqui quando houver novidade.") }), { mood: "tom-thinking", live: false }),
    h("div", { class: "btn-group" }, btn(_t("Abrir o mockup"), () => mockupDialog(pid), { variant: allowed ? "primary" : "secondary", ic: "monitor" })));
}

function renderCheckpoint(pid, cp) {
  if (cp.mockup) return mockupCard(pid, cp);
  if (cp.review && cp.review.decide.length) return reviewDecision(pid, cp);
  if (cp.kind === "rounds_exhausted" && cp.stage.startsWith("gate:")) return gateDecision(pid, cp);
  const release = cp.kind === "release" && state.lifecycle && state.lifecycle.releases.find((r) => `release:${r.id}` === cp.stage);
  if (release && cp.delivery) return deliveryCard(pid, cp, release);
  const title = { confirm: _t("Sua confirmação"), rounds_exhausted: _t("As rodadas de revisão acabaram: decida"), release: _t("Aprovação da release") }[cp.kind] || _t("Decisão pendente");
  const allowed = canDecide(cp);
  const c = card({ class: "card-attention", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" },
    h("div", { class: "attention-head" }, icon("hand"), h("h2", { id: "cpTitle", text: title })),
    cp.kind === "rounds_exhausted" ? haikuSummary("checkpoint", cp.id) : null,
    cp.review ? roundReview(cp) : h("div", { class: "summary md-box" }, mdView(cp.summary)));
  const made = cp.stage === "prd_checkpoint" ? decidedButton(pid, { label: true }) : null;
  if (made) c.append(h("div", {}, made));
  if (cp.kind === "confirm" && cp.change) c.append(h("div", {}, btn(_t("Ver o que mudou"), () => docChangeDialog(pid, cp.change), { ic: "columns", variant: "ghost" })));
  if (release) c.append(h("div", { class: "stack-sm" }, prLine(release), h("div", {}, btn(_t("Ver mudanças"), () => releaseChanges(release), { ic: "branch", variant: "ghost" }))));
  if (!allowed) { c.append(tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode decidir. Você será avisado aqui quando houver novidade.") }), { mood: "tom-thinking", live: false }), h("div", {}, explainButton("checkpoint", cp.id))); return c; }
  const note = h("textarea", { class: "textarea", rows: 3, placeholder: _t("Escreva e clique de novo para enviar") });
  // The note opens only for a decision that needs it (send back with changes); approving takes one click.
  const noteField = cp.kind !== "rounds_exhausted" ? field(cp.kind === "release" ? _t("O que precisa mudar") : _t("Mudanças pedidas"), note) : null;
  if (noteField) noteField.hidden = true;
  const buttons = cp.options.map((o, i) => {
    const needsNote = noteField && i > 0;
    const b = btn(o.label, () => {
      if (needsNote && (noteField.hidden || !note.value.trim())) { noteField.hidden = false; note.focus(); if (!note.value.trim()) return; }
      return act(b, async () => {
        await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/decide`, { decision: o.id, note: note.value || undefined });
        await refreshLifecycle();
      }, _t("Decisão registrada."));
    }, { variant: i === 0 ? "primary" : "secondary" });
    return b;
  });
  // A missing note field must not reach append(): the DOM turns null into the text "null".
  c.append(...[noteField, h("div", { class: "btn-group" }, ...buttons, explainButton("checkpoint", cp.id))].filter(Boolean));
  return c;
}

/** Opens what the AI decided in the requirements without anyone asking; null when there is nothing. */
function decidedButton(pid, { label = false } = {}) {
  const doc = state.lifecycle && state.lifecycle.project.id === pid && state.lifecycle.artifacts.find((a) => a.kind === "prd");
  const list = (doc && doc.decided) || [];
  if (!list.length) return null;
  const name = _t("O que a IA decidiu");
  return btn(label ? `${name} (${list.length})` : "", () => decidedDialog(pid, list), { ic: "sparkle", variant: "ghost", ...(label ? {} : { size: "sm", title: name, ariaLabel: name }) });
}
/** The rules the AI made up, each one correctable: now, while the requirements wait for confirmation; later, as a request. */
function decidedDialog(pid, list) {
  let d = $("decidedDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "decidedDialog", "aria-labelledby": "decidedDialogTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: _t("O que a IA decidiu"), id: "decidedDialogTitle" });
  const cp = state.lifecycle && state.lifecycle.openCheckpoint;
  const waiting = cp && cp.stage === "prd_checkpoint" && canDecide(cp) ? cp : null;
  const allowed = waiting || (state.lifecycle.project.engine !== "idle" && canReport());
  const notes = list.map(() => null);
  const written = () => list.map((r, i) => ({ r, text: notes[i] ? notes[i].value.trim() : "" })).filter((n) => n.text);
  const send = btn(_t("Enviar correções"), async () => {
    const text = written().map(({ r, text }) => `- ${r.text}\n  ${_t("Correção:")} ${text}`).join("\n");
    if (!waiting) { d.close(); newItemDialog({ text, kind: "change" }); return; }
    if (await act(send, async () => { await api("POST", `/api/projects/${pid}/checkpoints/${waiting.id}/decide`, { decision: "request_changes", note: text }); }, _t("Decisão registrada."))) { d.close(); await refreshLifecycle(); }
  }, { variant: "primary" });
  send.disabled = true;
  const row = (r, i) => {
    const li = h("li", { class: "stack-sm" });
    const edit = allowed ? btn("", () => {
      if (notes[i]) { notes[i].focus(); return; }
      notes[i] = h("textarea", { class: "textarea", rows: 2, maxlength: 2000, placeholder: _t("Como deve ser"), "aria-label": _t("Como deve ser: {0}", r.text), oninput: () => { send.disabled = !written().length; } });
      li.append(notes[i]); notes[i].focus();
    }, { variant: "ghost", size: "sm", ic: "edit", title: _t("Corrigir"), ariaLabel: _t("Corrigir: {0}", r.text) }) : null;
    li.append(h("div", { class: "decided-rule" }, h("span", { class: "grow", text: r.text }), edit));
    return li;
  };
  d.replaceChildren(head, h("div", { class: "dialog-body" }, h("ul", { class: "decided-list" }, ...list.map(row))),
    ...(allowed ? [h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), send)] : []));
  d.showModal(); x.focus();
}

/** What the person was choosing on each gate's decision: the card is drawn again while the diagnosis comes. */
const gateDrafts = new Map();
/**
 * A milestone that keeps failing its tests: why (found out by the AI), the ways out it proposes, and the
 * person's own. Without a diagnosis, the next try as it is or, when something can still go up, stronger.
 */
function gateDecision(pid, cp) {
  const r = cp.review, dx = cp.diagnosis, found = dx && dx.state === "done" ? dx : null, looking = !!dx && dx.state === "running";
  const allowed = canDecide(cp);
  const failures = (r && r.failures) || [];
  const c = card({ class: "card-attention", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" },
    h("div", { class: "decision-top" }, h("div", { class: "attention-head" }, icon("hand"), h("h2", { id: "cpTitle", text: _t("O marco não passou nos testes") })),
      dx ? execButton({ title: _t("Investigação"), stepId: dx.stepId }) : null,
      allowed ? moreMenu([
        [_t("Aceitar como está"), async (b) => { if (await confirmDialog({ title: _t("Aceitar sem passar nos testes?"), text: _t("O próximo marco começa com o problema em aberto."), ok: _t("Aceitar como está"), danger: false })) return decide(b, "accept"); }],
        [_t("Parar"), (b) => decide(b, "stop")],
      ]) : null),
    looking ? tomWait(h("p", { text: _t("Investigando por que não passou…") }))
      : found ? h("div", { class: "decision-context prose md" }, mdBlocks(found.cause))
      : haikuSummary("checkpoint", cp.id));
  // With the build or the tests failing nobody scored anything: what failed says more than a zero.
  const details = r && r.failures
    ? failures.length ? disclosure(failures.length === 1 ? _t("1 teste falhou") : _t("{0} testes falharam", failures.length), h("ul", { class: "small stack-sm" }, ...failures.map((f) => h("li", { class: "mono", text: f })))) : null
    : r ? (found ? disclosure(_t("Detalhes"), roundReview(cp)) : roundReview(cp)) : null;
  if (details) c.append(details);
  if (!allowed) { c.append(tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode decidir. Você será avisado aqui quando houver novidade.") }), { mood: "tom-thinking", live: false }), h("div", {}, explainButton("checkpoint", cp.id))); return c; }

  const up = !found && cp.raise;
  const step = (from, to) => h("span", { class: "opt-desc row raise-step" }, from, icon("chevron-right", "icon-sm"), h("strong", { text: to }));
  const desc = (text) => (text ? h("span", { class: "opt-desc", text }) : null);
  const list = [
    ...(found ? found.options.map((o, i) => ({ id: `found-${i}`, label: o.label, desc: desc(o.description), decision: o.action === "rerun" ? "rerun" : "guide",
      note: [o.description ? `${o.label}: ${o.description}` : o.label, o.guidance].filter(Boolean).join("\n\n") })) : []),
    up && up.model && { id: "raise_model", label: _t("Subir o modelo"), desc: step(levelLabel(up.now.model), levelLabel(up.model)) },
    up && up.effort && { id: "raise_effort", label: _t("Subir o esforço"), desc: step(EFFORT_NAMES[up.now.effort], EFFORT_NAMES[up.effort]) },
    found ? null : { id: "another_round", label: _t("Tentar mais uma vez"), desc: desc(_t("Sem mudar nada")) },
    found && found.options.some((o) => o.action === "rerun") ? null : { id: "rerun", label: _t("Já corrigi: testar de novo") },
    { id: "own", label: _t("Dizer como corrigir"), decision: "guide" },
  ].filter(Boolean);
  const best = found ? "found-0" : up ? up.recommended : null;
  let d = gateDrafts.get(cp.id);
  if (!d) gateDrafts.set(cp.id, d = { pick: null, text: "" });
  // A choice the person made stays when the diagnosis arrives, unless it is no longer offered.
  if (!list.some((o) => o.id === d.pick)) d.pick = null;
  const picked = () => list.find((o) => o.id === (d.pick || best));
  const own = h("textarea", { class: "textarea", rows: 3, maxlength: "4000", placeholder: _t("O que a correção deve fazer?"), "aria-label": _t("O que a correção deve fazer?") });
  own.value = d.text;
  own.addEventListener("input", () => { d.text = own.value; sync(); });
  const opts = list.map((o) => h("button", { type: "button", class: "option", role: "radio", onclick: () => { d.pick = o.id; sync(); if (o.id === "own") own.focus(); } },
    h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
    h("span", { class: "stack-sm raise-opt" }, h("span", { class: "row" }, h("span", { class: "opt-label", text: o.label }),
      o.id === best ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null), o.desc || null)));
  const decide = (b, decision, note) => act(b, async () => {
    await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/decide`, { decision, note });
    gateDrafts.delete(cp.id);
    await refreshLifecycle();
  }, _t("Decisão registrada."));
  const go = btn(_t("Continuar"), () => { const o = picked(); return decide(go, o.decision || o.id, o.id === "own" ? d.text.trim() : o.note && o.note.slice(0, 4000)); }, { variant: "primary" });
  const sync = () => {
    const o = picked();
    opts.forEach((b, i) => b.setAttribute("aria-checked", String(list[i] === o)));
    own.hidden = !o || o.id !== "own";
    go.disabled = !o || (o.id === "own" && !d.text.trim());
  };
  sync();
  const ask = !looking && !found ? btn(_t("Investigar com o Cap. Tom"), () => act(ask, async () => { await api("POST", `/api/projects/${pid}/checkpoints/${cp.id}/diagnose`, {}); await refreshLifecycle(); }), { variant: "secondary", ic: "sparkle" }) : null;
  c.append(h("h3", { id: "gateAsk", text: _t("Como seguir?") }),
    h("div", { class: "options raise-options", role: "radiogroup", "aria-labelledby": "gateAsk" }, ...opts, own),
    h("div", { class: "decision-foot" }, ask || explainButton("checkpoint", cp.id), go));
  return c;
}

const SEV_BADGE = { critical: "danger", high: "danger", medium: "warning", low: "muted" };
const DIMENSIONS = { spec: _t("Especificação"), sequencing: _t("Sequência"), security: _t("Segurança"), tests: _t("Testes"), testability: _t("Testabilidade"), a11y: _t("Acessibilidade"),
  clarity: _t("Clareza"), completeness: _t("Completude"), consistency: _t("Consistência"), feasibility: _t("Viabilidade"), scope: _t("Escopo"), ux: "UX", ui: "UI", architecture: _t("Arquitetura"), performance: _t("Desempenho"), quality: _t("Qualidade"), code_quality: _t("Qualidade do código"),
  scale: _t("Volumes grandes"), data: _t("Dados"), dependencies: _t("Dependências"), operations: _t("Operação"), docs: _t("Documentação"), copy: _t("Textos"), usability: _t("Usabilidade"), visual: "Visual" };
const dimLabel = (d) => DIMENSIONS[d] || d;

/** The last round of a QA gate, visually: the overall score against the cut-off, each dimension against its minimum, then the findings that block. */
function roundReview(cp) {
  const r = cp.review;
  const pct = (v) => `${Math.max(0, Math.min(100, Number(v) || 0))}%`;
  const meter = (label, score, min, ok) => h("div", { class: "meter" + (ok ? "" : " meter-bad") },
    h("div", { class: "meter-head" }, h("span", { class: "meter-label", text: label }),
      h("span", { class: "meter-value num" }, h("strong", { text: String(score) }), h("span", { class: "muted", text: _t(" / mín. {0}", min) }))),
    h("div", { class: "meter-track", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(score), "aria-valuetext": _t("{0} de mínimo {1}", score, min) },
      h("span", { class: "meter-fill", style: `width:${pct(score)}` }), h("span", { class: "meter-min", style: `left:${pct(min)}`, title: _t("mínimo {0}", min) })));
  const blocks = (f) => (f.severity === "critical" || f.severity === "high") && !f.advisory;
  const blocking = r.findings.filter(blocks);
  const rest = r.findings.filter((f) => !blocks(f));
  const findingItem = (f) => h("li", { class: "finding" },
    h("div", { class: "row" }, h("span", { class: `badge badge-${SEV_BADGE[f.severity] || "muted"}` }, icon(f.severity === "low" ? "info" : "alert"), SEVERITY[f.severity] || f.severity),
      h("span", { class: "badge badge-muted", text: dimLabel(f.dimension) }), h("strong", { class: "small", text: f.title })),
    f.detail ? h("div", { class: "small prose md" }, mdBlocks(f.detail)) : null,
    f.suggestion ? h("p", { class: "small muted prose" }, h("strong", { text: _t("Sugestão: ") }), mdInline(f.suggestion)) : null,
    (f.file || f.section) ? h("span", { class: "xs muted mono" }, f.file || null, f.file && f.section ? " · " : null, f.section ? mdInline(f.section) : null) : null);
  const failing = r.scores.filter((d) => !d.ok);
  const passing = r.scores.filter((d) => d.ok);
  return h("div", { class: "round-review stack" },
    h("p", { class: "small muted", text: cp.stage.startsWith("gate:") ? (r.round === 1 ? _t("Não passou depois de 1 tentativa.") : _t("Não passou depois de {0} tentativas.", r.round))
      : _t("Não passou depois de {0} {1}. Aceite como está, tente mais uma vez ou pare.", r.round, r.round === 1 ? _t("tentativa") : _t("tentativas")) }),
    h("div", { class: "meters" },
      meter(_t("Nota geral"), r.overall, r.cutoff, r.overall >= r.cutoff),
      ...failing.map((d) => meter(dimLabel(d.dimension), d.score, d.min, false))),
    passing.length ? h("div", { class: "row" }, h("span", { class: "xs muted", text: _t("No mínimo:") }),
      ...passing.map((d) => h("span", { class: "stat-chip stat-good" }, icon("check", "icon-sm"), `${dimLabel(d.dimension)} ${d.score}`))) : null,
    blocking.length ? h("div", { class: "stack-sm" }, h("h3", { text: _t("{0} {1} em aberto", blocking.length, blocking.length === 1 ? _t("achado crítico ou alto") : _t("achados críticos ou altos")) }),
      h("ul", { class: "findings" }, ...blocking.map(findingItem))) : null,
    rest.length ? disclosure(`${rest.length === 1 ? _t("Outro achado") : _t("Outros {0} achados", rest.length)}`, h("ul", { class: "findings" }, ...rest.map(findingItem))) : null,
    state.verbose ? h("div", { class: "summary md-box" }, mdView(cp.summary)) : null);
}

/** An option's label; "(Recomendado)" written by Claude becomes a badge beside it. */
function optLabel(text) {
  const m = /\s*\((recomendad[oa]|recommended)\)\s*$/i.exec(text || "");
  const label = m ? text.slice(0, m.index) : text;
  return h("span", { class: "row", style: "gap:var(--space-2)" }, h("span", { class: "opt-label", text: label }), m ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null);
}
function renderAsk(step, ask) {
  const send = (b, answers, allow, remember, files) => act(b, async () => {
    try {
      const s = await api("POST", `/api/projects/${step.projectId}/steps/${step.stepId}/answers`, { askId: ask.askId, answers, allow, remember, files });
      askDrafts.delete(ask.askId);
      keepStep(s); scheduleRender();
    } catch (e) {
      // A request that is no longer pending leaves the screen with the step as it is now.
      if (e.body && e.body.step) { keepStep(e.body.step); scheduleRender(); }
      throw e;
    }
  }, _t("Resposta enviada."));
  if (ask.kind === "permission") {
    const what = (/^(bash|write|edit|run_\w+|start_service|http_request)$/.test(ask.tool) ? ask.detail || "" : `${ask.tool}${ask.detail ? " " + ask.detail : ""}`).trim();
    const risk = ask.risk;
    // Red only where the worst case cannot be undone; an older request without a level is treated as high.
    const high = Boolean(risk) && (risk.level || "high") === "high";
    // The title says what can happen, in plain words; without a flagged risk it asks the plain question.
    const title = risk ? risk.title : /^(bash|run_\w+|start_service)$/.test(ask.tool) ? _t("Rodar este comando?") : ask.tool === "write" || ask.tool === "edit" ? _t("Alterar um arquivo fora do projeto?") : _t("Permitir esta ação?");
    // Only the part of the command that triggered the request is marked: that is what a person must not miss.
    const code = codeBlock(what, { copy: false });
    const at = risk && risk.command ? what.indexOf(risk.command) : -1;
    if (at >= 0) code.replaceChildren(what.slice(0, at), h("mark", { class: "risk-mark", text: risk.command }), what.slice(at + risk.command.length));
    const c = card({ class: high ? "card-attention card-risk ask-card" : "card-attention ask-card" },
      h("div", { class: "attention-head" }, icon(high ? "alert" : "shield"), h("h2", { text: title })),
      // What it is asking, in plain words, written by a small model with the task's context (comes a few seconds later).
      ask.explain ? h("div", { class: "ask-explain" }, icon("sparkle"), h("p", { class: "prose" }, mdInline(ask.explain)))
        : ask.explain === null ? h("div", { class: "ask-explain", role: "status", "aria-busy": "true" }, icon("sparkle"), h("span", { class: "skeleton sk-line", style: "width:70%" })) : null,
      code,
      h("p", { class: "small muted", text: _t("Pedido por {0}", stepLabel(step)) }));
    const explain = explainButton("ask", `${step.stepId}/${ask.askId}`);
    if (!canAnswer(ask)) { c.append(tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode autorizar comandos neste projeto.") }), { mood: "tom-thinking", live: false }), h("div", {}, explain)); return c; }
    const allow = btn(_t("Permitir"), () => send(allow, {}, true), { variant: high ? "danger" : "primary", ic: "check" });
    const deny = btn(_t("Negar"), () => send(deny, {}, false), { variant: "secondary", ic: "x" });
    const always = alwaysAllowButton(step, ask, high, send);
    // On a phone the answer stays under the thumb while the command scrolls.
    c.append(h("div", { class: "btn-group ask-actions" }, allow, deny, always, explain));
    return c;
  }
  if (!canAnswer(ask)) return card({ class: "card-attention" }, h("div", { class: "attention-head" }, icon("hand"), h("h2", { text: _t("O Cap. Tom tem perguntas") })),
    tomWait(h("p", { class: "small muted", text: _t("Aguardando resposta de quem participa do projeto.") }), { mood: "tom-thinking", live: false }));
  return questionCard(step, ask, (b, answers, files) => send(b, answers, undefined, undefined, files));
}

/**
 * "Permitir sempre…": allows this request and leaves a rule on the project, so the same kind stops asking.
 * Never offered for a high risk. A command's rule covers its first two words ("npm install") or the exact text;
 * a read from another address, its site.
 */
function alwaysAllowButton(step, ask, high, send) {
  if (high || !ask.detail) return null;
  const b = btn("", () => {
    let d = $("alwaysDialog");
    if (!d) { d = h("dialog", { class: "dialog", id: "alwaysDialog", "aria-labelledby": "alwaysTitle" }); document.body.append(d); }
    const { head } = dialogHead(d, { title: _t("Permitir sempre neste projeto"), id: "alwaysTitle" });
    const detail = ask.detail.trim();
    const prefix = detail.split(/\s+/).slice(0, 2).join(" ");
    const pick = (match) => { d.close(); send(b, {}, true, match); };
    const opt = (label, sub, match) => h("button", { type: "button", class: "move-opt", onclick: () => pick(match) },
      h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label" }, label), sub ? h("span", { class: "opt-desc", text: sub }) : null));
    const sites = ask.risk && ask.risk.sites;
    const opts = sites && sites.length
      ? [opt(h("span", {}, _t("Leituras em "), h("code", { text: sites.join(", ") })), null, "site"), opt(_t("Só este pedido exato"), null, "exact")]
      : ask.tool === "bash" && prefix !== detail && !sites
      ? [opt(h("span", {}, _t("Comandos que começam com "), h("code", { text: prefix })), _t("Qualquer variação deste comando"), "prefix"), opt(_t("Só este comando exato"), null, "exact")]
      : [opt(_t("Só este pedido exato"), null, "exact")];
    d.replaceChildren(head, h("div", { class: "dialog-body stack-sm" }, ...opts,
      h("p", { class: "small muted", text: _t("Você remove a regra em Configurações do projeto.") })));
    d.showModal();
  }, { variant: "ghost", ic: "check-circle", title: _t("Permitir sempre…"), ariaLabel: _t("Permitir sempre…") });
  return b;
}

// ── Construction board ──
// One glance at the moment of the project: what is being built, what waits, what is done. Details open on a click.
const BOARD_CAP = 8;
const BOARD_COLS = [
  { id: "todo", label: _t("A fazer"), match: (t) => t.status === "todo" || t.status === "blocked" },
  { id: "doing", label: _t("Fazendo"), match: (t) => t.status === "doing" },
  { id: "review", label: _t("Em revisão"), match: (t) => t.status === "review" },
  { id: "done", label: _t("Pronto"), match: (t) => t.status === "done" || t.status === "skipped" },
];
function constructionMoment(rel, ms, tasks, l) {
  if (!rel) return null;
  const mine = l.openCheckpoint && l.openCheckpoint.kind === "release";
  if (rel.releaseStatus === "awaiting_approval") return { tone: "attention", ic: "hand", text: mine ? _t("A release espera sua aprovação") : _t("A release espera aprovação") };
  if (rel.releaseStatus === "reviewing") return { tone: "info", ic: "gauge", text: _t("Revisando a release antes da aprovação") };
  if (rel.releaseStatus === "finalizing") return { tone: "info", ic: "tag", text: _t("Publicando a release") };
  if (rel.releaseStatus === "released") return { tone: "success", ic: "check-circle", text: _t("Release {0} publicada", rel.releaseSeq) };
  if (l.project.engine === "blocked") return { tone: "danger", ic: "alert", text: _t("Construção parada: veja o que precisa de você") };
  if (ms && ms.milestoneStatus === "qa") return { tone: "info", ic: "gauge", text: _t("Testando {0}", ms.milestone) };
  const doing = tasks.filter((t) => t.status === "doing");
  if (doing.length) return { tone: "info", ic: "activity", text: _t("Construindo {0}", doing.length === 1 ? doing[0].title : _t("{0} tarefas", doing.length)) };
  return { tone: "muted", ic: "clock", text: _t("Esperando a próxima tarefa") };
}
/** Dialog header: eyebrow, title and an X that closes the dialog. */
function dialogHead(d, { eyebrow, title, id }) {
  const x = btn("", () => d.close(), { variant: "ghost", ic: "x", ariaLabel: _t("Fechar"), title: _t("Fechar") });
  x.classList.add("dialog-x");
  return { x, head: h("div", { class: "dialog-head" }, h("div", {}, eyebrow ? h("span", { class: "xs muted mono", text: eyebrow }) : null, h("h2", { id, text: title })), x) };
}
/** The person's own words of a request to Claude, without the note the server adds for Claude. */
function instructionText(desc) {
  const lines = String(desc || "").split("\n");
  return lines.slice(2, lines.length - 2).join("\n").trim() || desc;
}
/** A task has its own address (#/p/<id>/task/T-005): the dialog opens from it and can be shared. */
function openTask(key) { location.hash = `#/p/${state.project.id}/task/${key}`; }
function taskDialog(t, l) {
  let d = $("taskDialog");
  if (!d) {
    d = h("dialog", { class: "dialog dialog-wide", id: "taskDialog", "aria-labelledby": "taskDialogTitle" }); document.body.append(d);
    d.addEventListener("close", () => { if (state.stepsDialog && state.stepsDialog.host) state.stepsDialog = null; });
    // Closing goes back to the page the task opened on, without a new entry in the history.
    d.addEventListener("close", () => { if (/\/task\//.test(location.hash) && state.project) history.replaceState(null, "", `#/p/${state.project.id}/${state.route && state.route.tab || "overview"}`); });
  }
  d.dataset.task = t.key;
  const rows = [
    [_t("Estado"), badge(t.status, TASK[t.status] || t.status)],
    [_t("Marco"), h("span", { text: t.milestone ? `${t.label || ""} ${t.milestone}`.trim() : _t("Sem release") })],
    t.instruction || !t.estimate ? null : [_t("Tamanho"), h("span", { text: t.estimate })],
    (t.dependsOn || []).length ? [_t("Depende de"), h("span", { class: "row" }, ...t.dependsOn.map((k) => refLink(k)))] : null,
    t.issueKey ? [_t("Pedido"), refLink(t.issueKey)] : null,
    runTime(t, taskStep(t.key)) ? [_t("Tempo de execução"), h("span", {}, runTime(t, taskStep(t.key)), runDetail(t.run, true) ? ` · ${runDetail(t.run, true)}` : "")] : null,
    taskCost(t.key) ? [_t("Custo"), h("span", { class: "num", text: money(taskCost(t.key)) })] : null,
    modelChip(t, taskStep(t.key)) ? [_t("Modelo"), h("div", { class: "stack-sm" }, h("div", {}, modelChip(t, taskStep(t.key))), modelWhyLine(taskStep(t.key)))] : null,
    t.commit ? ["Commit", h("span", { class: "mono", text: t.commit.slice(0, 12) })] : null,
    t.blockedReason ? [_t("Por que parou"), h("div", { class: "stack-sm" }, h("span", { text: humanFailure(t.blockedReason) }),
      isConflict(t) && can("run_steps") ? h("div", {}, btn(_t("Resolver conflito"), () => { d.close(); conflictDialog(t); }, { variant: "primary", ic: "branch" })) : null,
      humanFailure(t.blockedReason) !== t.blockedReason ? disclosure(_t("Detalhes"), codeBlock(t.blockedReason, { copy: true })) : null)] : null,
  ].filter(Boolean);
  const acc = Array.isArray(t.acceptance) && t.acceptance.length ? h("div", { class: "stack-sm" }, h("h3", { text: _t("Critérios de aceite") }),
    h("ul", { class: "md" }, ...t.acceptance.map((a) => h("li", {}, mdInline(typeof a === "string" ? a : a.text || a.criterion || JSON.stringify(a)))))) : null;
  const asked = t.instruction && instructionText(t.description) !== t.title ? h("div", { class: "stack-sm" }, h("h3", { text: _t("Pedido") }), h("p", { class: "prose", text: instructionText(t.description) }))
    : !t.instruction && t.description && t.description.trim() !== t.title ? h("div", { class: "stack-sm" }, h("h3", { text: _t("Descrição") }), h("div", { class: "md" }, mdBlocks(t.description))) : null;
  const result = t.summary ? h("div", { class: "stack-sm" }, h("h3", { text: t.instruction ? _t("Resposta") : _t("Resultado") }), h("div", { class: "md-box" }, mdView(t.summary))) : null;
  const { x, head } = dialogHead(d, { eyebrow: t.key, title: t.title, id: "taskDialogTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body" },
    h("dl", { class: "kv" }, ...rows.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)])), asked, result, acc, taskControls(t, d),
    t.status !== "todo" || taskStep(t.key) ? taskRun(t, d) : null),
    h("div", { class: "dialog-actions" }, h("a", { class: "btn btn-ghost", href: `#/p/${state.project.id}/backlog`, onclick: () => d.close() }, _t("Ver no backlog")),
      t.commit || t.status === "doing" ? btn(_t("Ver mudanças"), () => { d.close(); taskChanges(t); }, { ic: "branch" }) : null));
  d.showModal(); x.focus();
}
// ── Conflicts: a task that could not be integrated, resolved in the browser (no command line) ──
/** What the task's steps in memory cost (the running ones and those already loaded). */
function taskCost(key) {
  let n = 0;
  for (const s of state.steps.values()) if (s.taskKey === key) n += Number(s.costUsd || 0);
  return n;
}
const isConflict = (t) => t.status === "blocked" && /conflito|CONFLICT/i.test(t.blockedReason || "");
const conflicted = (l) => (l.plan || []).filter((t) => t.key && isConflict(t));
function conflictFix(l) {
  const ts = conflicted(l);
  if (!ts.length || !can("run_steps")) return null;
  return h("div", { class: "row" }, ...ts.map((t) =>
    btn(ts.length > 1 ? _t("Resolver {0}", t.key) : _t("Resolver conflito"), () => conflictDialog(t), { variant: "primary", ic: "branch" })));
}
/** The lines a stretch ends with: the person's own text, or the sides they kept (both: joined line by line against the base). */
function hunkLines(x) {
  if (x.edited != null) return x.edited.split("\n");
  if (x.take.ours && x.take.theirs) return mergeBoth(x.s, x.first).lines;
  return x.take.ours ? x.s.ours : x.take.theirs ? x.s.theirs : [];
}
const takeOf = (pick) => ({ ours: pick === "ours" || pick === "both", theirs: pick === "theirs" || pick === "both" });

/**
 * Word-level differences between two texts: for each side, its pieces marked
 * `diff: true` where the other side has something else. Falls back to whole
 * lines when the texts are too long for a word-by-word comparison.
 */
function wordDiff(a, b) {
  const tok = (s) => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  let x = tok(a), y = tok(b);
  if (x.length * y.length > 2_000_000) { x = a.split(/(?<=\n)/); y = b.split(/(?<=\n)/); }
  if (x.length * y.length > 2_000_000) return [[{ text: a, diff: a !== b }], [{ text: b, diff: a !== b }]];
  const n = x.length, m = y.length, L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const left = [], right = [];
  const push = (arr, text, diff) => { const last = arr[arr.length - 1]; if (last && last.diff === diff) last.text += text; else arr.push({ text, diff }); };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { push(left, x[i++], false); push(right, y[j++], false); }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) push(right, y[j++], true);
    else push(left, x[i++], true);
  }
  // Whitespace alone between two changes reads as part of the change.
  for (const arr of [left, right]) for (let k = 1; k < arr.length - 1; k++) if (!arr[k].diff && !arr[k].text.trim() && arr[k - 1].diff && arr[k + 1].diff) arr[k].diff = true;
  return [left, right];
}

/** `t`: a task that could not be integrated; or `repo`: the local base and the remote's, joined ({ base, onDone }). */
async function conflictDialog(t, repo) {
  const pid = state.project.id;
  let d = $("conflictDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "conflictDialog", "aria-labelledby": "conflictTitle" }); document.body.append(d); }
  const SIDE = repo ? { ours: "Local", theirs: _t("Remoto") } : { ours: _t("Já integrado"), theirs: _t("Esta tarefa") };
  const resolveUrl = repo ? `/api/projects/${pid}/repo/resolve` : `/api/projects/${pid}/tasks/${t && t.key}/resolve`;
  const { head } = dialogHead(d, { eyebrow: repo ? repo.base : t.key, title: _t("Resolver conflito"), id: "conflictTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(5));
  const footer = h("div", { class: "dialog-actions", style: "align-items:center" });
  d.replaceChildren(head, body, footer);
  d.showModal();
  const done = async (msg) => { d.close(); toast(msg); if (repo) await repo.onDone(); else await refreshLifecycle(); };
  const taskAct = (b, action, msg) => act(b, async () => {
    await api("POST", `/api/projects/${pid}/tasks/${t.key}/action`, { action });
    await done(msg);
  });
  let c;
  try { c = await api("GET", repo ? `/api/projects/${pid}/repo/conflict` : `/api/projects/${pid}/tasks/${t.key}/conflict`); }
  catch (e) {
    if (repo) { body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] })); footer.replaceChildren(); return; }
    const redo = btn(_t("Refazer a tarefa"), () => taskAct(redo, "retry", _t("{0} volta para a fila.", t.key)), { variant: "primary", ic: "refresh" });
    body.replaceChildren(h("div", { class: "alert alert-warning" }, icon("alert"), h("div", { class: "alert-body" },
      h("span", { class: "alert-title", text: e.message || _t("Não foi possível abrir o conflito.") }))));
    footer.replaceChildren(redo);
    return;
  }
  if (!c.files.length) {
    const go = btn(repo ? _t("Juntar agora") : _t("Integrar agora"), () => act(go, async () => {
      await api("POST", resolveUrl, { target: c.target, source: c.source, files: [] });
      await done(repo ? _t("Versões juntadas.") : _t("{0} integrada.", t.key));
    }), { variant: "primary", ic: "check" });
    body.replaceChildren(h("p", { text: _t("O conflito não existe mais.") }));
    footer.replaceChildren(go);
    return;
  }

  // Every stretch in conflict, with what surrounds it and what the person keeps.
  const hunks = [];
  for (const f of c.files) {
    if (f.kind !== "content") {
      const sug = f.ours !== f.theirs ? (f.theirs ? "theirs" : "ours") : null;
      hunks.push({ f, file: true, pick: sug, suggested: sug });
      continue;
    }
    f.segments.forEach((s, i) => {
      if ("same" in s) return;
      const before = f.segments[i - 1], after = f.segments[i + 1];
      const sug = mergeSuggest(s);
      hunks.push({ f, s, suggested: sug, take: takeOf(sug), first: "ours", edited: null, done: !!sug,
        before: before && "same" in before ? before.same.slice(-3) : [], after: after && "same" in after ? after.same.slice(0, 3) : [] });
    });
  }
  const resolved = (x) => x.file ? !!x.pick : x.done;
  const plans = [
    { id: "pick", label: _t("Escolher o que fica"), desc: _t("Um trecho por vez, comparando as duas versões.") },
    { id: "redo", label: _t("Refazer a tarefa"), desc: _t("O Cap. Tom refaz a tarefa a partir do código já integrado.") },
    { id: "drop", label: _t("Descartar esta tarefa"), desc: _t("Fica só o que já está integrado.") },
  ];
  const recommended = hunks.every((x) => x.suggested) ? "pick" : "redo";
  let plan = recommended;
  let step = repo ? 0 : -1; // -1: what to do; 0..n-1: one stretch at a time (joining with the remote has only one way)

  const submit = (b) => act(b, async () => {
    const files = c.files.map((f) => {
      const mine = hunks.filter((x) => x.f === f);
      if (f.kind !== "content") return { path: f.path, take: mine[0].pick };
      const lines = f.segments.flatMap((s) => "same" in s ? s.same : hunkLines(mine.find((x) => x.s === s)));
      return { path: f.path, content: lines.join("\n") };
    });
    await api("POST", resolveUrl, { target: c.target, source: c.source, files });
    await done(repo ? _t("Conflito resolvido. Versões juntadas.") : _t("Conflito resolvido. {0} integrada.", t.key));
  });

  function renderPlan() {
    const opts = plans.map((p) => h("button", { type: "button", class: "option", role: "radio", "aria-checked": String(p.id === plan), onclick: () => { plan = p.id; render(); } },
      h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
      h("span", { class: "stack-sm grow", style: "gap:0" },
        h("span", { class: "row", style: "gap:var(--space-2)" }, h("span", { class: "opt-label", text: p.label }), p.id === recommended ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null),
        h("span", { class: "opt-desc", text: p.desc }))));
    body.replaceChildren(
      h("p", { text: _t("Esta tarefa e outra já integrada mudaram as mesmas linhas{0}. O que fazer?", hunks.length > 1 ? _t(" em {0} trechos", hunks.length) : "") }),
      haikuSummary("conflict", t.key, c.source),
      h("div", {}, explainButton("conflict", t.key)),
      h("div", { class: "options", role: "radiogroup", "aria-label": _t("O que fazer") }, ...opts));
    const go = plan === "pick" ? h("button", { type: "button", class: "btn btn-primary", onclick: () => { step = 0; render(); } }, _t("Começar"), icon("chevron-right"))
      : plan === "redo" ? btn(_t("Refazer a tarefa"), () => taskAct(go, "retry", _t("{0} volta para a fila e será refeita.", t.key)), { variant: "primary", ic: "refresh" })
      : btn(_t("Descartar a tarefa"), () => taskAct(go, "skip", _t("{0} descartada.", t.key)), { variant: "danger", ic: "trash" });
    footer.replaceChildren(go);
  }

  /** One stretch: the two versions on top, each with a box to keep it, and the result below, always visible and editable. */
  function renderHunk() {
    const x = hunks[step];
    const last = step === hunks.length - 1;
    // The indentation all lines share is noise here: shown without it.
    const all = x.file ? [] : [...x.before, ...x.s.ours, ...x.s.theirs, ...x.after].filter((l) => l.trim());
    const cut = all.length ? Math.min(...all.map((l) => l.match(/^[ \t]*/)[0].length)) : 0;
    const shown = (lines) => lines.map((l) => l.slice(cut));
    const ctx = (lines) => lines.some((l) => l.trim()) ? h("pre", { class: "conflict-ctx", text: shown(lines).join("\n") }) : null;

    // Where we are: one dot per stretch, filled once it is resolved.
    const nav = hunks.length > 1 ? h("div", { class: "conflict-nav", role: "group", "aria-label": _t("Trechos") }, ...hunks.map((y, k) =>
      h("button", { type: "button", class: `conflict-dot${resolved(y) ? " is-done" : ""}`, "aria-current": k === step ? "step" : null,
        title: `${_t("Trecho {0} de {1}", k + 1, hunks.length)} · ${resolved(y) ? _t("resolvido") : _t("falta decidir")}`, "aria-label": _t("Trecho {0} de {1}", k + 1, hunks.length),
        onclick: () => { step = k; render(); } }, resolved(y) ? icon("check", "icon-sm") : String(k + 1)))) : null;
    const whole = x.file ? null : btn("", () => wholeFile(x), { variant: "ghost", size: "sm", ic: "maximize", title: _t("Ver o arquivo inteiro"), ariaLabel: _t("Ver o arquivo inteiro") });
    const where = h("div", { class: "row-between conflict-where" },
      h("span", { class: "small row", style: "gap:var(--space-2);min-width:0" }, icon("file", "icon-sm"), h("span", { class: "mono", text: x.f.path }), whole),
      nav || null);

    let main;
    if (x.file) {
      // The whole file: one side or the other (one of them deleted it, or it cannot be shown).
      const side = (which) => {
        const kept = x.pick === which;
        return h("button", { type: "button", class: `conflict-side${x.pick ? (kept ? " is-kept" : " is-dropped") : ""}`, "aria-pressed": String(kept),
          onclick: () => { x.pick = which; render(); } },
          h("span", { class: "conflict-side-head" }, h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }), h("span", { class: "grow", text: SIDE[which] })),
          h("p", { class: "small muted conflict-file-note", text: x.f[which] ? (x.f.ours && x.f.theirs ? _t("Arquivo alterado (não dá para mostrar aqui).") : _t("Arquivo alterado.")) : _t("Arquivo apagado.") }));
      };
      main = h("div", { class: "conflict-sides" }, side("ours"), side("theirs"));
    } else {
      // What each side changed from where both started (green), or, without that, how they differ.
      const marks = (which) => {
        const mine = shown(x.s[which]).join("\n");
        const parts = x.s.base ? wordDiff(shown(x.s.base).join("\n"), mine)[1] : wordDiff(shown(x.s.ours).join("\n"), shown(x.s.theirs).join("\n"))[which === "ours" ? 0 : 1];
        return h("pre", { class: "conflict-code" }, ...parts.map((p) => p.diff && p.text.trim() ? h("mark", { class: x.s.base ? "conflict-mark-add" : "conflict-mark-diff", text: p.text }) : p.text));
      };
      const side = (which) => {
        const on = x.edited == null && x.take[which];
        const toggle = () => { x.take[which] = !x.take[which]; x.edited = null; x.done = true; render(); };
        return h("div", { class: `conflict-side${on ? " is-kept" : ""}`, "data-side": which },
          h("button", { type: "button", class: "conflict-side-head", role: "checkbox", "aria-checked": String(on), onclick: toggle },
            h("span", { class: "opt-mark opt-mark-check", "aria-hidden": "true" }, icon("check")),
            h("span", { class: "grow", text: SIDE[which] })),
          x.s[which].length ? marks(which) : h("p", { class: "small muted conflict-file-note", text: _t("Nada (estas linhas foram apagadas).") }));
      };
      const both = x.edited == null && x.take.ours && x.take.theirs;
      const merged = both ? mergeBoth(x.s, x.first) : null;
      const what = x.edited != null ? _t("Editado por você")
        : both ? (merged.clash ? _t("Os dois, um depois do outro") : _t("Os dois, juntos"))
        : x.take.ours ? (repo ? _t("Só o local") : _t("Só o já integrado")) : x.take.theirs ? (repo ? _t("Só o remoto") : _t("Só o desta tarefa")) : x.done ? _t("Nenhum dos dois") : _t("Marque o que fica");
      const text = hunkLines(x);
      const result = h("textarea", { class: "textarea conflict-result", spellcheck: "false", "aria-label": _t("Resultado do trecho"),
        rows: Math.min(16, Math.max(3, text.length + 1)) });
      result.value = shown(text).join("\n");
      const label = h("span", { class: "small muted", text: what });
      const order = both && (merged.clash || x.s.ours.length && x.s.theirs.length)
        ? btn("", () => { x.first = x.first === "ours" ? "theirs" : "ours"; render(); }, { variant: "ghost", size: "sm", ic: "swap", title: _t("Inverter a ordem"), ariaLabel: _t("Inverter a ordem") }) : null;
      const undo = x.edited != null ? btn("", () => { x.edited = null; render(); }, { variant: "ghost", size: "sm", ic: "undo", title: _t("Desfazer a edição"), ariaLabel: _t("Desfazer a edição") }) : null;
      const edit = (value) => {
        // What the person types keeps the indentation that was hidden.
        const pad = cut ? (x.s.ours.concat(x.s.theirs).find((l) => l.trim()) || "").slice(0, cut) : "";
        x.edited = value.split("\n").map((l) => l.trim() ? pad + l : l).join("\n");
        x.done = true;
        label.textContent = _t("Editado por você");
        body.querySelectorAll(".conflict-side").forEach((el) => el.classList.remove("is-kept"));
        body.querySelectorAll(".conflict-side-head[role=checkbox]").forEach((el) => el.setAttribute("aria-checked", "false"));
        syncFooter();
      };
      result.addEventListener("input", () => edit(result.value));
      // The code editor takes the textarea's place once it is loaded: colors, undo, search.
      const resultHost = h("div", { class: "conflict-result-host" }, result);
      const seq = renderSeq;
      loadEditor().then((E) => {
        if (seq !== renderSeq || !result.isConnected) return;
        const ed = E.codeEditor({ text: result.value, path: x.f.path, readOnly: false, numbers: false, label: _t("Resultado do trecho"), onChange: edit });
        resultHost.replaceChildren(ed.dom);
      }, () => {});
      main = h("div", { class: "conflict-hunk" },
        ctx(x.before),
        h("div", { class: "conflict-sides" }, side("ours"), side("theirs")),
        h("div", { class: "conflict-result-box" },
          h("div", { class: "conflict-result-head" }, h("span", { class: "grow row", style: "gap:var(--space-2)" }, h("strong", { text: _t("Resultado") }), label), order, undo),
          resultHost,
          merged && merged.clash ? h("p", { class: "xs text-warning conflict-clash", text: _t("Os dois mudaram as mesmas linhas: confira o resultado.") }) : null),
        ctx(x.after));
    }
    body.replaceChildren(where, main);

    function syncFooter() {
      const n = hunks.filter((y) => !resolved(y)).length;
      const finish = btn(repo ? _t("Juntar") : _t("Integrar"), (e) => submit(e.currentTarget), { variant: n ? "secondary" : "primary", ic: "check" });
      finish.disabled = n > 0;
      const back = repo && step === 0 ? h("span") : btn(_t("Voltar"), () => { step -= 1; render(); }, { variant: "ghost", ic: "chevron-left" });
      const next = last ? null : h("button", { type: "button", class: `btn ${n ? "btn-primary" : "btn-secondary"}`, onclick: () => { step += 1; render(); } }, _t("Próximo trecho"), icon("chevron-right"));
      const missing = n ? h("span", { class: "small muted", text: n === 1 ? _t("Falta 1 trecho") : _t("Faltam {0} trechos", n) }) : null;
      footer.replaceChildren(...[back, h("span", { class: "grow" }), missing, next, finish].filter(Boolean));
    }
    syncFooter();
  }

  /**
   * The whole file as it will be, with each stretch in conflict marked: green once decided,
   * amber (both versions, one after the other) while it is still open.
   */
  function wholeFile(at) {
    const lines = [], marks = [];
    let line = null;
    for (const seg of at.f.segments) {
      if ("same" in seg) { lines.push(...seg.same); continue; }
      const y = hunks.find((z) => z.s === seg);
      const part = resolved(y) ? hunkLines(y) : [...seg.ours, ...seg.theirs];
      const from = lines.length + 1;
      if (y === at) line = from;
      lines.push(...part);
      marks.push(part.length ? { kind: resolved(y) ? "add" : "mod", from, to: from + part.length - 1 } : { kind: "del", from });
    }
    let w = $("wholeFileDialog");
    if (!w) { w = h("dialog", { class: "dialog dialog-wide", id: "wholeFileDialog", "aria-labelledby": "wholeFileTitle" }); document.body.append(w); }
    const { x: close, head } = dialogHead(w, { eyebrow: at.f.path, title: _t("Como o arquivo vai ficar"), id: "wholeFileTitle" });
    w.replaceChildren(head, h("div", { class: "dialog-body" }, h("div", { class: "file-view" }, codeView(lines.join("\n"), at.f.path, null, marks, { onReady: (ed) => requestAnimationFrame(() => ed.reveal(line)) }))));
    w.showModal(); close.focus();
  }

  let renderSeq = 0;
  function render() { renderSeq++; if (step < 0) renderPlan(); else renderHunk(); }
  render();
}
// ── Changes: what a task or a release changed in the code ──
// ── What changed, everywhere: green is new, amber is changed, red is removed ──
/** A file's state in git as a letter: A new, M changed, D removed, R renamed. */
const fileStatus = (f) => f.deleted ? "D" : f.added ? "A" : f.from ? "R" : "M";
const STATUS_WORD = { A: () => _t("Novo"), M: () => _t("Alterado"), D: () => _t("Removido"), R: () => _t("Renomeado") };
function statusBadge(st, from) {
  const word = STATUS_WORD[st] ? STATUS_WORD[st]() : st;
  return h("span", { class: `chg-badge chg-${st}`, title: st === "R" && from ? _t("Renomeado de {0}", from) : word, "aria-label": word, text: st });
}
/** "+12 −3": lines added in green, removed in red (a side with nothing is left out). */
function lineStat(add, del, cls = "") {
  add = Number(add) || 0; del = Number(del) || 0;
  if (!add && !del) return null;
  return h("span", { class: `line-stat num ${cls}`.trim(), "aria-label": _t("{0} linhas a mais, {1} a menos", add, del) },
    add ? h("span", { class: "diff-count-add", text: `+${add}` }) : null, add && del ? " " : null, del ? h("span", { class: "diff-count-del", text: `−${del}` }) : null);
}
/** Lines of `a` and `b` as kept (ctx), removed (del) and added (add), by their longest common run. */
function lineDiff(a, b) {
  const x = a ? a.replace(/\n$/, "").split("\n") : [], y = b ? b.replace(/\n$/, "").split("\n") : [];
  let s = 0; while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0; while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const xs = x.slice(s, x.length - e), ys = y.slice(s, y.length - e), mid = [];
  if (xs.length && ys.length && xs.length * ys.length <= 250000) {
    const T = Array.from({ length: xs.length + 1 }, () => new Uint32Array(ys.length + 1));
    for (let i = xs.length - 1; i >= 0; i--) for (let j = ys.length - 1; j >= 0; j--) T[i][j] = xs[i] === ys[j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
    let i = 0, j = 0;
    while (i < xs.length && j < ys.length) {
      if (xs[i] === ys[j]) { mid.push({ t: "ctx", text: xs[i] }); i++; j++; }
      else if (T[i + 1][j] >= T[i][j + 1]) mid.push({ t: "del", text: xs[i++] });
      else mid.push({ t: "add", text: ys[j++] });
    }
    while (i < xs.length) mid.push({ t: "del", text: xs[i++] });
    while (j < ys.length) mid.push({ t: "add", text: ys[j++] });
  } else { xs.forEach((t) => mid.push({ t: "del", text: t })); ys.forEach((t) => mid.push({ t: "add", text: t })); }
  // Removed lines first, then the added ones that replace them: the way a diff reads.
  const ordered = [];
  for (let k = 0; k < mid.length;) {
    if (mid[k].t === "ctx") { ordered.push(mid[k++]); continue; }
    const dels = [], adds = [];
    while (k < mid.length && mid[k].t !== "ctx") (mid[k].t === "del" ? dels : adds).push(mid[k++]);
    ordered.push(...dels, ...adds);
  }
  // Two lines of context around the change are enough.
  const head = x.slice(Math.max(0, s - 2), s).map((t) => ({ t: "ctx", text: t }));
  const tail = x.slice(x.length - e, x.length - e + 2).map((t) => ({ t: "ctx", text: t }));
  return [...head, ...ordered, ...tail];
}
/**
 * A changed line next to the line it replaced: the part that differs gets a stronger color,
 * so a small change in a long line is seen at once. Returns the two lines as nodes.
 */
function wordPair(oldText, newText) {
  let p = 0; const max = Math.min(oldText.length, newText.length);
  while (p < max && oldText[p] === newText[p]) p++;
  // Starts at a word boundary, so "carregar(x)" → "carregar(y)" marks "x", not a piece of a word.
  const w = (c) => /\w/.test(c || "");
  while (p > 0 && w(oldText[p - 1]) && (w(oldText[p]) || w(newText[p]))) p--;
  let q = 0;
  while (q < max - p && oldText[oldText.length - 1 - q] === newText[newText.length - 1 - q]) q++;
  while (q > 0 && w(oldText[oldText.length - q]) && (w(oldText[oldText.length - q - 1]) || w(newText[newText.length - q - 1]))) q--;
  const part = (t, cls) => {
    const a = t.slice(0, p), m = t.slice(p, t.length - q), z = t.slice(t.length - q);
    // A line that changed almost whole gets no inner mark: the line's own color says it.
    if (!m || m.length > t.length * 0.8) return [t];
    return [a, h("span", { class: cls, text: m }), z];
  };
  return [part(oldText, "diff-word-del"), part(newText, "diff-word-add")];
}
/** Each run of removed lines followed by as many added ones: their inner changes marked. */
function markWords(lines) {
  const out = lines.map((x) => ({ ...x, parts: null }));
  for (let k = 0; k < out.length;) {
    if (out[k].t !== "del") { k++; continue; }
    let d = k; while (d < out.length && out[d].t === "del") d++;
    let a = d; while (a < out.length && out[a].t === "add") a++;
    if (a - d === d - k) for (let i = 0; i < d - k; i++) [out[k + i].parts, out[d + i].parts] = wordPair(out[k + i].text, out[d + i].text);
    k = a > d ? a : d;
  }
  return out;
}
/** A small diff (an edit of a run): a table like the full diff's, without line numbers. */
function miniDiff(rows, note) {
  const lines = markWords(rows);
  return h("div", { class: "mini-diff" }, h("div", { class: "diff-scroll" }, h("table", { class: "diff" }, h("tbody", {},
    ...lines.map((x) => h("tr", { class: `diff-${x.t}` }, h("td", { class: "diff-code" }, `${x.t === "add" ? "+" : x.t === "del" ? "−" : " "} `, ...(x.parts || [x.text])))))),
    note ? h("p", { class: "xs muted mini-diff-note", text: note }) : null));
}
function diffView(text, onPick, onOpen, { single } = {}) {
  const { files, cut } = parseDiff(text);
  if (!files.length) return h("p", { class: "small muted", text: _t("Nenhuma mudança de código.") });
  const fileBox = (f) => {
    const rows = markWords(f.lines).map((x) => x.t === "hunk"
      ? h("tr", { class: "diff-hunk" }, h("td", { class: "diff-n", text: "⋯" }), h("td", { class: "diff-code", text: x.text }))
      : h("tr", { class: `diff-${x.t}` },
        h("td", { class: "diff-n" }, onPick && x.t !== "del"
          ? h("button", { type: "button", "aria-label": _t("Citar a linha {0} de {1}", x.n, f.name), onclick: () => onPick(f.name, x.n), text: String(x.n) })
          : h("span", { text: String(x.n) })),
        h("td", { class: "diff-code" }, `${x.t === "add" ? "+" : x.t === "del" ? "−" : " "} `, ...(x.parts || [x.text]))));
    const st = fileStatus(f);
    // One file in the file viewer: its header already names it.
    if (single) return h("div", { class: "diff-file" }, rows.length ? h("div", { class: "diff-scroll" }, h("table", { class: "diff" }, h("tbody", {}, ...rows))) : h("p", { class: "small muted", style: "padding:var(--space-3)", text: f.binary ? _t("binário") : _t("Nenhuma mudança de código.") }));
    return h("details", { class: "diff-file", open: f.lines.length <= 400, "data-path": f.name },
      h("summary", {}, statusBadge(st, f.from), h("span", { class: `mono grow${st === "D" ? " chg-gone" : ""}`, text: f.name }),
        onOpen && !f.deleted && !f.binary ? btn("", (e) => { e.preventDefault(); const first = f.lines.find((x) => x.t === "add" || x.t === "ctx"); onOpen(f.name, first && first.t === "add" ? first.n : null); },
          { variant: "ghost", size: "sm", ic: "file", title: _t("Abrir o arquivo inteiro"), ariaLabel: _t("Abrir {0}", f.name) }) : null,
        onOpen && !f.binary ? btn("", (e) => { e.preventDefault(); onOpen(f.name, null, { status: st, add: f.add, del: f.del, from: f.from }); },
          { variant: "ghost", size: "sm", ic: "columns", title: _t("Comparar antes e depois"), ariaLabel: _t("Comparar {0} antes e depois", f.name) }) : null,
        f.binary ? h("span", { class: "xs muted", text: _t("binário") }) : h("span", { class: "xs num" }, h("span", { class: "diff-count-add", text: `+${f.add}` }), " ", h("span", { class: "diff-count-del", text: `−${f.del}` }))),
      rows.length ? h("div", { class: "diff-scroll" }, h("table", { class: "diff" }, h("tbody", {}, ...rows))) : null);
  };
  if (single) return h("div", {}, ...files.map(fileBox), cut ? h("p", { class: "xs muted", text: _t("As mudanças são grandes demais para mostrar inteiras.") }) : null);
  return h("div", {}, h("p", { class: "xs muted", text: _t("{0} arquivo(s) · +{1} −{2}", files.length, files.reduce((a, f) => a + f.add, 0), files.reduce((a, f) => a + f.del, 0)) }),
    ...files.map(fileBox), cut ? h("p", { class: "xs muted", text: _t("As mudanças são grandes demais para mostrar inteiras.") }) : null);
}
/** The edits of a run, one box per edit, as the story shows them. */
function editsView(list) {
  if (!list.length) return h("p", { class: "small muted", text: _t("Nenhuma mudança de código.") });
  return h("div", {}, ...list.map((a) => h("details", { class: "diff-file", open: true },
    h("summary", {}, statusBadge(a.change.k === "new" ? "A" : "M"), h("span", { class: "mono grow", text: a.change.p }), lineStat(a.change.a, a.change.d, "xs")),
    rewrite(a) ? h("p", { class: "small muted", style: "padding:var(--space-2) var(--space-3)", text: _t("O arquivo foi reescrito inteiro.") }) : changeBody(a))));
}
/** A dialog with a task's or a release's diff. With `adjust`, the reader can ask for a change (it becomes a fix task). */
function changesDialog({ eyebrow, title, load, adjust, prefer }) {
  let d = $("changesDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "changesDialog", "aria-labelledby": "changesTitle" }); document.body.append(d); }
  const body = h("div", {}, skeleton(6));
  const { x, head } = dialogHead(d, { eyebrow, title, id: "changesTitle" });
  const note = adjust ? h("textarea", { class: "textarea", rows: 3, id: "adjustNote" }) : null;
  const pick = note ? (file, line) => { note.value = `${note.value}${note.value && !note.value.endsWith("\n") ? "\n" : ""}${file}:${line} `; note.focus(); } : null;
  const send = adjust ? btn(_t("Pedir ajuste"), () => act(send, async () => {
    if (note.value.trim().length < 3) throw new Error(_t("Descreva o ajuste."));
    const r = await api("POST", adjust, { note: note.value });
    d.close(); await refreshLifecycle(); return r;
  }, _t("Ajuste enviado: vira uma tarefa de correção.")), { variant: "primary" }) : null;
  d.replaceChildren(head, h("div", { class: "dialog-body" },
    body,
    note ? field(_t("O que precisa mudar"), note, _t("Clique no número de uma linha para citá-la.")) : null),
    ...(send ? [h("div", { class: "dialog-actions" }, send)] : []));
  d.showModal(); x.focus();
  load().then((r) => body.replaceChildren(...[
    r.live ? h("p", { class: "small muted row" }, h("span", { class: "spinner", "aria-hidden": "true" }), _t("A tarefa ainda está rodando: isto é o que ela mudou até agora, salvo ou não.")) : null,
    r.summary ? h("div", { class: "summary md-box" }, mdView(r.summary)) : null,
    r.list ? editsView(r.list) : diffView(r.diff, pick, prefer ? (path, line, change) => fileDialog({ prefer, path, line, change }) : null)].filter(Boolean)))
    .catch((e) => body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] })));
}
/** The release's pull request: a link, and its checks and review as GitHub sees them now. */
function prLine(rel) {
  if (!rel || !rel.pr) return null;
  const status = h("span", { class: "xs muted", text: _t("consultando o GitHub…") });
  api("GET", `/api/projects/${state.project.id}/releases/${rel.id}/pr`).then((p) => {
    const c = p.checks, bits = [];
    if (p.state === "MERGED") bits.push(_t("merge feito"));
    else if (p.state === "CLOSED") bits.push(_t("fechado sem merge"));
    if (c.failed) bits.push(_t("CI falhou ({0})", c.failedNames.slice(0, 3).join(", ")));
    else if (c.pending) bits.push(_t("CI rodando"));
    else if (c.passed) bits.push(_t("CI passou"));
    if (p.reviewDecision === "APPROVED") bits.push(_t("revisão aprovada"));
    else if (p.reviewDecision === "CHANGES_REQUESTED") bits.push(_t("revisão pediu mudanças"));
    status.textContent = bits.join(" · ");
    status.className = `xs ${c.failed || p.reviewDecision === "CHANGES_REQUESTED" ? "text-danger" : "muted"}`;
  }).catch((e) => { status.textContent = humanError(e)[0]; });
  return h("div", { class: "row" }, icon("branch", "icon-sm"), safeLink(rel.pr.url, _t("PR #{0} no GitHub", rel.pr.number)), status);
}
const canAdjust = (t) => canRunSteps() && t.commit && ["building", "reviewing"].includes(t.releaseStatus);
function taskChanges(t) {
  changesDialog({ eyebrow: t.key, title: _t("Mudanças: {0}", t.title), load: () => api("GET", `/api/projects/${state.project.id}/tasks/${t.key}/changes`),
    adjust: canAdjust(t) ? `/api/projects/${state.project.id}/tasks/${t.key}/adjust` : null, prefer: `task:${t.key}` });
}
function releaseChanges(rel) {
  changesDialog({ eyebrow: `Release ${rel.seq}`, title: _t("Mudanças da release: {0}", rel.title), load: () => api("GET", `/api/projects/${state.project.id}/releases/${rel.id}/changes`), prefer: `release:${rel.seq}` });
}
// ── Uncommitted changes in the project's folder: they stop a release from being published ──
const DIRTY_CHECKOUT = /alterações não salvas/i;
const isDirtyCheckout = (l) => DIRTY_CHECKOUT.test(l.project.engine_note || "");
// The engine stops a project that has no agent (engine.ts, workspace.ts); old wording included.
const NO_AGENT = /Nenhuma máquina atribuída|Nenhum agente atribuído|O projeto não tem agente|não tem pasta própria no agente/;
/** What to do when the project has no agent: an administrator picks one (or pairs a new one) and the project goes on. */
function agentFix(note) {
  if (!NO_AGENT.test(note || "") || !isAdmin()) return null;
  return h("div", { class: "now-actions" }, btn(_t("Escolher um agente"), () => chooseAgentDialog(), { variant: "primary", ic: "server" }));
}
/**
 * Picks the agent that runs this project and its folder there, then resumes the project.
 * With no agent paired yet it shows how to install one, waits for it, and goes on with it.
 * `then` replaces the resume (for an action that was refused for lack of a folder).
 */
async function chooseAgentDialog(then) {
  const pid = state.project.id;
  let d = $("agentDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "agentDialog", "aria-labelledby": "agentTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: _t("Escolher o agente do projeto"), id: "agentTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(3));
  const footer = h("div", { class: "dialog-actions" });
  d.replaceChildren(head, body, footer);
  d.showModal(); x.focus();
  let watching = 0;
  d.addEventListener("close", () => { watching++; }, { once: true });
  let agents;
  try { agents = (await api("GET", "/api/machines")).filter((m) => !m.revoked_at); }
  catch (e) { body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] })); return; }

  const choose = (preferred) => {
    watching++;
    const first = agents.find((a) => a.id === preferred) || agents.find((a) => a.online) || agents[0];
    const sel = h("select", { class: "select" }, ...agents.map((a) => h("option", { value: a.id, text: `${a.hostname}${a.online ? "" : _t(" (offline)")}`, selected: a.id === first.id })));
    const picker = folderPicker(() => agents.find((a) => a.id === sel.value), state.project.key || "");
    sel.addEventListener("change", () => picker.agentChanged());
    const add = btn("", () => pair(), { variant: "ghost", ic: "plus", title: _t("Adicionar agente"), ariaLabel: _t("Adicionar agente") });
    body.replaceChildren(h("div", { class: "form-grid" },
      agents.length > 1 ? field(_t("Agente"), sel) : h("div", { class: "field" }, h("label", { text: _t("Agente") }),
        h("div", { class: "row" }, h("strong", { text: first.hostname }), first.online ? null : h("span", { class: "muted", text: _t("offline") }), add)),
      picker.field));
    const go = btn(_t("Usar e continuar"), () => act(go, async () => {
      const path = picker.value();
      if (!path) { picker.input.focus(); throw new Error(_t("Escolha uma pasta só deste projeto.")); }
      await api("PUT", `/api/projects/${pid}/agent`, { machineId: sel.value, path, check: true });
      if (!(await picker.ensure(path))) return;
      await api("PUT", `/api/projects/${pid}/agent`, { machineId: sel.value, path: path || null });
      if (then) { d.close(); await then(); await refreshLifecycle(); return; }
      await api("POST", `/api/projects/${pid}/lifecycle/resume`);
      d.close(); toast(_t("Projeto retomado."));
      await refreshLifecycle();
    }), { variant: "primary", ic: "play" });
    footer.hidden = false;
    footer.replaceChildren(agents.length > 1 ? add : h("span"), go);
    footer.classList.add("row-between");
  };

  const pair = async () => {
    const me = ++watching;
    footer.replaceChildren(); footer.classList.remove("row-between");
    body.replaceChildren(skeleton(3));
    let c;
    try { c = await api("POST", "/api/pairing-codes", {}); }
    catch (e) { body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] })); return; }
    if (me !== watching) return;
    const status = h("div", { class: "small", role: "status", "aria-live": "polite" });
    const setStatus = (mood, ...kids) => status.replaceChildren(tomWait(h("p", {}, ...kids), { mood, live: false }));
    setStatus("tom-thinking", badge("pending", _t("Aguardando o agente…")), h("span", { class: "muted", text: _t(" Rode o comando na máquina; esta tela avisa quando o agente conectar.") }));
    body.replaceChildren(h("p", { text: _t("Instale o agente na máquina que vai executar os passos") }), ...pairingSteps(c), status);
    footer.hidden = !agents.length;
    if (agents.length) footer.replaceChildren(btn(_t("Voltar"), () => choose(), { variant: "secondary" }));
    const known = new Set(agents.map((a) => a.id));
    const until = (Date.parse(c.expiresAt) || Date.now() + 600_000) + 60_000;
    while (me === watching && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      if (me !== watching) return;
      let list;
      try { list = (await api("GET", "/api/machines")).filter((m) => !m.revoked_at); } catch { continue; }
      const fresh = list.find((m) => !known.has(m.id));
      if (fresh && fresh.online) { agents = list; toast(_t("{0} conectou.", fresh.hostname)); choose(fresh.id); return; }
      if (fresh) setStatus("tom-thinking", badge("pending", _t("Pareado")), h("span", { class: "muted" }, " ", h("strong", { text: fresh.hostname }), _t(" foi registrado; aguardando o agente conectar…")));
    }
    if (me === watching) setStatus("tom-concerned", badge("failed", _t("Código expirado")), h("span", { class: "muted", text: _t(" Nenhum agente usou o código. Gere outro se precisar.") }));
  };

  if (agents.length) choose(); else pair();
}
function checkoutFix(l) {
  if (!isDirtyCheckout(l) || !can("resume")) return null;
  return h("div", {}, btn(_t("Resolver alterações"), () => checkoutDialog(), { variant: "primary", ic: "branch" }));
}
async function checkoutDialog() {
  const pid = state.project.id;
  let d = $("checkoutDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "checkoutDialog", "aria-labelledby": "checkoutTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: _t("Alterações na pasta do projeto"), id: "checkoutTitle" });
  const body = h("div", { class: "dialog-body" }, skeleton(5));
  const footer = h("div", { class: "dialog-actions" });
  d.replaceChildren(head, body, footer);
  d.showModal(); x.focus();
  let c;
  try { c = await api("GET", `/api/projects/${pid}/checkout`); }
  catch (e) { body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] })); return; }
  const files = c.files.map((f) => f.path);
  const send = (b, action) => act(b, async () => {
    if (action === "discard" && !(await confirmDialog({ title: _t("Descartar as alterações?"), text: _t("Os arquivos voltam a ser como no último commit. Não dá para desfazer."), ok: _t("Descartar") }))) return;
    await api("POST", `/api/projects/${pid}/checkout`, { action, files });
    d.close(); toast(action === "discard" ? _t("Alterações descartadas.") : action === "commit" ? _t("Alterações salvas num commit.") : _t("Alterações guardadas."));
    await refreshLifecycle();
  });
  if (!files.length) {
    const go = btn(_t("Continuar"), () => act(go, async () => { await api("POST", `/api/projects/${pid}/lifecycle/resume`); d.close(); await refreshLifecycle(); }), { variant: "primary", ic: "play" });
    body.replaceChildren(h("p", { text: _t("A pasta não tem mais alterações.") }));
    footer.replaceChildren(go);
    return;
  }
  const plans = [
    { id: "stash", label: _t("Guardar e continuar"), desc: _t("Ficam guardadas no git (stash) e podem voltar depois.") },
    { id: "commit", label: _t("Salvar num commit e continuar"), desc: _t("Entram na release junto com o resto.") },
    { id: "discard", label: _t("Descartar e continuar"), desc: _t("Voltam a ser como no último commit.") },
  ];
  let plan = "stash";
  const opts = h("div", { class: "options", role: "radiogroup", "aria-label": _t("O que fazer") });
  const render = () => {
    opts.replaceChildren(...plans.map((p) => h("button", { type: "button", class: "option", role: "radio", "aria-checked": String(p.id === plan), onclick: () => { plan = p.id; render(); } },
      h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
      h("span", { class: "stack-sm grow", style: "gap:0" },
        h("span", { class: "row", style: "gap:var(--space-2)" }, h("span", { class: "opt-label", text: p.label }), p.id === "stash" ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null),
        h("span", { class: "opt-desc", text: p.desc })))));
    const chosen = plans.find((p) => p.id === plan);
    const go = btn(chosen.label, () => send(go, plan), { variant: plan === "discard" ? "danger" : "primary", ic: plan === "discard" ? "trash" : "check" });
    footer.replaceChildren(go);
  };
  render();
  body.replaceChildren(
    h("p", { text: _t("Estes arquivos mudaram fora de um commit e impedem publicar a release. O que fazer?") }),
    opts,
    diffView(c.diff));
}
/** A failure in one sentence a person can act on; the raw text stays for the details. */
function humanFailure(raw) {
  const r = String(raw || "");
  if (DIRTY_CHECKOUT.test(r)) return _t("A pasta do projeto tem arquivos alterados fora de um commit, e a release não pode ser publicada assim.");
  if (/conflito|CONFLICT/i.test(r)) return _t("As mudanças desta tarefa conflitam com o que outra tarefa já integrou.");
  if (/tempo esgotado|timed? ?out/i.test(r)) return _t("O passo passou do tempo limite.");
  if (/permiss[aã]o negada|denied/i.test(r)) return _t("Uma pessoa negou uma permissão que a tarefa pedia.");
  if (/offline|desconectad|não voltou/i.test(r)) return _t("O agente ficou desconectado no meio do passo.");
  if (/resultado fora do formato|invalid input|Invalid option|expected/i.test(r)) return _t("O Cap. Tom devolveu um resultado fora do formato esperado. Tentar de novo costuma resolver.");
  if (/credencial|credential|401|oauth/i.test(r)) return _t("A credencial do modelo falhou.");
  return r.length > 200 ? `${r.slice(0, 200)}…` : r;
}
/** What a person can do with an open task: try again with a note, finish or skip it, edit it, put it first. */
function taskControls(t, d) {
  if (!can("run_steps") || !(t.status === "todo" || t.status === "blocked") || t.releaseStatus === "released") return null;
  const pid = state.project.id;
  const note = h("textarea", { class: "textarea", rows: 2 });
  const run = (b, action, extra, msg) => act(b, async () => {
    await api("POST", `/api/projects/${pid}/tasks/${t.key}/action`, { action, ...(note.value.trim() ? { note: note.value } : {}), ...extra });
    d.close(); await refreshLifecycle();
  }, msg);
  const retry = btn(_t("Tentar de novo"), () => run(retry, "retry", {}, _t("{0} volta para a fila.", t.key)), { variant: "primary", ic: "refresh" });
  const done = btn(_t("Já fiz à mão"), () => run(done, "done", {}, _t("{0} marcada como feita.", t.key)), { variant: "secondary", ic: "check" });
  const skip = btn(_t("Pular"), () => run(skip, "skip", {}, _t("{0} pulada.", t.key)), { variant: "ghost" });
  const first = btn(_t("Fazer primeiro"), () => run(first, "prioritize", {}, _t("{0} vai primeiro.", t.key)), { variant: "ghost" });
  const edit = btn(_t("Editar"), () => {
    const title = h("input", { class: "input", value: t.title });
    const desc = h("textarea", { class: "textarea", rows: 5 });
    desc.value = t.description || "";
    const save = btn(_t("Salvar"), () => act(save, async () => {
      await api("POST", `/api/projects/${pid}/tasks/${t.key}/action`, { action: "edit", title: title.value, description: desc.value });
      d.close(); await refreshLifecycle();
    }, _t("{0} salva.", t.key)), { variant: "primary" });
    box.replaceChildren(field(_t("Título"), title), field(_t("Descrição"), desc), h("div", { class: "btn-group" }, save));
  }, { variant: "ghost" });
  const box = h("div", { class: "stack-sm" },
    field(t.status === "blocked" ? _t("Nota para a próxima tentativa (opcional)") : _t("Nota (opcional)"), note),
    h("div", { class: "btn-group" }, t.status === "blocked" ? retry : first, done, skip, edit));
  return box;
}
/** The step working on a task right now, if any (its live line goes inside the task's card). */
function taskStep(key) {
  let best = null;
  for (const s of state.steps.values()) if (s.taskKey === key && (isActive(s) || inQueue(s)) && (!best || new Date(s.createdAt) > new Date(best.createdAt))) best = s;
  return best;
}
/** What a step on the board does now, in one line that follows the run. */
function liveLine(s) {
  const text = held(s) ? _t("Pausado") : s.state === "waiting" ? _t("Esperando você") : inQueue(s) ? _t("Na fila") : lastAction(s);
  return h("span", { class: "bcard-live xs", "data-last": s.stepId, text });
}
function boardCard(t, l) {
  const blocked = t.status === "blocked";
  const s = t.status === "doing" ? taskStep(t.key) : null;
  const cost = s && Number(s.costUsd) ? money(s.costUsd) : null;
  const time = runTime(t, s);
  return h("li", { class: "bcard-wrap" }, h("button", { type: "button", class: `bcard${blocked ? " bcard-blocked" : ""}${t.status === "doing" ? " bcard-doing" : ""}`, onclick: () => openTask(t.key),
    "aria-label": _t("{0}{1}. Ver detalhes", t.title, blocked ? _t(" (bloqueada)") : "") },
    h("span", { class: "bcard-title", text: t.title }),
    s ? liveLine(s) : null,
    h("span", { class: "bcard-meta" },
      t.kind === "fix" ? h("span", { class: "bcard-tag", text: _t("correção") }) : t.instruction ? h("span", { class: "bcard-tag", text: _t("pedido") }) : null,
      blocked ? h("span", { class: "bcard-tag bcard-tag-danger" }, icon("alert", "icon-sm"), _t("bloqueada")) : null,
      cost ? h("span", { class: "num", text: cost }) : null,
      changedStat(t, s),
      modelChip(t, s),
      time)),
    s || t.commit ? h("span", { class: "bcard-actions" },
      hasChanges(t, s) ? btn("", () => taskChanges(t), { variant: "ghost", size: "sm", ic: "branch", title: _t("Ver mudanças"), ariaLabel: _t("Ver mudanças de {0}", t.key) }) : null,
      s ? execButton({ stepId: s.stepId, title: t.title }) : null, s ? stopButton(s, true) : null) : null);
}
/** What a task changed so far: its run's edits while it runs, its integrated diff once done. */
function taskChangeTotals(t, s) {
  if (s && s.changes && s.changes.paths.length) return { files: s.changes.paths.length, add: s.changes.add, del: s.changes.del };
  if (t.changed && t.changed.files) return t.changed;
  return null;
}
const hasChanges = (t, s) => Boolean(t.commit || taskChangeTotals(t, s));
/** "3 · +20 −5" on a card: files and lines, with the words in the tooltip. */
function changedStat(t, s) {
  const c = taskChangeTotals(t, s);
  // A running task with no change yet: a place for the first one.
  if (!c) return s ? h("span", { class: "bcard-changes", hidden: true, "data-changes": s.stepId }) : null;
  const tip = _t("{0} · {1} linhas a mais, {2} a menos", c.files === 1 ? _t("1 arquivo") : _t("{0} arquivos", c.files), c.add, c.del);
  return h("span", { class: "bcard-changes num", title: tip, "aria-label": tip, ...(s ? { "data-changes": s.stepId } : {}) }, icon("file", "icon-sm"), String(c.files), " ", lineStat(c.add, c.del));
}
/** A short time for a card: "45 s", "3 min", "1 h 5 min". */
const shortTime = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec} s` : sec < 3600 ? `${Math.floor(sec / 60)} min` : `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min`;
};
/** A model by its family ("Sonnet"), or as Claude Code names it. */
const modelName = (m) => { const f = /(opus|sonnet|haiku|fable)/i.exec(m || ""); return f ? f[1][0].toUpperCase() + f[1].slice(1).toLowerCase() : m; };
/** A model level with its real model, as on Configurações › Estratégia. */
const levelName = levelLabel;
/** Distinct models of a task's runs, in the order they ran ("Sonnet", then "Opus" for a fix). */
const runModels = (run) => [...new Set(((run && run.models) || []).map(modelName))];
/**
 * The model on a task card: the running step's level (with the escalation of a correction), or the models its
 * finished runs used. A stronger model after the first one shows as "↑ Sonnet → Opus".
 */
function modelChip(t, s) {
  const c = s && s.modelChoice;
  if (c && c.from !== null) {
    const tip = _t("Correção com um modelo mais forte: {0} → {1}", levelName(c.from), levelName(c.level));
    return h("span", { class: "model-chip model-chip-up", title: tip, "aria-label": tip }, "↑ ", levelName(c.from), " → ", levelName(c.level));
  }
  if (c && c.level) return h("span", { class: "model-chip", title: _t("Modelo desta etapa"), text: levelName(c.level) });
  const ms = runModels(t.run);
  if (!ms.length) return null;
  if (ms.length > 1) {
    const tip = _t("Começou com {0} e corrigiu com {1}", ms[0], ms[ms.length - 1]);
    return h("span", { class: "model-chip model-chip-up", title: tip, "aria-label": tip }, "↑ ", ms[0], " → ", ms[ms.length - 1]);
  }
  return h("span", { class: "model-chip", title: _t("Modelo usado"), text: ms[0] });
}
/** In plain words, why a step runs with its model (execution and task dialog). */
function modelWhy(s) {
  const c = s && s.modelChoice;
  if (!c) return null;
  const used = [...new Set(((s.usage && s.usage.models) || []).map(modelName))].join(", ");
  const name = used ? `${MODEL_LEVEL_NAMES[c.level] || c.level} (${used})` : levelName(c.level);
  if (c.from !== null) return { up: true, title: _t("Por que o modelo {0}?", levelName(c.level)), text: c.work === "build" ? _t("Correção com um modelo mais forte: {0}.", name) : _t("Correção: o trabalho anterior não passou, então troquei para um modelo mais forte: {0}.", name) };
  if (c.correction) return { text: _t("Correção com o mesmo modelo do trabalho original: {0}.", name) };
  const WORK = { docs: _t("Documento"), build: _t("Código"), review: _t("Revisão") };
  return { text: _t("{0}: modelo {1}.", WORK[c.work] || WORK.build, name) };
}
function modelWhyLine(s) {
  const w = modelWhy(s);
  if (!w) return null;
  return h("div", { class: `model-why${w.up ? " model-why-up" : ""}` }, icon("sparkle"),
    h("div", {}, w.title ? h("strong", { class: "small", text: w.title }) : null, h("div", { class: "small", text: w.text })));
}
/** Models and tokens of a task's runs, in a few words ("Sonnet · 42k tokens"). */
function runDetail(run, full) {
  const models = [...new Set(((run && run.models) || []).map(full ? (m) => m : modelName))];
  return [models.join(", "), run && Number(run.tokens) ? tokensText(run.tokens) : null].filter(Boolean).join(" · ");
}
/** How long a task has run: it keeps counting while its step runs, and the tooltip says the models and tokens. */
function runTime(t, s) {
  const prior = Number(t.run && t.run.ms) || 0;
  const ticking = s && isActive(s) && s.state !== "waiting" && !held(s);
  if (!prior && !ticking) return null;
  const since = ticking ? new Date(s.createdAt).getTime() - prior : null;
  const tip = runDetail(t.run) || _t("Tempo de execução");
  return h("span", { class: "num bcard-time", title: tip, "aria-label": _t("Tempo de execução: {0}", shortTime(ticking ? Date.now() - since : prior)), ...(ticking ? { "data-run": String(since) } : {}),
    text: shortTime(ticking ? Date.now() - since : prior) });
}
/** The milestone's (or the release's) tests on the board: what they do now and for how long; a click opens their runs. */
function gateCard(cur) {
  const s = [...state.steps.values()].filter((x) => x.stage === "qa_gate" && x.milestoneId === cur.milestoneId && (isActive(x) || inQueue(x))).sort(byNewest)[0] || null;
  const title = cur.milestoneKind === "quality" ? _t("Testes da release inteira") : _t("Testes do marco");
  return h("li", { class: "bcard-wrap" }, h("button", { type: "button", class: `bcard bcard-gate${s ? " bcard-doing" : ""}`, "aria-label": _t("{0}{1}. Ver detalhes", title, ""),
    onclick: () => stepsDialog({ title, query: { milestone: cur.milestoneId } }) },
    h("span", { class: "bcard-title" }, icon("gauge", "icon-sm"), ` ${title}`),
    s ? liveLine(s) : null,
    h("span", { class: "bcard-meta" }, h("span", { text: cur.fixRound ? corrected(cur.fixRound) : _t("testes e revisão") }), s ? runTime({}, s) : null)),
    s ? h("span", { class: "bcard-actions" }, stopButton(s, true)) : null);
}
function constructionBoard(l) {
  const b = workingRelease(l);
  if (!b) return null;
  const { seq: relSeq, rows: relRows, rel, cur, hotfix } = b;
  const scope = state.boardScope === "release" ? "release" : "milestone";
  const shown = relRows.filter((t) => t.key && (scope === "release" || t.milestoneSeq === cur.milestoneSeq));
  const moment = constructionMoment(rel, cur, shown, l);

  const scopePick = h("div", { class: "segmented", role: "group", "aria-label": _t("Mostrar tarefas de") },
    ...[["milestone", cur.milestoneKind === "quality" ? _t("Qualidade") : `${_t("Marco")} ${cur.label || ""}`.trim()], ["release", _t("Release inteira")]].map(([id, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(scope === id),
      onclick: () => { state.boardScope = id; localStorage.setItem("autopilot.boardScope", id); scheduleRender(); } }, label)));
  const cols = BOARD_COLS.map((c) => {
    let items = shown.filter(c.match);
    if (c.id === "todo") items = items.sort((a, b) => (b.status === "blocked") - (a.status === "blocked"));
    // A column shows a few cards and "e mais N": a milestone can have hundreds of tasks.
    const cap = c.id === "done" ? 5 : BOARD_CAP;
    const extra = Math.max(0, items.length - cap);
    const list = c.id === "done" ? items.slice(-cap) : items.slice(0, cap);
    const qa = c.id === "review" && cur.milestoneStatus === "qa" && scope === "milestone" ? gateCard(cur) : null;
    return h("section", { class: `bcol bcol-${c.id}`, "aria-label": `${c.label}: ${items.length}` },
      h("h3", { class: "bcol-head" }, h("span", { text: c.label }), h("span", { class: "bcol-count num", text: String(items.length + (qa ? 1 : 0)) })),
      items.length || qa ? h("ul", { class: "bcol-list" }, qa, ...list.map((t) => boardCard(t, l)),
        extra ? h("li", {}, h("a", { class: "bcol-more small", href: `#/p/${state.project.id}/backlog/${relSeq}`, text: _t("e mais {0}", extra) })) : null)
        : h("p", { class: "bcol-empty xs muted", text: _t("Nada aqui") }));
  });
  const relName = releaseName(rel);
  const c = card({ class: "board-card" },
    h("div", { class: "board-head" },
      h("div", { class: "stack-sm", style: "gap:var(--space-1)" }, hotfix ? h("span", { class: "badge badge-danger", style: "align-self:flex-start", text: _t("Hotfix na frente") }) : null, h("span", { class: "eyebrow", text: `Release ${relSeq}` }),
        h("h2", { class: "board-title", text: relName, title: rel.release })),
      scopePick),
    h("div", { class: "board" }, ...cols));
  c.moment = moment;
  return c;
}

// ── Start of the lifecycle ──
// An empty folder starts from the idea. A folder that already has code asks first:
// take the existing project over (Claude studies the code before asking) or start from an idea.
const workspaceScans = new Map();
function workspaceScan(pid) {
  if (!workspaceScans.has(pid)) {
    workspaceScans.set(pid, api("GET", `/api/projects/${pid}/lifecycle/workspace`).catch(() => ({ state: "unknown", reason: "error" })));
  }
  return workspaceScans.get(pid);
}

function startForm(pid) {
  const slot = h("div", { class: "card stack" }, skeleton(3));
  workspaceScan(pid).then((ws) => {
    // A folder that could not be looked at is scanned again on the next visit.
    if (ws.state === "unknown") workspaceScans.delete(pid);
    slot.replaceWith(startFormFor(pid, ws));
  });
  return slot;
}

function startFormFor(pid, ws, ask = false) {
  const existing = ws.state === "existing";
  // A project the dev-kit built is imported by default (offered until the date the server gives).
  const devkit = existing && ws.devkit ? ws.devkit : null;
  // The choice shows when the folder has code, when it could not be looked at, or when the person asks for it.
  const choose = existing || ws.state === "unknown" || ask;
  let mode = devkit ? "devkit" : existing || ask ? "existing" : "idea";
  // What the person wrote when creating the project (new-project form), kept until the lifecycle starts.
  let kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(`autopilot.start.${pid}`) || "null"); } catch { kept = null; }
  const idea = h("textarea", { class: "textarea", rows: 6 });
  if (kept && kept.idea) idea.value = kept.idea;
  if (kept && kept.idea && !kept.takeOver && !existing && !devkit) mode = "idea";
  const submit = btn(_t("Iniciar concepção"), null, { variant: "primary", type: "submit", ic: "play" });
  const ideaField = h("div");
  const sync = () => {
    const takeOver = mode === "existing" || mode === "operate";
    idea.required = !takeOver;
    idea.minLength = takeOver ? 0 : 10;
    ideaField.replaceChildren(mode === "operate" || mode === "devkit" ? h("span")
      : takeOver ? field(_t("O que você quer mudar (opcional)"), idea)
      : field(_t("O que você quer construir?"), idea, _t("O problema, quem usa e o que precisa fazer.")));
    submit.lastChild.textContent = mode === "devkit" ? _t("Importar") : mode === "operate" ? _t("Começar a manutenção") : takeOver ? _t("Assumir o projeto") : _t("Iniciar concepção");
    for (const o of options) o.setAttribute("aria-checked", String(o.dataset.mode === mode));
  };
  const choice = (m, label, desc) => h("button", { type: "button", class: "option", role: "radio", "aria-checked": "false", "data-mode": m, onclick: () => { mode = m; sync(); } },
    h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }),
    h("span", { class: "stack-sm", style: "gap:0" }, optLabel(label), h("span", { class: "opt-desc", text: desc })));
  const options = choose ? [
    devkit ? choice("devkit", _t("Importar do dev-kit (Recomendado)"), _t("Traz documentos, plano, tarefas e issues. Disponível até {0}.", new Date(`${devkit.until}T12:00:00Z`).toLocaleDateString(LANG, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }))) : null,
    choice("existing", existing && !devkit ? _t("Assumir o projeto existente (Recomendado)") : _t("Assumir o projeto existente"), _t("O Cap. Tom estuda o código antes de perguntar.")),
    choice("operate", _t("Só manutenção"), _t("Issues e hotfixes, sem PRD nem plano.")),
    choice("idea", _t("Começar pela ideia"), _t("Como um projeto novo.")),
  ].filter(Boolean) : [];
  sync();
  let form;
  // An empty folder goes straight to the idea; one small link covers a folder the check got wrong.
  const takeOverLink = choose ? null : btn(_t("A pasta já tem código?"), () => form.replaceWith(startFormFor(pid, ws, true)), { variant: "ghost", size: "sm" });
  form = h("form", { class: "card stack", onsubmit: async (e) => {
    e.preventDefault();
    if (mode === "devkit") {
      await act(submit, async () => { await api("POST", `/api/projects/${pid}/lifecycle/import-devkit`, {}); await refreshLifecycle(); }, _t("Projeto importado. Confira e clique em Retomar."));
      return;
    }
    const body = { idea: idea.value, mode, language: LANG, ...(kept && kept.preset ? { preset: kept.preset } : {}) };
    await act(submit, async () => { await api("POST", `/api/projects/${pid}/lifecycle/start`, body); sessionStorage.removeItem(`autopilot.start.${pid}`); await refreshLifecycle(); }, mode === "operate" ? _t("Pronto: o Cap. Tom estuda o código e você já pode abrir issues.") : mode === "existing" ? _t("Projeto assumido: o Cap. Tom vai estudar o código.") : _t("Concepção iniciada."));
  } }, cardHead(existing ? _t("Esta pasta já tem um projeto") : choose ? _t("Como você quer começar?") : _t("Comece pela ideia"), takeOverLink),
    choose ? h("div", { class: "options", role: "radiogroup", "aria-label": _t("Como começar") }, ...options) : null,
    ideaField,
    h("div", {}, submit));
  return form;
}

// ── Tab: overview ──
// ── Pilot: the conversation in the Prompt tab (app-run.js) ──
// Each message is a one-off task in the project's folder (not a task of the plan): the answer and
// what Pilot did, in the same simplified view as a task's execution, show in the tab itself.
const PILOT_IMG = "/brand/pilot.webp";
const pilot = { loaded: null, failed: null, ids: [] };
const isPilotStep = (s) => s && s.type === "pilot_chat";
/** This person's latest messages in this project (the conversation is theirs). */
async function loadPilotChat() {
  const pid = state.project && state.project.id;
  if (!pid || pilot.loaded === pid) return;
  pilot.loaded = pid; pilot.failed = null; pilot.ids = [];
  try {
    const r = await api("GET", `/api/projects/${pid}/chat`);
    if (!state.project || state.project.id !== pid) return;
    for (const s of r.items) keepStep(s);
    // A message sent meanwhile stays.
    pilot.ids = [...new Set([...r.items.map((s) => s.stepId), ...pilot.ids])];
    fillPilotLog(true);
  } catch (e) { if (pilot.loaded === pid) { pilot.loaded = null; pilot.failed = pid; } fail(e); }
}
/** What a message without an answer yet is doing or waiting for. */
function pilotStatus(s) {
  if (!inQueue(s)) return _t("O Cap. Tom está trabalhando…");
  const line = s.live && s.live.line;
  if (line && line.chat) {
    const sec = line.waitSec;
    return sec ? _t("Aguardando outra resposta do Cap. Tom terminar: cerca de {0}.", sec < 60 ? `${Math.ceil(sec / 5) * 5} s` : `${Math.ceil(sec / 60)} min`) : _t("Aguardando outra resposta do Cap. Tom terminar.");
  }
  if (s.state === "queued" && !(s.live && s.live.machineOnline)) return _t("O agente está offline. O Cap. Tom responde quando ele voltar.");
  return _t("Começando…");
}
/** Capt. Tom's reaction to a message: eyes while it waits behind something else, a thumbs-up once it is taken; none while the agent is away. */
function pilotReaction(s) {
  if (s.state === "queued" && !(s.live && s.live.machineOnline)) return null;
  if (s.state === "cancelled" && !s.eventCount) return null;
  const [emoji, label] = inQueue(s) ? ["👀", _t("O Cap. Tom viu e responde em seguida")] : ["👍", _t("O Cap. Tom recebeu")];
  return h("span", { class: "pilot-react", role: "img", title: label, "aria-label": label, text: emoji });
}
/** One message and its answer, as in a messenger: the person on the right, Capt. Tom on the left. */
function pilotBubble(s) {
  const out = [h("div", { class: "pilot-msg pilot-me" },
    h("div", { class: "pilot-me-body" }, h("p", { class: "prose", text: (s.input && s.input.text) || "" }), pilotReaction(s)),
    h("span", { class: "avatar pilot-me-face", "aria-hidden": "true", text: initials(_tx(state.me.user.name)) }))];
  const live = isActive(s) || s.state === "queued";
  const kids = [];
  for (const a of s.asks || []) if (!a.answered) kids.push(renderAsk(s, a));
  if (s.state === "succeeded" && s.output && s.output.answer_markdown) kids.push(h("div", { class: "md-box" }, mdView(s.output.answer_markdown)));
  else if (["failed", "cancelled", "timed_out"].includes(s.state)) kids.push(h("p", { class: "pilot-error small" }, icon("alert", "icon-sm"), h("span", { text: s.state === "cancelled" ? _t("Cancelado.") : humanFailure(s.error) })));
  // What Pilot is doing, as a task's execution shows it: open while it works, one click away after.
  const steps = visualTimeline(s, { tail: live ? 6 : 0 });
  if (live) kids.push(h("p", { class: "small muted row pilot-status", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { text: pilotStatus(s) })), ...(inQueue(s) ? [] : [steps]));
  else kids.push(h("details", { class: "pilot-steps" }, h("summary", { class: "xs muted", text: _t("O que o Cap. Tom fez") }), steps));
  // Capt. Tom's face follows the message: working on it, worried when it failed.
  const mood = live ? "tom-working" : ["failed", "timed_out"].includes(s.state) ? "tom-concerned" : null;
  out.push(h("div", { class: "pilot-msg pilot-it" }, h("img", { class: "pilot-face-sm", src: mood ? `/brand/ill/${mood}.webp` : PILOT_IMG, alt: "", width: "28", height: "28" }), h("div", { class: "pilot-it-body" }, ...kids)));
  return out;
}
/** Redraws the conversation; keeps the reader at the end when they were there. */
function fillPilotLog(toEnd = false) {
  const dock = appRun.el;
  if (dock && !dock.hidden && appRun.open && appRunTab() === "prompt") fillLog(dock.promptLog, toEnd, dock.promptText);
}
/** Sends a message to the Cap. Tom. */
async function pilotSend(text) {
  const pid = state.project.id;
  const r = await api("POST", `/api/projects/${pid}/chat`, { text, language: LANG });
  const s = await api("GET", `/api/projects/${pid}/steps/${r.stepId}`);
  keepStep(s);
  if (!pilot.ids.includes(s.stepId)) pilot.ids.push(s.stepId);
  fillPilotLog(true);
}
function fillLog(log, toEnd, box) {
  const end = toEnd || log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  const steps = pilot.ids.map((id) => state.steps.get(id)).filter(Boolean).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  // A page redraw that changed nothing here leaves the conversation as it is (focus, open parts, selection).
  // The steps' own log lines arrive by themselves (onStepEvent fills the timelines).
  const sig = `${LANG}|${steps.map((x) => `${x.stepId}:${x.state}:${isActive(x) || x.state === "queued" ? pilotStatus(x) : ""}:${(x.asks || []).filter((a) => !a.answered).length}:${x.asks && x.asks.map((a) => a.explain === null ? 0 : 1).join("")}`).join(",")}`;
  if (!toEnd && log.dataset.sig === sig) return;
  log.dataset.sig = sig;
  // An open "what Pilot did" stays open across redraws.
  const open = new Set([...log.querySelectorAll("details[open] [data-visual]")].map((x) => x.dataset.visual));
  log.replaceChildren(...(steps.length ? steps.flatMap(pilotBubble)
    : [pilotIntro(box)]));
  for (const d of log.querySelectorAll("details")) if (open.has((d.querySelector("[data-visual]") || {}).dataset?.visual)) d.open = true;
  if (end) log.scrollTop = log.scrollHeight;
}
/** The overview before the lifecycle starts (afterwards it is overviewLayout). */
function tabOverview() {
  const pid = state.project.id;
  return [credentialBanner(), queueCard(), nowRunning(),
    canManage() ? startForm(pid) : card({}, empty("sparkle", _t("O ciclo de vida ainda não começou"), _t("Quem gerencia o projeto descreve a ideia e inicia a concepção.")))].filter(Boolean);
}
// ── Overview: two columns ──
// Left (the moment): name and state, one card that says what happens now and what to do, the phases,
// costs/decisions/stages one click away, and the line to Claude. Right: decisions in full, then the work.
/**
 * When a milestone closes: a proposal to run the project's code one level up, one level down, or back to where it
 * was, from how the latest milestones went. It never stops the project.
 */
function calibrationCard(a) {
  if (!a || !canManage()) return null;
  const name = a.what === "model" ? levelLabel : (e) => EFFORT_NAMES[e];
  const title = a.what === "model"
    ? { up: _t("Subir o modelo do código?"), down: _t("Descer o modelo do código?"), back: _t("Voltar o modelo do código?") }[a.move]
    : { up: _t("Subir o esforço?"), down: _t("Descer o esforço?"), back: _t("Voltar o esforço?") }[a.move];
  const why = { up: _t("Os últimos {0} marcos só passaram depois de subir.", a.milestones),
    down: _t("Os últimos {0} marcos passaram de primeira, com folga.", a.milestones),
    back: _t("O primeiro marco depois de descer não passou de primeira.") }[a.move];
  const answer = (accept, b) => act(b, async () => {
    await api("POST", `/api/projects/${state.project.id}/calibration`, { id: a.id, accept });
    await refreshLifecycle();
  }, accept ? _t("Estratégia ajustada.") : undefined);
  const yes = btn(_t("Ajustar"), () => answer(true, yes), { variant: "primary", ic: "check" });
  const no = btn(_t("Agora não"), () => answer(false, no), { variant: "ghost" });
  return card({ class: "calibration", id: "calibragem" }, h("div", { class: "row" }, icon("fuel"), h("h2", { text: title })),
    h("p", { text: why }),
    h("div", { class: "row calibration-foot" },
      h("span", { class: "row raise-step" }, h("span", { class: "muted", text: name(a.from) }), icon("chevron-right", "icon-sm"), h("strong", { text: name(a.to) })),
      h("span", { class: "grow" }), no, yes));
}
function overviewLayout(l) {
  const pr = l.project;
  // Before its start a release has no work to follow: its card says what is in it.
  const board = l.awaitingStart ? null : constructionBoard(l);
  const side = h("aside", { class: "ov-side", "aria-label": _t("Fases do projeto") }, h("div", { class: "ov-rail" }, phaseRail(l)));
  const cred = CREDENTIAL_ERROR.test(pr.engine_note || "") ? null : credentialBanner();
  firstTimes(l);
  const main = h("div", { class: "ov-main" }, h("div", { class: "ov-bar" }, repoLine(), overviewTools(l)),
    ...[cred, nowCard(l, board), renderAttention(l, { blocked: false }), calibrationCard(l.calibration), landingBanner(l), planningItems(l), nowRunning(board), board, queueCard()].filter(Boolean));
  if (main.children.length === 1) main.append(card({}, empty("activity", _t("Nada rodando agora"), "")));
  return h("div", { class: "ov" }, side, main);
}
/** Why the engine stopped, word for word (diagnostic). */
function blockedDetails(note) {
  let d = $("blockedDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "blockedDialog", "aria-labelledby": "blockedTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Por que parou"), id: "blockedTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body" }, codeBlock(note, { copy: true })));
  d.showModal();
}
/** The tasks the engine stopped on (blocked in the current plan). */
const blockedTasks = (l) => l.plan.filter((t) => t.key && t.status === "blocked");
/** What holds the project (stopped, paused, waiting for a provider) or what comes next when nothing runs, with the buttons for it. What runs is in nowRunning(). */
function nowCard(l, board) {
  const pr = l.project, pid = state.project.id;
  if (pr.engine === "blocked") {
    const note = pr.engine_note || _t("Um passo falhou.");
    const tasks = blockedTasks(l), t = tasks.length === 1 ? tasks[0] : null;
    const plain = humanFailure(note);
    const title = t ? _t("A tarefa “{0}” parou", t.title) : tasks.length > 1 ? _t("{0} tarefas pararam", tasks.length) : _t("O projeto parou");
    const noAgent = NO_AGENT.test(note);
    const summary = noAgent ? h("p", { class: "small", text: _t("Nenhum agente roda este projeto.") }) : haikuSummary("blocked", "", note);
    let actions = null;
    const special = agentFix(note) || credentialFix(note) || conflictFix(l) || checkoutFix(l);
    if (special) actions = special;
    else if (t && can("run_steps")) {
      const run = (b, action, msg) => act(b, async () => { await api("POST", `/api/projects/${pid}/tasks/${t.key}/action`, { action }); await refreshLifecycle(); }, msg);
      const retry = btn(_t("Tentar de novo"), () => run(retry, "retry", _t("A tarefa volta para a fila.")), { variant: "primary", ic: "refresh" });
      const done = btn(_t("Já fiz à mão"), () => run(done, "done", _t("Tarefa marcada como feita.")), { variant: "secondary", ic: "check" });
      const skip = btn(_t("Pular"), () => run(skip, "skip", _t("Tarefa pulada.")), { variant: "secondary" });
      actions = h("div", { class: "now-actions" }, retry, h("div", { class: "btn-row" }, done, skip));
    } else if (can("resume")) actions = h("div", { class: "now-actions" }, primaryAction(l));
    const who = CREDENTIAL_ERROR.test(note) ? (can("resume") ? _t("Depois de configurar a credencial, clique em Continuar.") : _t("Depois que a credencial for configurada, quem gerencia o projeto clica em Continuar."))
      : noAgent && !isAdmin() ? _t("Um administrador precisa escolher o agente deste projeto.")
      : actions ? null : _t("Quem gerencia o projeto precisa decidir como seguir.");
    return h("section", { class: "now-card now-danger", role: "alert" },
      h("h2", { class: "now-title" }, icon("alert"), h("span", { text: title })),
      noAgent ? h("img", { class: "ill now-ill", src: "/brand/ill/agent-offline.webp", alt: "", width: 480, height: 278, decoding: "async" }) : null,
      summary || h("p", { class: "small", text: plain }),
      actions, who ? h("p", { class: "small muted", text: who }) : null,
      h("div", { class: "row" }, noAgent ? null : explainButton("blocked"),
        t ? iconLink(`#/p/${pid}/task/${t.key}`, "list", _t("Abrir a tarefa")) : null,
        // The summary is written by a model: the reason word for word is always one click away.
        (summary || plain !== note) && !noAgent ? btn("", () => blockedDetails(note), { variant: "ghost", ic: "info", title: _t("Detalhes"), ariaLabel: _t("Detalhes do bloqueio") }) : null));
  }
  if (pr.settings && pr.settings.paused) return h("section", { class: "now-card" },
    h("h2", { class: "now-title" }, icon("pause"), h("span", { text: _t("Pausado") })), h("p", { class: "small muted", text: _t("Nada novo começa até alguém retomar.") }),
    can("resume") ? unpauseButton() : null);
  const active = [...state.steps.values()].filter((s) => isActive(s) && !inQueue(s) && !isPilotStep(s)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const waiting = [...state.steps.values()].filter((s) => inQueue(s) && !isPilotStep(s)).length;
  const hs = active.find((x) => held(x));
  if (hs) return heldCard(hs);
  if (l.awaitingStart) return planningCard(l);
  // A decision or a question has its own card right below.
  if (active.length || pendingCount(l)) return null;
  if (pr.engine === "done" && !waiting) return stableCard(l);
  const m = board && board.moment;
  if (waiting || !m) return null;
  return h("section", { class: `now-card now-${m.tone}` }, h("p", { class: "now-text" }, icon(m.ic), h("span", { text: m.text })));
}
/** "3 itens em 2 marcos" */
const planSize = (a) => `${a.items === 1 ? _t("1 item") : _t("{0} itens", a.items)}${a.milestones ? ` · ${a.milestones === 1 ? _t("1 marco") : _t("{0} marcos", a.milestones)}` : ""}`;
/** The release being planned: it takes new requests until a person starts it. */
function planningCard(l) {
  const a = l && l.awaitingStart, pid = state.project.id;
  if (!a) return null;
  // A request joins the release once it is answered: who starts it should know.
  const open = canManage() ? (l.counts && l.counts.openRequirements) || [] : [];
  return h("section", { class: "now-card now-attention" },
    h("h2", { class: "now-title" }, icon("list"), h("span", { text: _t("Release {0} em planejamento: {1}", a.seq, a.title) })),
    h("p", { class: "small muted num", text: planSize(a) }),
    open.length ? h("p", { class: "small", text: open.length === 1 ? _t("Um pedido espera suas respostas.") : _t("{0} pedidos esperam suas respostas.", open.length) }) : null,
    h("div", { class: "now-actions" },
      canManage() ? btn(_t("Começar a release"), () => startReleaseDialog(), { variant: "primary", ic: "play" }) : null,
      open.length ? btn(_t("Responder"), (e) => openRef(open[0], e.currentTarget), { variant: "secondary", ic: "hand" }) : null,
      canReport() ? btn(_t("Novo pedido"), () => newItemDialog(), { variant: "secondary", ic: "plus" }) : null,
      iconLink(`#/p/${pid}/backlog`, "list", _t("Ajustar no Backlog"))));
}
const PLAN_ITEMS = 12;
/** What is in the release being planned, on the overview. */
function planningItems(l) {
  const a = l.awaitingStart;
  const items = a ? l.plan.filter((t) => t.key && t.releaseSeq === a.seq) : [];
  if (!items.length) return null;
  const rest = items.length - PLAN_ITEMS;
  return card({}, h("ul", { class: "item-list" }, ...items.slice(0, PLAN_ITEMS).map((t) => h("li", {}, refLink(t.issueKey || t.key), h("span", { class: "grow", text: t.title.replace(/^I-\d+: /, "") }),
      h("span", { class: "xs muted", text: t.milestoneKind === "loose" ? _t("novo") : t.milestone })))),
    rest > 0 ? h("a", { class: "small", href: `#/p/${state.project.id}/backlog`, text: _t("e mais {0}", rest) }) : null);
}
/** The one confirmation of a release: what goes in it, then its milestones follow by themselves. */
async function startReleaseDialog() {
  const pid = state.project.id;
  let p;
  try { p = await api("GET", `/api/projects/${pid}/backlog/plan`); } catch (e) { fail(e); return; }
  const r = p.canStart && p.releases.find((x) => !x.starting && x.milestones.some((m) => m.items.length));
  if (!r) { await refreshLifecycle(); return; }
  let d = $("startReleaseDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "startReleaseDialog", "aria-labelledby": "startReleaseTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Começar a release {0}?", r.seq), id: "startReleaseTitle" });
  const all = h("input", { type: "checkbox" });
  const go = btn(_t("Começar"), () => act(go, async () => {
    await api("POST", `/api/projects/${pid}/backlog/start`, { all: all.checked });
    d.close();
    await refreshLifecycle(); scheduleRender();
    if (state.route.page === "dashboard") void loadDashboard();
  }, _t("A release {0} começou.", r.seq)), { variant: "primary", ic: "play" });
  d.replaceChildren(head, h("div", { class: "dialog-body stack" },
    h("ul", { class: "start-sum" }, ...r.milestones.filter((m) => m.items.length).map((m) => h("li", {}, h("span", { text: m.loose ? _t("Pedidos novos") : m.title }),
      h("span", { class: "num muted", text: m.items.length === 1 ? _t("1 item") : _t("{0} itens", m.items.length) })))),
    p.pool.ready ? h("label", { class: "check" }, all, h("span", { text: p.pool.ready === 1 ? _t("Incluir também o item sem release") : _t("Incluir também os {0} itens sem release", p.pool.ready) })) : null,
    h("p", { class: "small muted", text: _t("Depois de começar, pedidos novos ficam para a próxima.") })),
    h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), go));
  d.showModal(); go.focus();
}
/** A step waiting for its payer's provider or plan: what it waits for, and the way on when it is the reader's. */
function heldCard(s) {
  const hold = held(s);
  const mine = !hold.payer || (state.me && hold.payer === state.me.user.id);
  const go = hold.kind === "provider" && mine
    ? btn(_t("Continuar agora"), (e) => act(e.currentTarget, () => api("POST", "/api/me/claude-credential/resume", {}), _t("Os passos continuam.")), { variant: "primary", ic: "play" })
    : hold.kind === "login" && mine ? h("a", { class: "btn btn-primary", href: "#/claude" }, _t("Entrar de novo")) : null;
  return h("section", { class: "now-card now-attention" },
    h("h2", { class: "now-title" }, icon("pause"), h("span", { text: _t("Pausado: {0}", stepLabel(s)) })),
    h("p", { class: "small", text: holdText(hold) }),
    hold.kind === "provider" && hold.note ? disclosure(_t("O que o provedor disse"), codeBlock(hold.note, { copy: true })) : null,
    !mine ? h("p", { class: "small muted", text: _t("Quem pediu este passo é quem pode continuar.") }) : null,
    h("div", { class: "now-actions" }, go, stopButton(s)));
}
/**
 * A finished project: what comes next starts here. New requests (bugs, improvements, scope changes)
 * wait in the Backlog until someone starts a release with them. A planned release has its own card (planningCard).
 */
function stableCard(l) {
  const pid = state.project.id;
  const waiting = (l.counts && l.counts.maintainableIssues) || 0;
  const changes = (l.counts && l.counts.queuedChanges) || 0;
  // What was asked but still says too little to be built comes first: nothing else moves it.
  const open = canManage() ? (l.counts && l.counts.openRequirements) || [] : [];
  const text = open.length ? (open.length === 1 ? _t("Um pedido espera suas respostas.") : _t("{0} pedidos esperam suas respostas.", open.length))
    : changes ? (changes === 1 ? _t("Uma mudança de escopo espera o planejamento.") : _t("{0} mudanças de escopo esperam o planejamento.", changes))
    : waiting ? (waiting === 1 ? _t("Um pedido espera uma release.") : _t("{0} pedidos esperam uma release.", waiting))
    : _t("Pronto. Nada depende de você.");
  const start = !canManage() ? null
    : open.length ? btn(_t("Responder"), (e) => openRef(open[0], e.currentTarget), { variant: "primary", ic: "hand" })
    : waiting && !changes ? btn(_t("Começar a release"), (e) => act(e.currentTarget, async () => {
        await api("POST", `/api/projects/${pid}/maintenance`);
        await refreshLifecycle(); invalidateTabData();
      }, _t("A release começou.")), { variant: "primary", ic: "play" })
    : changes ? btn(_t("Começar o planejamento"), (e) => act(e.currentTarget, async () => {
        await api("POST", `/api/projects/${pid}/changes/start`);
        await refreshLifecycle(); invalidateTabData();
      }, _t("O planejamento começou.")), { variant: "primary", ic: "play" })
    : null;
  const attention = open.length || changes || waiting;
  const add = canReport() ? btn(_t("Novo pedido"), () => newItemDialog(), { variant: start ? "secondary" : "primary", ic: "plus" }) : null;
  const promote = canManage() && l.project.quality_preset === "prototype" && !start ? btn(_t("Passar para Equilibrado"), (e) => promoteDialog(e.currentTarget), { variant: "secondary", ic: "shield" }) : null;
  return h("section", { class: `now-card${attention ? " now-attention" : ""}` },
    attention ? null : h("img", { class: "ill now-ill", src: "/brand/ill/release.webp", alt: "", width: 366, height: 400, decoding: "async" }),
    h("p", { class: "now-text" }, icon(attention ? "list" : "check-circle"), h("span", { text })),
    changes && !open.length ? queuedChanges(changes) : null,
    start || add || promote ? h("div", { class: "now-actions" }, start, promote, add) : null);
}
/** The scope changes waiting for planning; who manages the project can send one to the Backlog as an improvement instead. */
function queuedChanges(n) {
  const pid = state.project.id;
  return disclosure(n === 1 ? _t("Ver a mudança") : _t("Ver as mudanças"), h("div"), { onopen: async (box) => {
    if (box.dataset.loaded) return; box.replaceChildren(skeleton(2));
    try {
      const d = await api("GET", `/api/projects/${pid}/issues?status=open&class=change&limit=50`); box.dataset.loaded = "1";
      box.replaceChildren(h("div", { class: "stack-sm" }, ...d.items.map((i) => h("div", { class: "row-between" },
        h("div", { class: "row" }, h("span", { class: "mono small muted", text: i.key }), h("span", { class: "small", text: i.title })),
        canManage() ? btn(_t("Tratar como melhoria"), (e) => act(e.currentTarget, async () => {
          await api("PATCH", `/api/projects/${pid}/issues/${i.id}`, { class: "standard" });
          await refreshLifecycle(); invalidateTabData(); scheduleRender();
        }, _t("{0} virou melhoria e está no Backlog.", i.key)), { variant: "secondary", size: "sm" }) : null))));
    } catch (e) { box.replaceChildren(errorCard(e, () => { box.dataset.loaded = ""; })); }
  } });
}
/** A prototype that proved its point becomes a standard project: the specs are written from the code, then the rest of the standard work. */
async function promoteDialog(button) {
  const ok = await confirmDialog({ title: _t("Passar para Equilibrado?"), ok: _t("Passar"), danger: false,
    text: _t("Os requisitos e a arquitetura são escritos a partir do código e você os confirma. Depois o plano acrescenta o que o Equilibrado pede: testes, segurança e documentação. O código fica como está.") });
  if (!ok) return;
  await act(button, async () => {
    await api("POST", `/api/projects/${state.project.id}/promote`);
    await refreshLifecycle(); await reloadProjectHeader(); invalidateTabData();
  }, _t("O projeto agora é Equilibrado."));
}
/** The executions a running step belongs to: all of its task or of its milestone's tests, or only itself. */
const runOf = (s) => s.taskKey ? { query: { task: s.taskKey } } : s.stage === "qa_gate" && s.milestoneId ? { query: { milestone: s.milestoneId } } : { stepId: s.stepId };
/** The phases, top to bottom; the current one says where it is. In conception and planning its stages are the moment, so they show under it. */
function phaseRail(l) {
  const pr = l.project;
  const order = ["conception", "planning", "construction", "quality", "stable"];
  const at = order.indexOf(pr.phase);
  const rel = l.plan.find((t) => t.key && t.releaseStatus !== "released") || null;
  const where = pr.phase === "construction" && rel ? (() => {
    const tasks = l.plan.filter((t) => t.key && t.releaseSeq === rel.releaseSeq);
    return _t("Release {0} · {1} de {2} tarefas", rel.releaseSeq, tasks.filter((t) => t.status === "done").length, tasks.length);
  })() : pr.phase === "quality" && rel ? (rel.releaseStatus === "awaiting_approval" ? _t("Release {0} · espera sua aprovação", rel.releaseSeq)
    : _t("Release {0} · teste da release inteira", rel.releaseSeq)) : l.awaitingStart ? _t("Release {0} · espera o começo", l.awaitingStart.seq) : null;
  // The first time, every phase shows with the person's part in it, until a milestone lands or they dismiss it.
  const explain = !tipSeen("route") && !l.plan.some((t) => t.milestoneStatus === "closed");
  const proto = pr.quality_preset === "prototype";
  const ROLE = { conception: proto ? _t("Você responde poucas perguntas.") : _t("Você responde algumas perguntas e confirma os requisitos."),
    planning: proto ? _t("Você confirma um plano rápido.") : _t("Você aprova o plano."),
    construction: _t("Os agentes constroem e testam cada marco."),
    quality: proto ? _t("Os agentes conferem build e testes; a release sai sozinha.") : _t("Os agentes testam a release inteira; você aprova a entrega."), stable: _t("Você pede mudanças quando quiser.") };
  const times = l.phases || {};
  const items = order.filter((ph, i) => explain || i <= at || (ph !== "stable" && i === at + 1)).flatMap((ph) => {
    const i = order.indexOf(ph), done = i < at, cur = ph === pr.phase;
    const span = times[ph] || {};
    // The end of the route is Pronto: it only marks when the release went out.
    if (ph === "stable") return [h("li", { class: `rail-step rail-edge${cur ? " rail-done" : ""}` },
      h("span", { class: "rail-dot", "aria-hidden": "true" }),
      h("div", { class: "rail-body" },
        h("div", { class: "rail-head" }, h("span", { class: "rail-name", text: _t("Pronto") }), cur ? tmWhen(span.start) : null),
        explain ? h("span", { class: "rail-role-row" }, h("img", { class: "ill rail-ill", src: "/brand/ill/phase-stable.webp", alt: "", width: 40, height: 36, decoding: "async" }), h("span", { class: "xs rail-role", text: ROLE[ph] })) : null))];
    // A prototype leaves out the specs and reviews: only its short path shows.
    const stages = cur && !l.awaitingStart && ["conception", "planning"].includes(ph) ? l.stages.filter((x) => x.phase === ph && !(proto && x.status === "skipped"))
      .map((x) => proto && PROTO_LABELS[x.key] ? { ...x, label: PROTO_LABELS[x.key] } : x) : [];
    const counted = stages.filter((st) => st.status !== "skipped");
    const count = counted.length ? _t("{0} de {1}", counted.filter((st) => st.status === "done").length, counted.length) : null;
    const stageRows = withGaps(stages.map((st) => ({ el: stageRow(st), ...stageTimes(st) })), span.start);
    return [done || cur ? tmGap(span.start, done ? span.end : null, { done }) : null,
      h("li", { class: `rail-step${done ? " rail-done" : cur ? " rail-current" : ""}`, "aria-current": cur ? "step" : null },
      h("span", { class: "rail-dot", "aria-hidden": "true" }, done ? icon("check", "icon-sm") : null),
      h("div", { class: "rail-body" },
        h("div", { class: "rail-head" }, h("span", { class: "rail-name", text: PHASES[ph] }), count ? h("span", { class: "rail-count num", text: count }) : done ? tmWhen(span.end) : null),
        where && cur ? h("span", { class: "xs muted", text: where }) : null,
        explain ? h("span", { class: "rail-role-row" }, h("img", { class: "ill rail-ill", src: `/brand/ill/phase-${ph}.webp`, alt: "", width: 40, height: 36, decoding: "async" }), h("span", { class: "xs rail-role", text: ROLE[ph] })) : null,
        stages.length ? h("ol", { class: "rail-stages" }, ...stageRows) : null))];
  });
  // Início only marks when the project started.
  if (pr.lifecycle_started_at) items.unshift(h("li", { class: "rail-step rail-edge rail-done" }, h("span", { class: "rail-dot", "aria-hidden": "true" }),
    h("div", { class: "rail-body" }, h("div", { class: "rail-head" }, h("span", { class: "rail-name", text: _t("Início") }), tmWhen(pr.lifecycle_started_at)))));
  const rail = h("ol", { class: "rail", "aria-label": _t("Fases do projeto") }, ...items.filter(Boolean));
  if (!explain) return rail;
  return h("div", { class: "rail-explain" }, h("div", { class: "row-between" }, h("span", { class: "eyebrow", text: _t("A rota") }),
    btn("", () => { markTip("route"); scheduleRender(); }, { variant: "ghost", size: "sm", ic: "x", title: _t("Entendi"), ariaLabel: _t("Entendi") })), rail);
}
const STAGE_MARK = { done: "check", failed: "x", waiting: "hand" };
const PROTO_LABELS = { interview: _t("Entrevista curta"), plan: _t("Plano rápido") };
/** The times of a stage for the line. One being fixed counts from the fix, and the next one from when it was first done. */
const stageTimes = (st) => ({ end: st.status === "done" ? st.updatedAt : null, live: st.status === "running", since: st.fixingSince, was: st.fixingSince ? st.updatedAt : null });
/** One stage of the current phase: a mark on the line, its name, a word when it needs attention, and its executions. */
function stageRow(st) {
  const s = STATUS[st.status] ? st.status : "pending";
  const mark = s === "running" ? h("span", { class: "pulse", "aria-hidden": "true" }) : STAGE_MARK[s] ? icon(STAGE_MARK[s]) : null;
  return h("li", { class: `rail-stage st-${s}`, title: `${STATUS[s]}${st.forced ? _t(" (aceito sem passar)") : ""}${st.error ? ": " + st.error : ""}` },
    h("span", { class: "st-mark", "aria-hidden": "true" }, mark),
    h("span", { class: "st-label", text: st.label }),
    ["running", "waiting", "failed"].includes(s) ? h("span", { class: "st-state", text: st.fixing ? _t("corrigindo {0}", DOCS[st.fixing]) : STATUS[s] }) : h("span", { class: "visually-hidden", text: STATUS[s] }),
    s === "done" ? tmWhen(st.updatedAt) : null,
    st.key === "mockup" && s === "failed" && can("confirm_checkpoints") ? skipMockupButton({ size: "sm", ic: "minus-circle" }) : null,
    st.kind !== "checkpoint" && s !== "pending" && s !== "skipped" ? execButton({ title: st.label, query: { stage: st.key } }) : null);
}
/** Goes on to the requirements without waiting for the mockup. */
function skipMockupButton({ size, ic } = {}) {
  const b = btn(ic ? "" : _t("Pular"), () => act(b, async () => { await api("POST", `/api/projects/${state.project.id}/lifecycle/mockup/skip`); await refreshLifecycle(); }, _t("Mockup pulado.")),
    { variant: "ghost", size, ic, title: _t("Pular o mockup"), ariaLabel: _t("Pular o mockup") });
  return b;
}
/** Lifts the pause, from the card that says the project is paused (the throttle on the runway does the same). */
function unpauseButton() {
  const b = btn(_t("Continuar"), () => act(b, async () => { await api("POST", `/api/projects/${state.project.id}/lifecycle/unpause`); await refreshLifecycle(); }, _t("Projeto retomado.")), { variant: "primary", ic: "play" });
  return b;
}
/** Costs, decisions already taken and every stage: history, one click away. */
function overviewTools(l) {
  const spent = l.costs.reduce((n, c) => n + Number(c.costUsd || 0), 0);
  const tokens = l.costs.reduce((n, c) => n + Number(c.tokens || 0), 0);
  const history = l.checkpoints.filter((c) => c.status !== "open");
  const tool = (ic, label, title, onclick) => { const b = h("button", { type: "button", class: "btn btn-ghost btn-sm ov-tool num", title, onclick }, icon(ic, "icon-sm"), label); return b; };
  return h("div", { class: "ov-tools" },
    spent || tokens ? tool("coin", spent ? money(spent) : tokensText(tokens), _t("Custos"), () => { location.hash = `#/p/${state.project.id}/costs`; }) : null,
    history.length ? tool("check-circle", _t("Decisões · {0}", history.length), _t("Decisões tomadas"), () => decisionsDialog(l)) : null,
    l.stages.length ? tool("layers", _t("Etapas"), _t("Todas as etapas"), () => stagesDialog(l)) : null);
}
// ── The base branch against the remote: one line, and the one action that fits ──
const REPO_TTL = 60_000;
async function loadRepo(pid, refresh) {
  const data = await api("GET", `/api/projects/${pid}/repo${refresh ? "?refresh=1" : ""}`);
  state.repo = { pid, at: Date.now(), data };
  return data;
}
function repoLine() {
  const pid = state.project.id;
  const box = h("div", { class: "ov-repo", hidden: true });
  const cached = state.repo && state.repo.pid === pid ? state.repo : null;
  if (cached) fillRepo(box, cached.data);
  if (!cached || Date.now() - cached.at > REPO_TTL) loadRepo(pid).then((r) => fillRepo(document.querySelector(".ov-repo") || box, r)).catch(() => {});
  return box;
}
function fillRepo(box, r) {
  if (!r.repo || !r.remote) { box.hidden = true; return; }
  const pid = state.project.id;
  const reload = async (refresh) => fillRepo(document.querySelector(".ov-repo") || box, await loadRepo(pid, refresh));
  const diverged = r.ahead > 0 && r.behind > 0;
  let text, tone = "muted", action = null;
  const actBtn = (ic, title, fn) => { const b = btn("", () => act(b, fn), { variant: "ghost", size: "sm", ic, title, ariaLabel: title }); return b; };
  const pull = () => actBtn("download", _t("Atualizar do remoto"), async () => {
    try {
      const res = await api("POST", `/api/projects/${pid}/repo/pull`);
      toast(res.result === "updated" ? _t("Atualizado com {0}.", plural(res.commits, _t("commit novo"), _t("commits novos"))) : res.result === "diverged" ? _t("O remoto e o local mudaram: junte as versões.") : _t("Já estava em dia."));
    } catch (e) { if (e.body && e.body.dirty) { checkoutDialog(); return; } throw e; }
    await reload();
  });
  const join = () => actBtn("merge", _t("Juntar as versões"), async () => {
    let res;
    try { res = await api("POST", `/api/projects/${pid}/repo/merge`); }
    catch (e) { if (e.body && e.body.dirty) { checkoutDialog(); return; } throw e; }
    if (res.conflict) { conflictDialog(null, { base: r.base, onDone: () => reload() }); return; }
    toast(_t("Versões juntadas."));
    await reload();
  });
  const push = () => actBtn("upload", _t("Enviar para o remoto"), async () => {
    if (!(await confirmDialog({ title: _t("Enviar para o remoto?"), text: _t("A branch {0} e as tags das releases vão para o remoto.", r.base), ok: _t("Enviar"), danger: false }))) return;
    await api("POST", `/api/projects/${pid}/repo/push`);
    toast(_t("Enviado."));
    await reload();
  });
  if (r.dirty) { text = _t("Alterações não salvas na pasta"); tone = "warning"; action = can("resume") ? actBtn("edit", _t("Resolver alterações"), async () => checkoutDialog()) : null; }
  else if (!r.remoteBranch) { text = _t("Ainda não está no remoto"); action = can("authorize_sensitive") ? push() : null; }
  else if (diverged) { text = _t("O remoto e o local mudaram"); tone = "warning"; action = can("resume") ? join() : null; }
  else if (r.behind) { text = _t("{0} no remoto", plural(r.behind, _t("commit novo"), _t("commits novos"))); tone = "accent"; action = can("resume") ? pull() : null; }
  else if (r.ahead) { text = r.releases ? `${plural(r.releases, _t("release não enviada"), _t("releases não enviadas"))}` : `${plural(r.ahead, _t("commit não enviado"), _t("commits não enviados"))}`; action = can("authorize_sensitive") ? push() : null; }
  else { text = _t("Em dia com o remoto"); tone = "success"; }
  const check = actBtn("refresh", _t("Verificar agora"), () => reload(true));
  const when = r.fetchError ? h("span", { class: "xs text-warning", title: r.fetchError, text: _t("Não foi possível ver o remoto") })
    : r.fetchedAt ? h("span", { class: "xs muted", text: _t("verificado há {0}", elapsed(r.fetchedAt)) }) : null;
  box.hidden = false;
  box.replaceChildren(
    h("span", { class: "ov-repo-branch", title: _t("Branch base") }, icon("branch", "icon-sm"), h("span", { class: "mono", text: r.base })),
    h("div", { class: "ov-repo-state" }, h("span", { class: `small ov-repo-${tone}`, text }), when),
    h("div", { class: "row ov-repo-actions" }, action, check));
}
function decisionsDialog(l) {
  let d = $("decisionsDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "decisionsDialog", "aria-labelledby": "decisionsTitle" }); document.body.append(d); }
  const history = l.checkpoints.filter((c) => c.status !== "open");
  const { head } = dialogHead(d, { title: _t("Decisões tomadas"), id: "decisionsTitle" });
  const rows = history.map((c) => h("tr", {}, td(_t("Quando"), fmtDate(c.decidedAt || c.createdAt)), td(_t("Etapa"), stageName(l, c.stage)), td(_t("Decisão"), c.decision || c.status),
    td(_t("Por"), c.byPolicy ? _t("Automático") : c.decidedBy || "–"), td(_t("Nota"), h("span", { class: "muted", text: c.note || "" }))));
  d.replaceChildren(head, h("div", { class: "dialog-body" }, table([_t("Quando"), _t("Etapa"), _t("Decisão"), _t("Por"), _t("Nota")], rows)));
  d.showModal();
}
function stagesDialog(l) {
  let d = $("stagesDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "stagesDialog", "aria-labelledby": "stagesTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Etapas"), id: "stagesTitle" });
  const phases = ["conception", "planning", "construction", "quality", "stable"].filter((ph) => l.stages.some((x) => x.phase === ph));
  const started = l.project.lifecycle_started_at;
  const TL = { done: "ok", failed: "fail", running: "running", waiting: "running" };
  const DOT = { done: "check", failed: "x", waiting: "hand" };
  let prev = started;
  const sections = phases.map((ph, i) => {
    const list = l.stages.filter((x) => x.phase === ph);
    const rows = list.map((st) => ({ ...stageTimes(st),
      el: h("li", { class: `tl-item tl-${TL[st.status] || "todo"}` },
        h("span", { class: "tl-dot", "aria-hidden": "true" }, st.status === "running" ? h("span", { class: "spinner" }) : icon(DOT[st.status] || "circle", "icon-sm")),
        h("div", { class: "tl-body" }, h("p", { class: "tl-title", text: st.label }),
          st.status !== "done" || st.forced || st.error ? h("p", { class: "tl-meta", title: st.error || null, text: `${STATUS[st.status] || st.status}${st.forced ? _t(" (aceito sem passar)") : ""}${st.error ? ": " + st.error : ""}` }) : null),
        h("span", { class: "tl-side" }, st.status === "done" ? tmWhen(st.updatedAt) : null,
          st.kind !== "checkpoint" && st.status !== "pending" && st.status !== "skipped" ? execButton({ title: st.label, query: { stage: st.key } }) : null)) }));
    const kids = withGaps(rows, prev);
    for (const r of rows) if (r.end || r.was) prev = r.end || r.was;
    if (i === 0 && started) kids.unshift(tlEdge("start", started));
    const ready = l.project.phase === "stable" && l.phases && l.phases.stable && l.phases.stable.start;
    if (i === phases.length - 1 && ready) kids.push(tmGap(prev, ready), tlEdge("end", ready, started));
    return h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: PHASES[ph] }), h("ol", { class: "timeline", "aria-label": PHASES[ph] }, ...kids.filter(Boolean)));
  });
  d.replaceChildren(head, h("div", { class: "dialog-body stack" }, ...sections));
  d.showModal();
}
// ── Diagrams of the system (draw.io) ──
const DIAGRAM_KINDS = { architecture: _t("Sistema"), flow: _t("Fluxo do usuário"), data: _t("Dados"), states: _t("Estados"), deploy: _t("Implantação"),
  components: _t("Componentes"), integrations: _t("Integrações"), permissions: _t("Permissões"), events: _t("Eventos"), sequence: _t("Sequência"), dataflow: _t("Fluxo de dados") };
/** One line on each kind, in the dialog that asks which to draw. */
const DIAGRAM_HINTS = { architecture: _t("As partes do sistema e como conversam"), flow: _t("A jornada principal de quem usa"), data: _t("Entidades e relacionamentos"),
  states: _t("O ciclo de vida do que tem status"), deploy: _t("Onde cada parte roda"), components: _t("Os módulos de cada serviço"), integrations: _t("Os serviços de fora e o que trafega"),
  permissions: _t("O que cada papel pode fazer"), events: _t("Quem publica e quem consome"), sequence: _t("Passo a passo de uma operação crítica"), dataflow: _t("De onde vem e onde fica cada dado") };
/** Drawn with the documents without asking; the others only when someone picks them. */
const DIAGRAM_MAIN = ["architecture", "flow", "data", "states", "deploy"];
const diagramUrl = (pid, d, download) => `/api/projects/${pid}/diagrams/${d.kind}?v=${d.version}${download ? "&download=1" : ""}`;
/** A diagram in draw.io's own viewer (zoom, pan, fit; never editable here), in a frame so its code stays apart from the page's. */
function drawioView(pid, d, { height } = {}) {
  return h("div", { class: "drawio-host", style: height ? `height:${height}` : null },
    h("iframe", { class: "drawio-frame", title: d.title, src: `/vendor/drawio/viewer.html#${encodeURIComponent(diagramUrl(pid, d))}` }));
}
function diagramDialog(pid, d) {
  let dlg = $("diagramDialog");
  if (!dlg) { dlg = h("dialog", { class: "dialog dialog-xl dialog-tall", id: "diagramDialog", "aria-labelledby": "diagramTitle" }); document.body.append(dlg); }
  const { x, head } = dialogHead(dlg, { title: d.title, id: "diagramTitle" });
  head.replaceChildren(head.firstChild, h("div", { class: "row" }, iconLink(diagramUrl(pid, d, true), "download", _t("Baixar arquivo .drawio")), x));
  dlg.replaceChildren(head, h("div", { class: "dialog-body" }, h("div", { class: "drawio-fill" }, drawioView(pid, d, { height: "100%" }))));
  dlg.showModal(); x.focus();
}
// ── Tabs: documents and diagrams ──
// The project's own documents (Brief … Plano) and, on their own tab, its diagrams, apart from the folder browser:
// a short list on the left, the chosen one on the right. #/p/<id>/docs/<kind> and #/p/<id>/diagrams/<kind>.
function pickList(tab, items, label, view) {
  const pid = state.project.id, memo = `${tab}Sel`;
  const sel = items.find((x) => x.key === state.route.doc) || items.find((x) => x.key === state[memo]) || items[0];
  state[memo] = sel.key;
  const row = (x) => h("li", {}, h("a", { class: `ft-row${x === sel ? " is-active" : ""}`, href: `#/p/${pid}/${tab}/${encodeURIComponent(x.key)}`, "aria-current": x === sel ? "page" : null },
    icon(x.ic, "icon-sm"), h("span", { class: "ft-name", text: x.label })));
  const nav = h("nav", { class: "files-tree docs-list", "aria-label": label }, h("ul", { class: "ft-list" }, ...items.map(row)));
  return h("div", { class: "files" }, nav, view(sel));
}
function tabDocs(l) {
  const pid = state.project.id, order = Object.keys(DOCS);
  const docs = l.artifacts.slice().sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind));
  if (!docs.length) return card({}, empty("file", _t("Nenhum documento ainda"), _t("Os documentos aparecem aqui assim que o Cap. Tom os escreve.")));
  // What the documents define, by kind, each list only when there is something in it.
  const items = (projectItems() || { items: [] }).items;
  const lists = ITEM_LISTS.map((x) => ({ key: x.key, label: x.label, ic: "list", items: items.filter((i) => i.type === x.type) })).filter((x) => x.items.length);
  return pickList("docs", [...docs.map((a) => ({ key: a.kind, label: DOCS[a.kind] || a.kind, ic: "file", doc: a })), ...lists], _t("Documentos do projeto"),
    (x) => x.items ? itemsView(x) : docView(pid, x.doc));
}
function tabDiagrams(l) {
  const pid = state.project.id, diagrams = l.diagrams || [];
  const run = l.diagramsStep, running = !!(run && ["queued", "dispatched", "waiting"].includes(run.state));
  const failed = !!(run && (run.state === "failed" || run.state === "timed_out"));
  const exec = run ? execButton({ title: _t("Geração dos diagramas"), query: { stage: "draw_diagrams" } }) : null;
  if (!diagrams.length) {
    const action = canManage() ? h("div", { class: "row" }, drawDiagramsButton(pid, { label: _t("Gerar diagramas") }), failed ? h("span", { class: "small text-danger", text: _t("A última tentativa falhou.") }) : null, failed ? exec : null)
      : null;
    if (running) return card({}, tomWait([h("p", { text: _t("O Cap. Tom está gerando os diagramas.") }), exec], { size: "lg" }));
    return card({}, empty("diagram", _t("Nenhum diagrama ainda"), _t("O Cap. Tom desenha o sistema a partir do código e dos documentos."), action));
  }
  const tools = running ? h("span", { class: "row", role: "status", style: "gap:var(--space-1)" }, h("span", { class: "spinner", title: _t("O Cap. Tom está gerando os diagramas"), "aria-label": _t("Gerando os diagramas") }), exec)
    : canManage() ? h("span", { class: "row", style: "gap:0" }, failed ? h("span", { class: "chip chip-fail", title: _t("A última geração falhou"), text: _t("Falhou") }) : null, failed ? exec : null, drawDiagramsButton(pid))
    : null;
  return pickList("diagrams", diagrams.map((d) => ({ key: d.kind, label: DIAGRAM_KINDS[d.kind] || d.title || d.kind, ic: "diagram", diagram: d })), _t("Diagramas do projeto"),
    (x) => diagramView(pid, x.diagram, tools));
}
/** Asks Claude for the diagrams the person picks (the main ones come checked). Without a label, an icon button. */
function drawDiagramsButton(pid, { label } = {}) {
  const b = btn(label || "", async () => {
    const kinds = await pickDiagramKinds();
    if (!kinds) return;
    await act(b, async () => { await api("POST", `/api/projects/${pid}/diagrams/draw`, { kinds }); await refreshLifecycle(); }, _t("O Cap. Tom está gerando os diagramas."));
  }, label ? { variant: "primary", ic: "sparkle" } : { variant: "ghost", size: "sm", ic: "refresh", title: _t("Gerar diagramas"), ariaLabel: _t("Gerar diagramas") });
  return b;
}
/** Which kinds to draw, several at once; resolves to the list, or null when closed. */
function pickDiagramKinds() {
  let d = $("diagramKindsDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "diagramKindsDialog", "aria-labelledby": "diagramKindsTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: _t("Quais diagramas gerar?"), id: "diagramKindsTitle" });
  const picked = new Set(DIAGRAM_MAIN);
  return new Promise((resolve) => {
    let done = null;
    const go = btn(_t("Gerar"), () => { done = [...picked]; d.close(); }, { variant: "primary", ic: "sparkle" });
    const kinds = Object.keys(DIAGRAM_KINDS);
    // One button marks every kind, or clears them all once every kind is marked.
    const all = h("button", { type: "button", class: "btn btn-ghost", onclick: () => {
      if (picked.size === kinds.length) picked.clear(); else kinds.forEach((k) => picked.add(k));
      opts.forEach((o) => o.setAttribute("aria-checked", String(picked.has(o.dataset.kind)))); sync();
    } });
    const sync = () => {
      go.disabled = !picked.size;
      const every = picked.size === kinds.length;
      all.replaceChildren(icon(every ? "x" : "check"), every ? _t("Desmarcar todos") : _t("Marcar todos"));
    };
    const opts = kinds.map((k) => {
      const o = h("button", { type: "button", class: "option", role: "checkbox", "data-kind": k, "aria-checked": String(picked.has(k)), onclick: () => {
        if (picked.has(k)) picked.delete(k); else picked.add(k);
        o.setAttribute("aria-checked", String(picked.has(k))); sync();
      } }, h("span", { class: "opt-mark opt-mark-check", "aria-hidden": "true" }, icon("check", "icon-sm")),
        h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "opt-label", text: DIAGRAM_KINDS[k] }), h("span", { class: "opt-desc", text: DIAGRAM_HINTS[k] })));
      return o;
    });
    d.replaceChildren(head, h("div", { class: "dialog-body" }, h("div", { class: "options", role: "group", "aria-label": _t("Diagramas"), style: "grid-template-columns:repeat(auto-fill,minmax(260px,1fr))" }, ...opts)),
      h("div", { class: "dialog-actions" }, h("span", { class: "grow" }, all), btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), go));
    sync();
    d.addEventListener("close", () => resolve(done), { once: true });
    d.showModal(); x.focus();
  });
}
/** One document, rendered; kept between live re-renders while it is the same version (an edit in progress survives). */
function docView(pid, a) {
  // Drawn again once the project's items are known: only then short codes (AC-1, R3) become links.
  const key = `${pid}:${a.kind}:${a.version}:${projectItems() ? 1 : 0}`;
  if (state.docBox && state.docBox.dataset.key === key) return state.docBox;
  const body = h("div", { class: "file-body" }, h("div", { class: "file-md" }, skeleton(6)));
  const actions = h("div", { class: "row" });
  const box = h("section", { class: "file-view", "data-key": key, "aria-label": DOCS[a.kind] || a.kind },
    h("div", { class: "file-head" }, h("strong", { class: "grow", text: DOCS[a.kind] || a.kind }),
      a.version > 1 ? h("span", { class: "badge badge-muted", text: _t("versão {0}", a.version) }) : null, actions), body);
  state.docBox = box;
  (async () => {
    let d;
    try { d = await api("GET", `/api/projects/${pid}/artifacts/${a.kind}/${a.version}`); }
    catch (e) { state.docBox = null; body.replaceChildren(h("div", { class: "file-md" }, errorCard(e, () => renderProject(true)))); return; }
    const open = a.kind === "mockup" ? btn("", () => mockupDialog(pid), { variant: "ghost", size: "sm", ic: "monitor", title: _t("Ver o mockup"), ariaLabel: _t("Ver o mockup") }) : null;
    const show = () => { body.replaceChildren(h("div", { class: "file-md" }, mdView(d.content))); actions.replaceChildren(...[open, a.kind === "prd" ? decidedButton(pid) : null, edit].filter(Boolean)); };
    const edit = can("edit_specs") && a.kind !== "plan" && a.kind !== "mockup" ? btn("", () => {
      const ta = h("textarea", { class: "textarea mono", rows: 22, "aria-label": _t("Texto de {0}", DOCS[a.kind] || a.kind) }); ta.value = d.content;
      const save = btn(_t("Salvar nova versão"), () => act(save, async () => { await api("PUT", `/api/projects/${pid}/artifacts/${a.kind}`, { content: ta.value }); await refreshLifecycle(); }, _t("Documento salvo.")), { variant: "primary" });
      body.replaceChildren(h("div", { class: "stack", style: "padding:var(--space-3)" }, codeArea(ta, "doc.md"), h("div", { class: "btn-group" }, save, btn(_t("Cancelar"), show, { variant: "ghost" }))));
      actions.replaceChildren();
      ta.focus();
    }, { variant: "ghost", size: "sm", ic: "edit", title: _t("Editar"), ariaLabel: _t("Editar o documento") }) : null;
    show();
  })();
  return box;
}
/** One diagram in the draw.io viewer, with enlarge and download. */
function diagramView(pid, d, tools) {
  const key = `${pid}:${d.kind}:${d.version}`;
  if (state.diagramBox && state.diagramBox.dataset.key === key) { state.diagramBox.querySelector(".diagram-tools").replaceChildren(...(tools ? [tools] : [])); return state.diagramBox; }
  const box = h("section", { class: "file-view", "data-key": key, "aria-label": d.title },
    h("div", { class: "file-head" }, h("strong", { class: "grow", text: DIAGRAM_KINDS[d.kind] || d.title }),
      h("span", { class: "diagram-tools row", style: "gap:0" }, tools || null),
      btn("", () => diagramDialog(pid, d), { variant: "ghost", size: "sm", ic: "maximize", title: _t("Ampliar"), ariaLabel: _t("Ampliar o diagrama") }),
      iconLink(diagramUrl(pid, d, true), "download", _t("Baixar arquivo .drawio"))),
    drawioView(pid, d, { height: "calc(100vh - 260px)" }));
  state.diagramBox = box;
  return box;
}

// ── Tab: backlog ──
// The Backlog is a planning board: "Sem release" (issues waiting and tasks set aside),
// the release being built (a glimpse, locked) and the releases that have not started,
// each with its milestones. Items are dragged between them (or moved with "Mover para…",
// on phones and from the keyboard); dropping one on "Nova release" makes a release.
// Every release, published ones included, is one icon away (#/p/<id>/backlog/releases).
/** The history of requests (resolved and rejected), with the count still open; new ones come from "Novo pedido". */
function issuesLink(l) {
  const n = l && l.counts ? l.counts.openIssues : 0;
  const href = `#/p/${state.project.id}/issues`;
  if (!n) return iconLink(href, "bug", _t("Pedidos resolvidos e rejeitados"));
  const label = _t("Problemas relatados: {0} em aberto", n);
  return h("a", { class: "btn btn-ghost btn-sm", href, title: label, "aria-label": label }, icon("bug"), h("span", { class: "num", text: String(n) }));
}
function tabBacklog(l) {
  if (state.route.release != null || state.route.allReleases) return backlogList(l);
  return backlogBoard(l);
}
const ITEM_TYPE = { bug: ["bug", "Bug"], improvement: ["sparkle", _t("Melhoria")], instruction: ["mail", _t("Pedido ao Cap. Tom")], task: ["list", _t("Tarefa do plano")] };
function backlogBoard(l) {
  const pid = state.project.id;
  if (!state.planUi || state.planUi.pid !== pid) state.planUi = { pid, offset: 0 };
  const ui = state.planUi, bui = backlogUi(null);
  const d = tabData("backlog:plan", `/api/projects/${pid}/backlog/plan?offset=${ui.offset}`);
  const wait = tabDataState(d, 5);
  if (wait) return wait;
  const p = d.data;
  const manage = canManage() && l.project.engine !== "idle";
  const nothing = !p.pool.total && !p.current && !p.releases.length;
  // Search: the matching tasks of the whole backlog, in a table.
  const search = h("input", { class: "input", type: "search", value: bui.q, placeholder: _t("Buscar no backlog"), "aria-label": _t("Buscar no backlog") });
  const set = (q) => { Object.assign(bui, { q, status: "", cls: "", offset: 0 }); scheduleRender(); };
  const tools = h("div", { class: "row-between" },
    h("form", { role: "search", class: "toolbar", onsubmit: (e) => { e.preventDefault(); search.blur(); set(search.value.trim()); } }, search,
      bui.q ? btn("", () => set(""), { size: "sm", variant: "ghost", ic: "x", title: _t("Limpar busca"), ariaLabel: _t("Limpar busca") }) : null),
    h("div", { class: "row" },
      l.project.engine !== "idle" && canReport() ? btn("", () => newItemDialog(), { variant: "ghost", size: "sm", ic: "plus", title: _t("Novo pedido"), ariaLabel: _t("Novo pedido") }) : null,
      issuesLink(l),
      iconLink(`#/p/${pid}/backlog/releases`, "tag", _t("Todas as releases"))));
  if (bui.q) return [tools, ...[].concat(backlogSearch(l, bui))];
  if (nothing && !manage) return card({}, empty("list", _t("Ainda não há backlog"), _t("O plano vira releases, marcos e tarefas depois que o PRD e o design forem confirmados.")));

  const cols = [];
  // Sem release.
  const pool = h("div", { class: "pcol pcol-pool", "aria-label": _t("Sem release") },
    h("div", { class: "pcol-head" }, h("div", { class: "row-between" }, h("span", { class: "pcol-title", text: _t("Sem release") }), h("span", { class: "bcol-count num", text: String(p.pool.total) }))),
    ...p.pool.items.map((x) => planCard(x, p, { drag: manage && !x.waits, from: { pool: true } })),
    p.pool.total ? null : h("p", { class: "xs muted pcol-empty", text: _t("Nada esperando.") }),
    pager({ offset: p.pool.offset, limit: p.pool.limit, total: p.pool.total, label: _t("itens"), onpage: (o) => { ui.offset = o; scheduleRender(); } }));
  if (manage) dropZone(pool, { pool: true });
  cols.push(pool);
  if (p.ideas.length) cols.push(h("div", { class: "pcol", "aria-label": _t("Ideias em prova") },
    h("div", { class: "pcol-head" }, h("div", { class: "row-between" }, h("span", { class: "pcol-title", text: _t("Ideias em prova") }), h("span", { class: "bcol-count num", text: String(p.ideas.length) }))),
    ...p.ideas.map((x) => h("button", { type: "button", class: "pcard pcard-idea", onclick: () => ideaDialog(pid, x.id) }, h("span", { class: "pcard-title", text: x.title }),
      h("span", { class: "pcard-meta" }, x.state === "drawing" ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon(x.state === "failed" ? "alert" : "monitor"),
        h("span", { text: x.state === "drawing" ? _t("Desenhando…") : x.state === "failed" ? _t("O desenho falhou.") : _t("Protótipo, versão {0}", x.version) }))))));
  // The release being built: a glimpse, locked.
  if (p.current) {
    const c = p.current, pct = c.tasks ? Math.round((c.done / c.tasks) * 100) : 0;
    cols.push(h("div", { class: "pcol pcol-locked", "aria-label": `Release ${c.seq}, ${REL[c.status] || c.status}` },
      h("div", { class: "pcol-head" },
        h("span", { class: "eyebrow", text: `Release ${c.seq} · ${c.kind === "hotfix" ? "hotfix" : REL[c.status] || c.status}` }),
        h("div", { class: "row-between" }, h("a", { class: "pcol-title", href: `#/p/${pid}/backlog/${c.seq}`, title: c.title, text: c.title }),
          h("span", { class: "bcol-count num", text: `${c.done} de ${c.tasks}` })),
        h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": _t("Progresso da release {0}", c.seq) }, h("span", { style: `width:${pct}%` }))),
      c.milestone ? h("div", { class: "ms" }, h("div", { class: "ms-head" }, h("span", { text: `${c.milestone.label} · ${c.milestone.title}`, title: c.milestone.title })),
        ...c.milestone.items.map((x) => planCard(x, p, { drag: false }))) : null,
      h("p", { class: "lockline" }, icon("lock", "icon-sm"), h("span", { text: _t("Em construção: para pedir algo, abra uma issue.") }))));
  }
  // The first one with something in it is the one being planned.
  const next = p.canStart ? p.releases.find((r) => !r.starting && r.milestones.some((m) => m.items.length)) : null;
  for (const r of p.releases) cols.push(plannedColumn(r, p, manage && !r.starting, r === next));
  if (p.releasesTotal > p.releases.length) {
    cols.push(h("div", { class: "pcol pcol-more" }, h("a", { class: "small", href: `#/p/${pid}/backlog/releases`, text: _t("e mais {0} release(s)", p.releasesTotal - p.releases.length) })));
  }
  if (manage) {
    const fresh = h("div", { class: "pcol pcol-new" }, h("div", { class: "stack-sm", style: "justify-items:center;align-items:center" }, icon("plus"), h("strong", { text: _t("Nova release") }), h("span", { class: "xs", text: _t("Solte um item aqui") })));
    dropZone(fresh, { newRelease: true });
    cols.push(fresh);
  }
  return [tools, h("div", { class: "relplan" }, ...cols)];
}
/** A release that has not started: its milestones as drop zones, "A organizar" first. */
function plannedColumn(r, p, manage, next) {
  const pid = state.project.id;
  const loose = r.milestones.find((m) => m.loose);
  const acts = h("span", { class: "row", style: "gap:0" });
  if (r.organizing) acts.append(h("span", { class: "spinner", role: "status", title: _t("O Cap. Tom está organizando os itens em marcos"), "aria-label": _t("Organizando") }));
  else if (manage && loose && loose.items.length) {
    acts.append(btn("", (e) => act(e.currentTarget, async () => { await api("POST", `/api/projects/${pid}/backlog/releases/${r.seq}/organize`); invalidateTabData(); }, _t("O Cap. Tom está organizando os itens em marcos.")),
      { size: "sm", variant: "ghost", ic: "sparkle", title: _t("Organizar em marcos com o Cap. Tom"), ariaLabel: _t("Organizar a release {0} com o Cap. Tom", r.seq) }));
  }
  if (manage) {
    acts.append(btn("", async () => {
      const n = r.milestones.reduce((k, m) => k + m.items.length, 0);
      if (!(await confirmDialog({ title: _t("Remover a release {0}?", r.seq), text: n ? _t("Os {0} itens dela voltam para Sem release.", n) : _t("Ela está vazia."), ok: _t("Remover") }))) return;
      await act(null, async () => { await api("DELETE", `/api/projects/${pid}/backlog/releases/${r.seq}`); invalidateTabData(); scheduleRender(); }, _t("Release {0} removida.", r.seq));
    }, { size: "sm", variant: "ghost", ic: "trash", title: _t("Remover a release"), ariaLabel: _t("Remover a release {0}", r.seq) }));
  }
  const title = manage
    ? h("button", { type: "button", class: "pcol-title pcol-rename", title: _t("Renomear"), "aria-label": _t("Renomear a release {0}: {1}", r.seq, r.title), text: r.title, onclick: () => renameRelease(r) })
    : h("span", { class: "pcol-title", text: r.title });
  const sections = r.milestones.map((m) => {
    const sec = h("div", { class: `ms${m.loose ? " ms-loose" : ""}` },
      h("div", { class: "ms-head" }, h("span", { text: m.loose ? _t("A organizar") : `M${r.seq}.${m.seq} · ${m.title}`, title: m.loose ? null : m.title }), h("span", { class: "num", text: String(m.items.length) })),
      ...m.items.map((x) => planCard(x, p, { drag: manage, from: { release: r.seq, milestone: m.loose ? null : m.seq } })));
    if (manage) dropZone(sec, m.loose ? { release: r.seq } : { release: r.seq, milestone: m.seq });
    return sec;
  });
  const col = h("div", { class: "pcol", "aria-label": `Release ${r.seq}: ${r.title}` },
    h("div", { class: "pcol-head" }, h("span", { class: "eyebrow", text: `Release ${r.seq}${r.kind === "maintenance" ? _t(" · manutenção") : ""}${r.starting ? _t(" · começando") : next ? _t(" · em planejamento") : ""}` }), h("div", { class: "row-between" }, title, acts),
      next && manage ? btn(_t("Começar a release"), () => startReleaseDialog(), { variant: "primary", ic: "play" }) : null),
    ...sections, sections.length ? null : h("p", { class: "xs muted pcol-empty", text: _t("Solte itens aqui.") }));
  if (manage) dropZone(col, { release: r.seq });
  return col;
}
/** An item: title, what it is, its key and size. It opens its details; items that move have "Mover para…". */
function planCard(x, p, { drag, from }) {
  const [ic, label] = ITEM_TYPE[x.type] || ITEM_TYPE.task;
  const open = () => openRef(x.task || x.key);
  const el = h("div", { class: `pcard${x.status === "done" || x.status === "skipped" ? " pcard-done" : ""}${drag ? " pcard-drag" : ""}`, draggable: drag ? "true" : null,
      tabindex: "0", role: "button", "aria-label": `${x.key}: ${x.title}`,
      onclick: open, onkeydown: (e) => { if (e.target === el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); open(); } } },
    h("span", { class: "pcard-title", text: x.title }),
    h("span", { class: "pcard-meta" }, h("span", { class: `pcard-type pcard-${x.type}`, title: label }, icon(ic)), h("span", { class: "visually-hidden", text: label }),
      h("span", { class: "mono", text: x.key }), x.estimate ? h("span", { text: `· ${x.estimate}` }) : null,
      x.images ? h("span", { title: _t("Com imagens") }, icon("image")) : null, x.prototype ? h("span", { title: _t("Com protótipo") }, icon("monitor")) : null, waitsMark(x.waits)));
  if (drag) {
    const more = btn("", (e) => { e.stopPropagation(); moveDialog(x, p, from); }, { size: "sm", variant: "ghost", ic: "more", title: _t("Mover para…"), ariaLabel: _t("Mover {0} para…", x.key) });
    more.classList.add("pcard-more");
    el.append(more);
    el.addEventListener("dragstart", (e) => { state.dragKey = x.key; e.dataTransfer.setData("text/plain", x.key); e.dataTransfer.effectAllowed = "move"; el.classList.add("pcard-dragging"); });
    el.addEventListener("dragend", () => { state.dragKey = null; el.classList.remove("pcard-dragging"); document.querySelectorAll(".drop-over").forEach((z) => z.classList.remove("drop-over")); });
  }
  return el;
}
/** Where a dragged item may land; a milestone inside a release takes the drop before the release. */
function dropZone(el, to) {
  el.addEventListener("dragover", (e) => {
    if (!state.dragKey) return;
    e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "move";
    document.querySelectorAll(".drop-over").forEach((z) => { if (z !== el) z.classList.remove("drop-over"); });
    el.classList.add("drop-over");
  });
  el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("drop-over"); });
  el.addEventListener("drop", (e) => {
    e.preventDefault(); e.stopPropagation(); el.classList.remove("drop-over");
    const key = state.dragKey || e.dataTransfer.getData("text/plain");
    state.dragKey = null;
    if (key) moveItem(key, to);
  });
}
async function moveItem(key, to) {
  const pid = state.project.id;
  try {
    const r = await api("POST", `/api/projects/${pid}/backlog/move`, { key, to });
    invalidateTabData(); scheduleRender();
    if (to.newRelease) renameRelease({ seq: r.release, title: _t("Nova release") });
  } catch (e) { fail(e); }
}
/** "Mover para…": the same moves as dragging, for phones and the keyboard; issues can also become a hotfix or be rejected. */
function moveDialog(x, p, from) {
  let d = $("moveDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "moveDialog", "aria-labelledby": "moveDialogTitle" }); document.body.append(d); }
  const here = (to) => (to.pool && from.pool) || (!to.pool && !to.newRelease && from.release === to.release && (to.milestone ?? null) === (from.milestone ?? null));
  const opt = (text, to, sub) => h("button", { type: "button", class: `move-opt${sub ? " move-sub" : ""}${here(to) ? " move-here" : ""}`, "aria-current": here(to) ? "true" : null,
      onclick: () => { d.close(); if (!here(to)) moveItem(x.key, to); } },
    to.newRelease ? icon("plus", "icon-sm") : null, h("span", { text }), here(to) ? icon("check", "icon-sm") : null);
  const opts = [opt(_t("Sem release"), { pool: true })];
  for (const r of p.releases) {
    opts.push(opt(`R${r.seq} · ${r.title}`, { release: r.seq }));
    for (const m of r.milestones) if (!m.loose) opts.push(opt(`M${r.seq}.${m.seq} · ${m.title}`, { release: r.seq, milestone: m.seq }, true));
  }
  opts.push(opt(_t("Nova release"), { newRelease: true }));
  // An issue still waiting (no task yet): the product owner may send it as a hotfix or reject it.
  const issue = x.issueId && !x.task;
  const pid = state.project.id;
  const patch = (body, msg) => act(null, async () => { await api("PATCH", `/api/projects/${pid}/issues/${x.issueId}`, body); d.close(); await refreshLifecycle(); invalidateTabData(); }, msg);
  const { x: close, head } = dialogHead(d, { eyebrow: x.key, title: _t("Mover para"), id: "moveDialogTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body" }, h("div", { class: "move-list" }, ...opts)),
    issue ? h("div", { class: "dialog-actions" },
      btn(_t("Rejeitar"), async () => { if (await confirmDialog({ title: _t("Rejeitar {0}?", x.key), text: _t("A issue sai do backlog e não entra em nenhuma release."), ok: _t("Rejeitar issue") })) patch({ reject: true }, _t("{0} rejeitada.", x.key)); }, { variant: "ghost" }),
      btn(_t("Hotfix agora"), () => patch({ class: "expedite" }, _t("{0} virou hotfix.", x.key)), { variant: "secondary", ic: "alert" })) : null);
  d.showModal(); close.focus();
}
/** Names a release that has not started (a new one opens this right away). */
function renameRelease(r) {
  let d = $("renameDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "renameDialog", "aria-labelledby": "renameDialogTitle" }); document.body.append(d); }
  const pid = state.project.id;
  const input = h("input", { class: "input", value: r.title, required: true, maxlength: 200 });
  const ok = btn(_t("Salvar"), null, { variant: "primary", type: "submit" });
  const { head } = dialogHead(d, { eyebrow: `Release ${r.seq}`, title: _t("Nome da release"), id: "renameDialogTitle" });
  d.replaceChildren(h("form", { onsubmit: async (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title || title === r.title) { d.close(); return; }
    if (await act(ok, async () => { await api("PATCH", `/api/projects/${pid}/backlog/releases/${r.seq}`, { title }); invalidateTabData(); scheduleRender(); })) d.close();
  } }, head, h("div", { class: "dialog-body" }, field(_t("Nome"), input)), h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), ok)));
  d.showModal(); input.select();
}

const ISSUE_KINDS = [["improvement", _t("Melhoria")], ["bug", "Bug"], ["change", _t("Mudança de escopo")]];
const CHANGE_HINT = _t("Refaz os requisitos e o plano antes de construir.");
/**
 * "Novo pedido": a bug, an improvement or a scope change, from anywhere in the project.
 * Never filed as typed: the Pilot interviews the person first (questions with options from the
 * project, one suggested), then writes the card, which the person reviews before creating it.
 */
function newItemDialog({ text = "", kind = "", idea = null } = {}) {
  let d = $("newItemDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "newItemDialog", "aria-labelledby": "newItemDialogTitle" }); document.body.append(d); }
  const pid = state.project.id;
  const s = { text: idea ? idea.text : text, kind: (idea && idea.kind) || kind, answers: [], suggested: 0, round: 0, questions: null, draft: null, met: undefined, requirements: null, images: [] };
  /** What the person showed: the idea already has its pictures. */
  const shown = () => idea ? { ideaId: idea.id } : { images: s.images };
  const frame = (title, body, actions, eyebrow) => {
    const { head } = dialogHead(d, { title, eyebrow, id: "newItemDialogTitle" });
    return [head, h("div", { class: "dialog-body stack" }, ...[].concat(body)), h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), ...[].concat(actions))];
  };
  const asForm = (onsubmit, kids) => h("form", { onsubmit: (e) => { e.preventDefault(); onsubmit(); } }, ...kids);
  const next = async () => {
    const writing = s.round >= 1;
    d.replaceChildren(...frame(_t("Novo pedido"), tomWait(h("p", { text: writing ? _t("O Cap. Tom está analisando suas respostas…") : _t("O Cap. Tom está preparando as perguntas…") }),
      { mood: writing ? "tom-working" : "tom-thinking", size: "lg" }), []));
    try {
      const r = await api("POST", `/api/projects/${pid}/issues/interview`, { text: s.text, answers: s.answers, round: s.round, met: s.met, language: LANG, ...shown(), ...(s.kind ? { kind: s.kind } : {}) });
      if (!d.open) return;
      if (r.questions) { s.round++; s.questions = r.questions; s.met = r.met; showQuestions(); }
      else { s.draft = r.draft; s.requirements = r.requirements; showDraft(); }
    } catch (e) {
      if (!d.open) return;
      d.replaceChildren(...frame(_t("Novo pedido"), errorCard(e, () => next()), []));
    }
  };
  const describe = () => {
    const text = h("textarea", { class: "textarea", rows: 6, required: true, minlength: 10, maxlength: 5000, placeholder: _t("Ex.: quero filtrar a busca por faixa de preço") });
    text.value = s.text;
    const pics = imagePicker(pid, s.images, d);
    const proof = btn(_t("Provar com um protótipo"), () => {
      if (pics.busy() || !text.form.reportValidity()) return;
      return act(proof, async () => {
        const r = await api("POST", `/api/projects/${pid}/ideas`, { text: text.value.trim(), images: s.images, ...(kind ? { kind } : {}) });
        d.close();
        invalidateTabData(); scheduleRender();
        void ideaDialog(pid, r.id);
      });
    }, { variant: "secondary", ic: "monitor" });
    // The type: the person may pick it now; left on "Cap. Tom decide", the interview proposes one.
    let kind = s.kind;
    const kindHint = h("span", { class: "hint" });
    const kinds = [["", _t("Cap. Tom decide")], ...ISSUE_KINDS];
    const seg = h("div", { class: "segmented", role: "group", "aria-label": _t("Tipo") },
      ...kinds.map(([v, t]) => h("button", { type: "button", class: "seg-btn seg-text", "data-kind": v, onclick: () => { kind = v; syncKind(); } }, t)));
    const syncKind = () => {
      for (const b of seg.children) b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
      kindHint.textContent = kind === "change" ? CHANGE_HINT : "";
    };
    syncKind();
    const ok = btn(_t("Continuar"), null, { variant: "primary", type: "submit", ic: "chevron-right" });
    // Seeing it first: the Cap. Tom draws a prototype, and only then the person decides whether it is worth asking for.
    const form = asForm(() => { if (pics.busy()) return; s.text = text.value.trim(); s.kind = kind; s.answers = []; s.suggested = 0; s.round = 0; s.met = undefined; next(); },
      frame(_t("Novo pedido"), [h("div", { class: "field" }, h("span", { class: "label", text: _t("Tipo") }), seg, kindHint), field(_t("O que você quer?"), text), pics.el], [proof, ok]));
    d.replaceChildren(form);
    text.focus();
  };
  const showQuestions = () => {
    const key = `intake:${pid}:${s.round}`;
    askDrafts.delete(key);
    const { head } = dialogHead(d, { title: s.met ? _t("Falta combinar") : _t("Algumas perguntas"), id: "newItemDialogTitle" });
    const body = h("div", { class: "dialog-body stack" }), foot = h("div", { class: "dialog-actions decision-foot" });
    d.replaceChildren(head, body, foot);
    askFlow({ key, body, foot, submitLabel: _t("Continuar"),
      questions: s.questions.map((q) => ({ ...q, multiSelect: q.multi, full: true })),
      submit: (_b, list) => {
        askDrafts.delete(key);
        s.suggested += list.filter(({ answer }, i) => { const o = s.questions[i].options[s.questions[i].recommended]; return o && (answer === o.label || answer.startsWith(`${o.label} (`)); }).length;
        s.answers.push(...list.map(({ question, answer }, i) => ({ question, answer, area: s.questions[i].area })));
        next();
      } });
  };
  const showDraft = () => {
    const x = s.draft;
    const title = h("input", { class: "input", required: true, minlength: 3, maxlength: 300, value: x.title });
    const kind = h("select", { class: "select" }, ...ISSUE_KINDS.map(([v, t]) => h("option", { value: v, text: t, selected: x.kind === v })));
    const sev = h("select", { class: "select" }, h("option", { value: "", text: _t("Não sei") }), ...Object.entries(SEVERITY).map(([v, t]) => h("option", { value: v, text: t[0].toUpperCase() + t.slice(1), selected: x.severity === v })));
    const sevField = field(_t("Gravidade"), sev, _t("Crítica ou alta vira hotfix."));
    const kindField = field(_t("Tipo"), kind, " ");
    const showSev = () => { sevField.style.display = kind.value === "bug" ? "" : "none"; kindField.querySelector(".hint").textContent = kind.value === "change" ? CHANGE_HINT : ""; };
    kind.addEventListener("change", showSev); showSev();
    const desc = h("textarea", { class: "textarea mono", rows: 16, required: true });
    desc.value = x.description;
    const view = h("div", { class: "prose md intake-draft" }, mdBlocks(x.description));
    const editor = h("div", { style: "display:none" }, desc);
    const edit = btn("", () => {
      const editing = editor.style.display === "none";
      if (!editing) view.replaceChildren(mdBlocks(desc.value));
      editor.style.display = editing ? "" : "none"; view.style.display = editing ? "none" : "";
      edit.setAttribute("aria-pressed", String(editing));
      if (editing) desc.focus();
    }, { variant: "ghost", size: "sm", ic: "edit", title: _t("Editar a descrição"), ariaLabel: _t("Editar a descrição") });
    edit.setAttribute("aria-pressed", "false");
    const ok = btn(_t("Criar pedido"), null, { variant: "primary", type: "submit", ic: "check" });
    d.replaceChildren(asForm(async () => {
      let i = null;
      const planned = state.lifecycle && state.lifecycle.awaitingStart;
      const done = await act(ok, async () => {
        i = await api("POST", `/api/projects/${pid}/issues`, { title: title.value, description: desc.value, kind: kind.value, requirements: s.requirements, ...shown(), ...(s.answers.length ? { asked: { n: s.answers.length, suggested: s.suggested } } : {}), ...(kind.value === "bug" && sev.value ? { severity: sev.value } : {}) });
      });
      if (!done) return;
      d.close();
      toast(i.class === "expedite" ? _t("{0} virou hotfix.", i.key) : i.class === "change" ? _t("{0} espera o planejamento.", i.key) : i.status === "scheduled" && planned ? _t("{0} entrou na release {1}.", i.key, planned.seq) : _t("{0} está no Backlog, em Sem release.", i.key));
      await refreshLifecycle(); invalidateTabData(); scheduleRender();
    }, frame(_t("Confira o pedido"), [field(_t("Título"), title), h("div", { class: "form-grid" }, kindField, sevField),
      h("div", { class: "stack-sm" }, h("div", { class: "row-between" }, h("span", { class: "label", text: _t("Descrição") }), edit), view, editor)], ok)));
  };
  // An idea already said what it is: the interview starts right away.
  if (idea) void next(); else describe();
  if (!d.open) d.showModal();
}
/** What the model takes in from a picture; anything larger is only slower to send. */
const IMAGE_EDGE = 1568, MAX_IMAGES = 6;
async function shrinkImage(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, IMAGE_EDGE / Math.max(bmp.width, bmp.height));
  const c = h("canvas", { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) });
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  // A browser that does not write WebP gives a PNG instead.
  return c.toDataURL("image/webp", 0.9).split(",")[1];
}
/** Pictures of a request: pasted anywhere in the dialog, dropped or chosen. `ids` is kept up to date with the ones sent. */
function imagePicker(pid, ids, d) {
  const tiles = h("div", { class: "pics" });
  let sending = 0;
  const input = h("input", { type: "file", accept: "image/*", multiple: true, class: "visually-hidden", onchange: () => { add(input.files); input.value = ""; } });
  const more = h("label", { class: "pic-add" }, icon("image"), h("span", { text: _t("Cole ou escolha") }), input);
  const draw = () => {
    tiles.replaceChildren(...ids.map((id, i) => h("div", { class: "pic" }, h("img", { src: `/api/projects/${pid}/images/${id}`, alt: _t("Imagem {0}", i + 1) }),
      btn("", () => { ids.splice(ids.indexOf(id), 1); draw(); }, { variant: "ghost", size: "sm", ic: "x", title: _t("Remover"), ariaLabel: _t("Remover a imagem {0}", i + 1) }))),
      ...(sending ? [h("div", { class: "pic pic-wait" }, h("span", { class: "spinner", role: "status", "aria-label": _t("Enviando a imagem") }))] : []),
      ...(ids.length + sending < MAX_IMAGES ? [more] : []));
  };
  async function add(files) {
    const list = [...files].filter((f) => f.type.startsWith("image/"));
    const room = MAX_IMAGES - ids.length - sending;
    if (list.length > room) toast(_t("Cada pedido leva até {0} imagens.", MAX_IMAGES), "error");
    for (const f of list.slice(0, Math.max(0, room))) {
      sending++; draw();
      try { ids.push((await api("POST", `/api/projects/${pid}/images`, { data: await shrinkImage(f) })).id); }
      catch (e) { if (e instanceof DOMException) toast(_t("Não foi possível abrir esta imagem."), "error"); else fail(e); }
      sending--; draw();
    }
  }
  const el = h("div", { class: "field" }, h("span", { class: "label", text: _t("Imagens") }), tiles);
  // The dialog stays in the page: only the picker on screen answers.
  const live = () => el.isConnected && d.open;
  const paste = (e) => { if (live() && e.clipboardData && [...e.clipboardData.files].some((f) => f.type.startsWith("image/"))) { e.preventDefault(); void add(e.clipboardData.files); } };
  const over = (e) => { if (live() && e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { e.preventDefault(); el.classList.toggle("is-over", e.type === "dragover"); if (e.type === "drop") void add(e.dataTransfer.files); } };
  const events = [["paste", paste], ["dragover", over], ["dragleave", over], ["drop", over]];
  for (const [t, f] of events) d.addEventListener(t, f);
  d.addEventListener("close", () => { for (const [t, f] of events) d.removeEventListener(t, f); }, { once: true });
  draw();
  return { el, busy: () => { if (sending) toast(_t("Espere a imagem terminar de enviar.")); return sending > 0; } };
}

// ── Every release (#/p/<id>/backlog/releases, #/p/<id>/backlog/<seq>) ──
// Large projects: one line per release. The release being worked on opens with its current and
// next milestones; any other release or milestone opens on demand. Lists go ten releases at a time.
const RELEASES_PAGE = 10;
function backlogUi(current) {
  const pid = state.project.id;
  if (!state.backlogUi || state.backlogUi.pid !== pid) state.backlogUi = { pid, open: new Set(current != null ? [current] : []), ms: new Map(), page: { next: 0, done: 0 }, q: "", status: "", cls: "", offset: 0 };
  return state.backlogUi;
}
function backlogList(l) {
  const pid = state.project.id;
  const b = tabData("backlog", `/api/projects/${pid}/backlog`);
  const wait = tabDataState(b, 5);
  if (wait) return wait;
  const { releases, current } = b.data;
  if (!releases.length) return card({}, empty("list", _t("Ainda não há backlog"), _t("O plano vira releases, marcos e tarefas depois que o PRD e o design forem confirmados.")));
  const ui = backlogUi(current);
  // Going to a release's address (the picker, a task's "where" link) leaves the search.
  if (state.route.release !== ui.release) { ui.release = state.route.release; if (ui.release != null) Object.assign(ui, { q: "", status: "", cls: "", offset: 0 }); }
  // One way back: to all the releases from one of them, to the Backlog from the list.
  const out = [h("div", { class: "row" }, state.route.release != null ? iconLink(`#/p/${pid}/backlog/releases`, "chevron-left", _t("Todas as releases")) : iconLink(`#/p/${pid}/backlog`, "chevron-left", _t("Voltar ao Backlog"))), backlogTools(releases, ui)];
  // A search or a filter shows the matching tasks of the whole backlog instead of the releases.
  if (ui.q || ui.status || ui.cls) return out.concat(backlogSearch(l, ui));
  // #/p/<id>/backlog/<seq>: that release alone, open.
  const only = state.route.release != null ? releases.find((r) => r.seq === state.route.release) : null;
  if (state.route.release != null) {
    if (!only) return out.concat(card({}, empty("list", _t("Não há release {0}", state.route.release), null)));
    ui.open.add(only.seq);
    return out.concat(releaseBlock(l, only, ui, true));
  }
  const cur = releases.find((r) => r.seq === current);
  if (cur) out.push(releaseBlock(l, cur, ui, true));
  const group = (title, list, key) => {
    if (!list.length) return;
    const from = Math.min(ui.page[key], Math.floor((list.length - 1) / RELEASES_PAGE) * RELEASES_PAGE);
    const page = list.slice(from, from + RELEASES_PAGE);
    out.push(h("div", { class: "stack" }, h("div", { class: "row-between" }, h("h2", { class: "h-section", text: title }),
        pager({ offset: from, limit: RELEASES_PAGE, total: list.length, label: "releases", onpage: (o) => { ui.page[key] = o; scheduleRender(); } })),
      ...page.map((r) => releaseBlock(l, r, ui, false))));
  };
  // Next ones in the order they will be built; published ones newest first.
  group(_t("Próximas releases"), releases.filter((r) => r.seq !== current && r.status !== "released"), "next");
  group(_t("Releases publicadas"), releases.filter((r) => r.seq !== current && r.status === "released").reverse(), "done");
  return out;
}
const TASK_FILTERS = [["", _t("Todos os estados")], ["blocked", _t("Bloqueadas")], ["doing", _t("Fazendo")], ["review", _t("Em revisão")], ["todo", _t("A fazer")], ["done", _t("Feitas")], ["skipped", _t("Puladas")]];
/** Search and filters over every task, and a jump to any release by number or name. */
function backlogTools(releases, ui) {
  const pid = state.project.id;
  const set = (patch) => { Object.assign(ui, patch, { offset: 0 }); scheduleRender(); };
  const search = h("input", { class: "input", type: "search", value: ui.q, placeholder: _t("Chave ou título da tarefa"), "aria-label": _t("Buscar tarefas") });
  const searchForm = h("form", { role: "search", onsubmit: (e) => { e.preventDefault(); search.blur(); set({ q: search.value.trim() }); } }, search,
    ui.q ? btn("", () => set({ q: "" }), { size: "sm", variant: "ghost", ic: "x", title: _t("Limpar busca"), ariaLabel: _t("Limpar busca") }) : null);
  const status = h("select", { class: "select", "aria-label": _t("Estado das tarefas"), onchange: () => set({ status: status.value }) },
    ...TASK_FILTERS.map(([v, t]) => h("option", { value: v, text: t, selected: ui.status === v })));
  const cls = h("select", { class: "select", "aria-label": _t("Classe das tarefas"), onchange: () => set({ cls: cls.value }) },
    h("option", { value: "", text: _t("Todas as classes") }), ...Object.entries(CLASS).map(([v, t]) => h("option", { value: v, text: t, selected: ui.cls === v })));
  // Jump to a release: the list suggests "37 · title"; a bare number works too.
  const listId = `rel-${pid}`;
  const go = h("input", { class: "input", list: listId, placeholder: "Ir para a release…", "aria-label": "Ir para a release", style: "max-width:16rem" });
  const jump = (e) => {
    e.preventDefault();
    const v = go.value.trim(), n = Number((v.match(/^R?(\d+)/i) || [])[1]);
    const hit = releases.find((r) => r.seq === n) || releases.find((r) => r.title.toLowerCase().includes(v.toLowerCase()));
    if (!v || !hit) { toast(_t("Release não encontrada.")); return; }
    go.value = ""; location.hash = `#/p/${pid}/backlog/${hit.seq}`;
  };
  go.addEventListener("change", (e) => { if (/^\d+ · /.test(go.value)) jump(e); });
  return h("div", { class: "row-between" },
    h("div", { class: "toolbar" }, searchForm, status, cls),
    h("form", { class: "toolbar", onsubmit: jump }, go, h("datalist", { id: listId }, ...releases.slice().reverse().map((r) => h("option", { value: `${r.seq} · ${r.title}` })))));
}
/** The tasks of the whole backlog that match the search, a page at a time. */
function backlogSearch(l, ui) {
  const pid = state.project.id;
  const qs = new URLSearchParams({ offset: String(ui.offset || 0), ...(ui.q ? { q: ui.q } : {}), ...(ui.status ? { status: ui.status } : {}), ...(ui.cls ? { class: ui.cls } : {}) });
  const d = tabData("backlog:search", `/api/projects/${pid}/backlog/tasks?${qs}`);
  const wait = tabDataState(d);
  if (wait) return wait;
  const r = d.data;
  if (!r.items.length) return card({}, empty("list", _t("Nenhuma tarefa encontrada"), ui.q ? _t("Tente outra chave ou palavra do título.") : null));
  return card({ class: "card-flush" }, taskTable(l, r.items, { where: true }),
    pager({ offset: r.offset, limit: r.limit, total: r.total, label: _t("tarefas"), onpage: (o) => { ui.offset = o; scheduleRender(); } }));
}
/** A release: a one-line summary that opens into its milestones and tasks. */
function releaseBlock(l, r, ui, isCurrent) {
  const pid = state.project.id;
  const open = ui.open.has(r.seq);
  const toggle = () => { if (open) ui.open.delete(r.seq); else ui.open.add(r.seq); scheduleRender(); };
  const pct = r.tasks ? Math.round((r.done / r.tasks) * 100) : 0;
  const head = h("div", { class: "row-between" },
    h("div", { class: "stack-sm", style: "gap:var(--space-1)" },
      h("span", { class: "eyebrow", text: `Release ${r.seq}${r.kind === "hotfix" ? " · hotfix" : r.kind === "maintenance" ? _t(" · manutenção") : ""}` }),
      h(isCurrent ? "h2" : "h3", { text: r.title })),
    h("div", { class: "row" }, badge(r.status, REL[r.status] || r.status), r.version ? h("span", { class: "badge badge-muted mono", text: r.tag || "v" + r.version }) : null,
      h("span", { class: "xs muted num", text: _t("{0} de {1} tarefas", r.done, r.tasks) }),
      r.status !== "planned" ? btn("", () => releaseChanges(r), { size: "sm", variant: "ghost", ic: "branch", title: _t("Ver mudanças"), ariaLabel: _t("Ver mudanças da release {0}", r.seq) }) : null,
      !["planned", "building"].includes(r.status) ? execButton({ title: `R${r.seq} ${r.title}`, query: { release: r.id } }) : null,
      btn("", toggle, { size: "sm", variant: "ghost", ic: open ? "chevron-down" : "chevron-right", title: open ? _t("Recolher") : _t("Abrir"), ariaLabel: `${open ? _t("Recolher") : _t("Abrir")} release ${r.seq}` })));
  const bar = h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": _t("Progresso da release {0}", r.seq) }, h("span", { style: `width:${pct}%` }));
  if (!open) {
    // Closed: one compact line (name, state, progress) that opens on click of the chevron.
    const line = h("div", { class: "row-between" },
      h("div", { class: "row", style: "gap:var(--space-2);min-width:0" }, h("span", { class: "badge badge-muted mono", text: `R${r.seq}` }),
        r.kind !== "normal" ? h("span", { class: `badge ${r.kind === "hotfix" ? "badge-danger" : "badge-muted"}`, text: r.kind === "hotfix" ? "hotfix" : _t("manutenção") }) : null,
        h("strong", { class: "truncate", text: r.title })),
      head.lastElementChild);
    return card({ class: "release-line" }, line, r.done ? bar : null);
  }
  const d = tabData(`backlog:R${r.seq}`, `/api/projects/${pid}/backlog/releases/${r.seq}`);
  const bits = [head];
  if (r.goal) bits.push(h("p", { class: "muted prose small", text: r.goal }));
  if (r.pr) bits.push(h("div", { class: "row small" }, icon("branch", "icon-sm"), safeLink(r.pr.url, _t("PR #{0} no GitHub", r.pr.number))));
  if (r.deploy) bits.push(h("p", { class: "small", text: r.deploy.skipped ? _t("Sem deploy neste agente.") : r.deploy.deployed ? _t("Deploy no ar.") : r.deploy.rolledBack ? _t("Deploy falhou e foi revertido.") : _t("Deploy falhou.") }));
  const told = d.data && d.data.release.delivery;
  if (told) bits.push(h("p", { class: "prose" }, h("strong", { text: told.headline })));
  if (told && told.shots.length) bits.push(h("div", {}, btn(_t("Ver antes e depois"), () => shotsDialog(pid, told.shots), { ic: "eye" })));
  if (d.data && d.data.release.review) bits.push(disclosure(_t("Revisão da release"), h("div", { class: "summary md-box" }, mdView(d.data.release.review))));
  const wait = tabDataState(d, 4);
  return h("div", { class: "stack" }, h("div", { class: "stack-sm" }, ...bits),
    ...(wait ? [wait] : d.data.milestones.map((m) => milestoneBlock(l, r, m, ui))));
}
/** A milestone: its task table when it is being worked on or opened, else one line. */
function milestoneBlock(l, r, m, ui) {
  const pid = state.project.id, key = `${r.seq}:${m.seq}`;
  // Open by default: the milestones the server sent tasks for (the current one and the next).
  const open = ui.ms.has(key) ? ui.ms.get(key) : !!m.items;
  const toggle = () => { ui.ms.set(key, !open); scheduleRender(); };
  const pct = m.tasks ? Math.round((m.done / m.tasks) * 100) : 0;
  const title = `${m.label || `M${r.seq}.${m.seq}`} · ${m.title}`;
  const right = h("div", { class: "row" }, badge(m.status, MS[m.status] || m.status),
    m.fixRound ? h("span", { class: "badge badge-warning", text: corrected(m.fixRound) }) : null,
    m.forced ? h("span", { class: "badge badge-warning", text: _t("aceito sem passar") }) : null,
    m.status === "closed" ? btn("", () => logbookDialog(r.seq, m.seq), { size: "sm", variant: "ghost", ic: "file", title: _t("Diário de bordo"), ariaLabel: _t("Diário de bordo de {0}", title) }) : null,
    m.gate ? (m.gate.passed ? h("span", { class: "badge badge-success num", title: _t("Nota {0} de {1} necessários", m.gate.overall, m.gate.cutoff) }, icon("check", "icon-sm"), _t("testado · nota {0}", m.gate.overall))
      : h("span", { class: "badge badge-danger num", title: _t("Nota {0} de {1} necessários", m.gate.overall, m.gate.cutoff), text: _t("testes não passaram") })) : null,
    btn("", toggle, { size: "sm", variant: "ghost", ic: open ? "chevron-down" : "chevron-right", title: open ? _t("Recolher") : _t("Abrir"), ariaLabel: `${open ? _t("Recolher") : _t("Abrir")} ${title}` }));
  const progress = m.tasks ? h("div", { style: "padding:var(--space-2) var(--space-4)" }, h("div", { class: "row-between xs muted" }, h("span", { text: _t("{0} de {1} tarefas feitas", m.done, m.tasks) }), h("span", { class: "num", text: `${pct}%` })),
    h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": _t("Progresso do marco") }, h("span", { style: `width:${pct}%` }))) : null;
  const head = h("div", { class: "card-head" }, h("div", { class: "stack-sm", style: "gap:var(--space-1)" }, h("h3", { text: title }),
    open && m.exitCheck ? h("span", { class: "xs muted" }, mdInline(_t("Critério de saída: {0}", m.exitCheck))) : null), right);
  if (!open) return card({ class: "card-flush" }, head, m.done ? progress : null);
  let items = m.items, body;
  if (!items) {
    const d = tabData(`backlog:R${r.seq}:M${m.seq}`, `/api/projects/${pid}/backlog/releases/${r.seq}?milestone=${m.seq}`);
    body = d.data ? null : d.error ? errorCard(d.error, () => { d.stale = true; d.error = null; scheduleRender(); }) : h("div", { style: "padding:var(--space-3) var(--space-4)" }, skeleton(3));
    items = d.data && d.data.tasks;
  }
  if (items) body = items.length ? taskTable(l, items) : h("p", { class: "small muted", style: "padding:var(--space-3) var(--space-4)", text: _t("Sem tarefas neste marco.") });
  return card({ class: "card-flush" }, head, progress, body);
}
function taskTable(l, tasks, { where = false } = {}) {
  const pid = state.project.id;
  // The whole row opens the task (its own links and buttons keep their job).
  const rows = tasks.map((x) => h("tr", { class: "row-link", tabindex: "0", "aria-label": _t("{0}: ver detalhes", x.title),
    onclick: (e) => { if (!e.target.closest("a, button")) openTask(x.key); },
    onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) openTask(x.key); } },
    td(_t("Tarefa"), h("span", {}, x.kind === "fix" ? h("span", { class: "badge badge-warning", style: "margin-right:var(--space-2)" }, icon("refresh"), _t("correção")) : null, x.title)),
    where ? td(_t("Onde"), x.releaseSeq == null ? h("span", { class: "xs muted", text: _t("Sem release") })
      : h("a", { class: "xs", href: `#/p/${pid}/backlog/${x.releaseSeq}`, title: `Release ${x.releaseSeq} · ${x.release}`, text: x.milestone || `Release ${x.releaseSeq}` })) : null,
    td(_t("Estado"), badge(x.status, TASK[x.status] || x.status, { title: x.blockedReason || undefined })),
    td(_t("Tamanho"), h("span", { class: "muted", text: x.estimate || "–" })),
    td("", x.status === "todo" ? null : execButton({ title: x.title, query: { task: x.key } }))));
  return table([_t("Tarefa"), ...(where ? [_t("Onde")] : []), _t("Estado"), _t("Tamanho"), ""], rows);
}

// ── Tab: quality ──
function scoreCell(overall, cutoff, passed) {
  return h("span", { class: "row" }, h("strong", { class: "num", text: String(overall) }), h("span", { class: "muted small num", text: `de ${cutoff}` }),
    passed ? badge("passed", _t("passou")) : badge("notpassed", _t("não passou")));
}
function tabQuality() {
  const pid = state.project.id;
  if (!state.qualityUi || state.qualityUi.pid !== pid) state.qualityUi = { pid, failed: false, offset: 0, open: new Set() };
  const ui = state.qualityUi;
  const qs = new URLSearchParams({ offset: String(ui.offset), ...(ui.failed ? { failed: "1" } : {}) });
  const qd = tabData("quality", `/api/projects/${pid}/quality?${qs}`);
  const wait = tabDataState(qd);
  if (wait) return wait;
  const { reviews, gates } = qd.data;
  if (!reviews.length && !gates.counts.total) return card({}, empty("gauge", _t("Nenhuma revisão ainda"), _t("Cada documento e cada marco passam por uma revisão pontuada. As notas aparecem aqui.")));
  // Only the last round of each review and gate; the earlier ones open under it.
  const earlier = (key, query, row) => {
    if (!ui.open.has(key)) return [];
    const d = tabData(`quality:${key}`, `/api/projects/${pid}/quality/rounds?${new URLSearchParams(query)}`);
    if (!d.data) return [h("tr", {}, h("td", { colspan: 7 }, d.error ? errorCard(d.error, () => { d.stale = true; d.error = null; scheduleRender(); }) : skeleton(2)))];
    return d.data.rounds.slice(0, -1).reverse().map((x) => row(x, true));
  };
  const roundsToggle = (key, n) => n > 1 ? btn("", () => { if (ui.open.has(key)) ui.open.delete(key); else ui.open.add(key); scheduleRender(); },
    { size: "sm", variant: "ghost", ic: ui.open.has(key) ? "chevron-down" : "chevron-right", title: ui.open.has(key) ? _t("Esconder rodadas anteriores") : (n - 1 === 1 ? _t("Ver a tentativa anterior") : _t("Ver as {0} tentativas anteriores", n - 1)), ariaLabel: _t("Rodadas anteriores ({0})", n - 1) }) : null;
  const out = [];
  if (reviews.length) {
    const row = (r, old) => h("tr", { class: old ? "row-muted" : null }, td(_t("Revisão"), h("strong", { text: _t("{0} · rodada {1}", r.target, r.round) })), td(_t("Nota"), scoreCell(r.overall, r.cutoff, r.passed)),
      td(_t("Motivos"), h("span", { class: "small muted" }, mdInline((r.reasons || []).join("; ") || "–"))), td("", reviewFindings(pid, r)),
      td("", r.stepId ? execButton({ title: _t("Revisão {0} · rodada {1}", r.target, r.round), stepId: r.stepId }) : null),
      td("", old ? null : roundsToggle(`T${r.target}`, r.rounds)));
    const rows = reviews.slice().reverse().flatMap((r) => [row(r, false), ...earlier(`T${r.target}`, { target: r.target }, row)]);
    out.push(card({ class: "card-flush" }, cardHead(_t("Revisões de documentos")), table([_t("Revisão"), _t("Nota"), _t("Motivos"), _t("Achados"), "", ""], rows)));
  }
  if (gates.counts.total) {
    const set = (patch) => { Object.assign(ui, patch); scheduleRender(); };
    const filter = h("div", { class: "segmented", role: "group", "aria-label": _t("Gates mostrados") },
      ...[[false, _t("Todos"), gates.counts.total], [true, _t("Não passaram"), gates.counts.failed]].map(([f, label, n]) =>
        h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.failed === f), onclick: () => set({ failed: f, offset: 0 }) }, `${label} `, h("span", { class: "num muted", text: String(n) }))));
    const row = (g, old) => h("tr", { class: old ? "row-muted" : null },
      td("Release", h("a", { class: "mono xs", href: `#/p/${pid}/backlog/${g.releaseSeq}`, title: g.release, text: `R${g.releaseSeq}` })),
      td(_t("Marco"), h("strong", { text: _t("{0} · rodada {1}", g.label, g.round) })), td(_t("Nota"), scoreCell(g.overall, g.cutoff, g.passed)),
      td(_t("Piso"), g.hardFloor ? (g.hardFloor.ok === false ? badge("failed", _t("não cumprido")) : badge("done", _t("cumprido"))) : "–"),
      td(_t("Motivos"), h("span", { class: "small muted" }, mdInline((g.reasons || []).join("; ") || "–"))), td(_t("Achados"), g.screens && g.screens.length ? h("div", { class: "row" }, btn("", () => shotsDialog(pid, g.screens), { variant: "ghost", size: "sm", ic: "eye", title: _t("Ver as telas conferidas"), ariaLabel: _t("Ver as telas conferidas") }), reviewFindings(pid, g)) : reviewFindings(pid, g)),
      td("", h("div", { class: "row" }, g.stepId ? execButton({ title: _t("Testes de {0} · tentativa {1}", g.milestone || g.label, g.round), stepId: g.stepId }) : null, old ? null : roundsToggle(`M${g.milestoneId}`, g.rounds))));
    const rows = gates.items.flatMap((g) => [row(g, false), ...earlier(`M${g.milestoneId}`, { milestone: g.milestoneId }, row)]);
    out.push(card({ class: "card-flush" }, cardHead(_t("Testes de cada etapa"), filter),
      rows.length ? table(["Release", _t("Marco"), _t("Nota"), _t("Piso"), _t("Motivos"), _t("Achados"), ""], rows) : h("p", { class: "small muted", style: "padding:var(--space-4)", text: _t("Todos os gates passaram.") }),
      pager({ offset: gates.offset, limit: gates.limit, total: gates.total, label: _t("marcos"), onpage: (o) => set({ offset: o }) })));
  }
  return out;
}
/** The findings of a document's review or of a milestone's tests, loaded when opened. */
function reviewFindings(pid, r) {
  if (!r.findingCount) return h("span", { class: "small muted", text: _t("Sem achados") });
  return disclosure(`${r.findingCount} ${r.findingCount === 1 ? _t("achado") : _t("achados")}`, h("div"), { onopen: async (box) => {
    if (box.dataset.loaded) return; box.replaceChildren(skeleton(3));
    try {
      const d = await api("GET", `/api/projects/${pid}/${r.milestoneId ? `gates/${r.milestoneId}` : `reviews/${r.target}`}/${r.round}`); box.dataset.loaded = "1";
      const sevOrder = ["critical", "high", "medium", "low"];
      const fs = d.findings.slice().sort((a, b) => sevOrder.indexOf(a.severity) - sevOrder.indexOf(b.severity));
      box.replaceChildren(...(fs.length ? fs.map((f) => h("div", { class: "stack-sm", style: "gap:var(--space-1)" },
        h("div", { class: "row" }, h("span", { class: `badge badge-${{ critical: "danger", high: "danger", medium: "warning", low: "muted" }[f.severity] || "muted"}` }, icon(f.severity === "low" ? "info" : "alert"), SEVERITY[f.severity] || f.severity),
          h("span", { class: "badge badge-muted", text: dimLabel(f.dimension) }), f.dismissed ? h("span", { class: "badge badge-muted", text: _t("Dispensado") }) : null, h("strong", { class: "small", text: f.title })),
        h("div", { class: "small prose md" }, mdBlocks(f.detail || "")), f.suggestion ? h("p", { class: "small muted prose" }, mdInline(_t("Sugestão: {0}", f.suggestion))) : null,
        h("span", { class: "xs muted mono" }, r.milestoneId ? f.file || "" : `${f.id} · ${f.artifact}`, f.section ? " " : null, mdInline(f.section || "")))) : [h("p", { class: "small muted", text: _t("Nenhum achado.") })]));
    } catch (e) { box.replaceChildren(errorCard(e, () => { box.dataset.loaded = ""; })); }
  } });
}

// ── Tab: issues ──
function tabIssues(l) {
  const pid = state.project.id;
  const out = [];
  const buttons = h("div", { class: "row" });
  if (l.project.engine !== "idle" && canReport()) buttons.append(btn(_t("Novo pedido"), () => newItemDialog(), { variant: "primary", ic: "plus" }));
  const head = h("div", { class: "row-between" }, h("div", { class: "row" }, iconLink(`#/p/${pid}/backlog`, "chevron-left", _t("Voltar ao Backlog")), h("h2", { text: _t("Problemas relatados") })),
    buttons.children.length ? buttons : null);
  out.push(head);
  // One state at a time (open by default), a page at a time, searchable: projects can have thousands.
  if (!state.issuesUi || state.issuesUi.pid !== pid) state.issuesUi = { pid, status: "done", q: "", offset: 0, sort: "recent" };
  const ui = state.issuesUi;
  const qs = new URLSearchParams({ status: ui.status, offset: String(ui.offset), sort: ui.sort, ...(ui.q ? { q: ui.q } : {}) });
  const d = tabData("issues", `/api/projects/${pid}/issues?${qs}`);
  if (!d.data) { out.push(tabDataState(d)); return out; }
  const data = d.data;
  const all = Object.values(data.counts).reduce((n, x) => n + x, 0);
  if (!all) { out.push(card({}, empty("ill:empty-requests", _t("Nenhuma issue"), l.project.engine === "idle" ? _t("Issues ficam disponíveis depois que o ciclo de vida começa.") : _t("Quando alguém relatar um problema ou pedir uma mudança, ele aparece aqui.")))); return out; }
  const set = (patch) => { Object.assign(ui, patch); scheduleRender(); };
  const states = h("div", { class: "segmented", role: "group", "aria-label": _t("Estado das issues") },
    ...[["done", _t("Resolvidas")], ["rejected", _t("Rejeitadas")]].map(([id, label]) =>
      h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.status === id), onclick: () => set({ status: id, offset: 0 }) },
        `${label} `, h("span", { class: "num muted", text: String(data.counts[id] || 0) }))));
  const search = h("input", { class: "input", type: "search", value: ui.q, placeholder: _t("Chave, título ou nº do GitHub"), "aria-label": _t("Buscar issues") });
  const searchForm = h("form", { role: "search", onsubmit: (e) => { e.preventDefault(); search.blur(); set({ q: search.value.trim(), offset: 0 }); } }, search,
    ui.q ? btn("", () => set({ q: "", offset: 0 }), { size: "sm", variant: "ghost", ic: "x", title: _t("Limpar busca"), ariaLabel: _t("Limpar busca") }) : null);
  const sort = h("select", { class: "select", "aria-label": _t("Ordem das issues"), onchange: () => set({ sort: sort.value, offset: 0 }) },
    h("option", { value: "recent", text: _t("Mais recentes"), selected: ui.sort === "recent" }), h("option", { value: "severity", text: _t("Mais urgentes"), selected: ui.sort === "severity" }));
  out.push(h("div", { class: "row-between" }, states, h("div", { class: "toolbar" }, searchForm, sort)));
  if (!data.items.length) {
    out.push(card({}, empty("bug", ui.q ? _t("Nenhuma issue encontrada") : _t("Nada neste estado"), ui.q ? _t("Tente outra chave ou palavra do título.") : null)));
    return out;
  }
  const rows = data.items.map((i) => {
    return h("tr", { class: "row-link", tabindex: "0", "aria-label": _t("{0}: ver detalhes", i.title),
        onclick: (e) => { if (!e.target.closest("a, button")) openRef(i.key); },
        onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) openRef(i.key); } }, td("Issue", h("div", { class: "stack-sm", style: "gap:0" }, h("span", { class: "mono", text: i.key }),
        i.external && i.external.url ? safeLink(i.external.url, `#${i.external.number}`) : null)),
      td(_t("Título"), h("div", {}, h("div", { text: i.title }), i.description ? h("div", { class: "xs muted", text: i.description.slice(0, 140) + (i.description.length > 140 ? "…" : "") }) : null)),
      td(_t("Tipo"), h("span", { class: "small muted", text: `${{ bug: "bug", improvement: _t("melhoria"), change: _t("mudança") }[i.kind] || i.kind}${i.severity ? " · " + SEVERITY[i.severity] : ""}` })),
      td(_t("Classe"), h("span", { class: `badge ${i.class === "expedite" ? "badge-danger" : "badge-muted"}`, text: i.class })),
      td(_t("Estado"), h("div", { class: "row" }, badge(i.status, ISSUE[i.status] || i.status), waitsMark(i.waits), i.taskKey ? h("span", { class: "mono xs" }, refLink(i.taskKey)) : null, i.releaseSeq ? h("span", { class: "mono xs" }, refLink("R" + i.releaseSeq)) : null)),
      td("", h("div", { class: "row" }, i.taskKey ? execButton({ title: `${i.key}: ${i.title}`, query: { task: i.taskKey } }) : null)));
  });
  out.push(card({ class: "card-flush" }, table(["Issue", _t("Título"), _t("Tipo"), _t("Classe"), _t("Estado"), ""], rows),
    pager({ offset: data.offset, limit: data.limit, total: data.total, label: "issues", onpage: (o) => set({ offset: o }) })));
  return out;
}

// ── Live console ──
// A step's log as it happens: what Claude says, each tool it calls, and what
// commands print on the machine, appended line by line without redrawing the page.
const ACTIVE = new Set(["dispatched", "running", "waiting"]);
const isActive = (s) => ACTIVE.has(s.state);
/** Waiting to start: its machine is away, or this server has no free place yet. */
const inQueue = (s) => s.state === "queued" || (s.state === "dispatched" && !!(s.live && s.live.line) && !held(s));
/** Why a step waits without working (the provider refused, the plan's limit, a new sign-in), or null. */
const held = (s) => (s && isActive(s) && s.live && s.live.hold) || null;
/** The project's step that waits without working, if any: it pauses the whole picture. */
const heldStep = () => [...state.steps.values()].find((s) => held(s)) || null;
/** In plain words, why a held step waits and when it goes on. */
function holdText(hold) {
  if (hold.kind === "plan") return hold.until ? _t("O limite do plano Claude foi atingido. Continua sozinho por volta de {0}.", fmtDate(hold.until)) : _t("O limite do plano Claude foi atingido. Continua sozinho quando o plano renovar.");
  if (hold.kind === "login") return _t("O login do Databricks expirou. Entre de novo para continuar.");
  return _t("O provedor de modelos recusou os pedidos (por exemplo, o limite acabou). Ele é conferido sozinho a cada 10 minutos e o passo segue de onde parou.");
}
const STUCK_MS = 5 * 60 * 1000;
const STEP_TYPE = { echo: _t("Teste de conexão"), write_prd: _t("Escrever requisitos"), interview: _t("Entrevista"), write_mockup: _t("Desenhar o mockup"), write_artifact: _t("Escrever documento"), review_artifact: _t("Revisar documento"), write_plan: _t("Escrever plano"), implement_task: _t("Implementar tarefa"), qa_gate: _t("Testes do marco"), diagnose_gate: _t("Investigar a falha"), release_review: _t("Revisão da release"), finalize_release: _t("Publicar release"), deploy_release: "Deploy", organize_release: _t("Organizar release"), draw_diagrams: _t("Gerar diagramas"), import_conventions: _t("Importar convenções"), pilot_chat: _t("Conversa com o Cap. Tom") };
/** A step's name with what it works on: the task, the milestone, the release or the document. */
const stepLabel = (s) => {
  const base = STEP_TYPE[s.type] || s.type, i = (s && s.input) || {};
  const cut = (t) => (t.length > 72 ? `${t.slice(0, 71)}…` : t);
  if (s.stage === "idea" && i.idea) return cut(_t("Protótipo: {0}", oneLine(i.idea)));
  if (i.task && i.task.key) return cut(i.task.title || `${base} ${i.task.key}`);
  if (s.type === "pilot_chat" && i.text) return cut(`${_t("Cap. Tom")}: ${oneLine(i.text)}`);
  if (s.type === "qa_gate" && i.milestone && (i.milestone.title || i.milestone.label)) return _t("Testes de {0}", i.milestone.title || i.milestone.label);
  if (i.release && i.release.seq) return `${base} ${i.release.seq}`;
  // A review has the document it found wrong fixed.
  if (/_review$/.test(s.stage || "") && (s.type === "write_plan" || (s.type === "write_artifact" && i.kind))) return _t("Corrigir {0}", DOCS[i.kind || "plan"] || i.kind);
  if (s.type === "write_artifact" && i.kind) return _t("Escrever {0}", DOCS[i.kind] || i.kind);
  if (s.type === "review_artifact" && i.target) return _t("Revisar {0}", ({ prd: _t("requisitos"), design: "design", plan: _t("plano") })[i.target] || _t("documento"));
  return base;
};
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
    case "change": {
      let c = null; try { c = JSON.parse(e.text.replace(/^#[A-Za-z0-9]{1,8} /, "")); } catch { /* shown as text */ }
      return c ? h("div", { class: "cl cl-tool" }, h("span", { class: "cl-tool-name", text: "change" }), h("span", { class: "cl-tool-arg" }, `${c.p} `, lineStat(c.a, c.d) || "")) : h("div", { class: "cl cl-status", text: e.text });
    }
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
  const box = h("div", { class: `console${tall ? " console-tall" : ""}`, role: "log", "aria-live": "off", "aria-label": _t("Execução de {0}", stepLabel(s)), "data-console": s.stepId, tabindex: "0" });
  const events = tail ? s.events.slice(-tail) : s.events;
  for (const e of events) appendToConsole(box, e);
  if (!s.events.length) box.append(h("div", { class: "cl cl-status", "data-empty": "", ...(isActive(s) ? { "data-progress": s.stepId, text: progressText(s) || _t("Começando…") } : { text: _t("Sem registro.") }) }));
  // Opens at the end; keeps following new lines while the reader stays at the end.
  box.dataset.follow = "1";
  box.addEventListener("scroll", () => { box.dataset.follow = nearBottom(box) ? "1" : "0"; });
  requestAnimationFrame(() => { if (box.dataset.follow === "1") box.scrollTop = box.scrollHeight; });
  return box;
}
/**
 * Draws the executions inside `root` again: a console the reader scrolled up stays where it was,
 * and the "Detalhado" switch keeps the focus.
 */
function redrawRun(root, draw) {
  const read = [...root.querySelectorAll('[data-console][data-follow="0"]')].map((box) => [box.dataset.console, box.scrollTop]);
  const a = document.activeElement, onSwitch = !!a && root.contains(a) && a.matches(".switch[data-verbose]");
  draw();
  for (const [id, top] of read) {
    const box = root.querySelector(`[data-console="${id}"]`);
    if (box) { box.dataset.follow = "0"; box.scrollTop = top; }
  }
  if (onSwitch) root.querySelector(".switch[data-verbose]")?.focus({ preventScroll: true });
}
/** A new line from the server: into the step and into every console showing it. */
function onStepEvent(stepId, e) {
  const s = state.steps.get(stepId);
  if (!s || s.events.some((x) => x.seq === e.seq)) return;
  s.events.push(e);
  s.eventCount = Math.max((s.eventCount || 0) + 1, s.events.length);
  if (e.kind === "change" && s.changes) {
    try {
      const c = JSON.parse(e.text.replace(/^#[A-Za-z0-9]{1,8} /, ""));
      if (!s.changes.paths.includes(c.p)) s.changes.paths.push(c.p);
      s.changes.add += Number(c.a) || 0; s.changes.del += Number(c.d) || 0;
    } catch { /* a line that is not a change */ }
  }
  s.events.sort((a, b) => a.seq - b.seq);
  for (const box of document.querySelectorAll(`[data-console="${stepId}"]`)) {
    if (Number(box.dataset.seq || -1) > e.seq) continue;
    box.querySelector("[data-empty]")?.remove();
    appendToConsole(box, e);
    if (box.dataset.follow === "1") box.scrollTop = box.scrollHeight;
  }
  for (const box of document.querySelectorAll(`[data-visual="${stepId}"]`)) fillTimeline(box, s);
  checkLines(stepId);
  if (state.stepsDialog && state.stepsDialog.host) followTaskRun(state.stepsDialog);
  for (const el of document.querySelectorAll(`[data-last="${stepId}"]`)) el.textContent = lastAction(s);
  if (e.kind === "change") for (const el of document.querySelectorAll(`[data-changes="${stepId}"]`)) {
    const t = { key: s.taskKey }, next = changedStat(t, s);
    if (next) el.replaceWith(next);
  }
}
const lineChecks = new Set();
/** Soon after a line arrives, for a step on screen: is one before it missing? Lines may come slightly out of order. */
function checkLines(stepId) {
  if (lineChecks.has(stepId)) return;
  lineChecks.add(stepId);
  setTimeout(() => {
    lineChecks.delete(stepId);
    const s = state.steps.get(stepId);
    if (s && document.querySelector(`[data-visual="${stepId}"], [data-console="${stepId}"]`)) loadFullStep(s);
  }, 1000);
}
/** The AI thinks or writes, with nothing in the log yet; null when a tool works, or the step waits. */
const progressOf = (s) => (isActive(s) && s.state !== "waiting" && !held(s) && s.live && s.live.progress) || null;
function progressText(s) {
  const p = progressOf(s);
  if (!p) return "";
  if (p.phase === "thinking") return _t("Pensando…");
  return p.words < 10 ? _t("Escrevendo…") : _t("Escrevendo… {0} palavras", p.words.toLocaleString(LOCALE));
}
/** A short thought between two actions is not worth a line that comes and goes. */
const THINK_MS = 5000;
const briefThought = (p) => p.phase === "thinking" && Date.now() - p.seen < THINK_MS;
/** Under a story that already has actions: what the AI does since the last one. */
function progressLine(s) {
  const p = progressOf(s);
  return h("p", { class: "small muted progress-line", "data-progress": s.stepId, hidden: briefThought(p), text: progressText(s) });
}
/** The server says the AI started to think or write, or how far the text is. */
function onStepProgress(stepId, progress) {
  const s = state.steps.get(stepId);
  if (!s) return;
  const before = s.live && s.live.progress;
  s.live = { ...s.live, progress: progress && { ...progress, seen: before && before.phase === progress.phase ? before.seen : Date.now(), heard: Date.now() } };
  // The same phase only changes its words: the story, and what the reader opened in it, stay as they are.
  if ((before && before.phase) !== (progress && progress.phase)) for (const box of document.querySelectorAll(`[data-visual="${stepId}"]`)) fillTimeline(box, s);
  for (const el of document.querySelectorAll(`[data-progress="${stepId}"]`)) el.textContent = progressText(s) || _t("Começando…");
  if (s.state !== "waiting" && !held(s)) for (const el of document.querySelectorAll(`[data-last="${stepId}"]`)) el.textContent = lastAction(s);
}
/** What the step is doing now, in one line. */
function lastAction(s) {
  const p = progressOf(s);
  if (p && !briefThought(p)) return progressText(s);
  for (let i = s.events.length - 1; i >= 0; i--) {
    const e = s.events[i];
    if (e.kind === "tool_use") { if (state.verbose) return oneLine(e.text); const d = describeTool(e.text); return oneLine(`${d.doing}${d.command ? ": " + d.arg : ""}`); }
    if (e.kind === "assistant_text") return e.text.split("\n")[0].slice(0, 160);
    if (e.kind === "status" && state.verbose) return e.text;
  }
  return _t("Começando…");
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
  const b = btn(_t("Rodar de novo"), async () => {
    await act(b, async () => {
      const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/retry`);
      if (r.stepId) { keepStep(r); state.openSteps.set(r.stepId, true); scheduleRender(); }
      else await refreshLifecycle();
    }, s.stage ? _t("Etapa retomada.") : _t("Passo enviado de novo."));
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
  const logged = s.events.length ? s.events[s.events.length - 1].at : s.createdAt;
  // Writing a long answer is activity too.
  const heard = progressOf(s)?.phase === "writing" ? progressOf(s).heard : 0;
  const last = heard > new Date(logged) ? new Date(heard).toISOString() : logged;
  const idle = Date.now() - new Date(last);
  el.hidden = idle < IDLE_MS;
  if (!el.hidden) el.replaceChildren(icon("alert", "icon-sm"), _t(" Sem atividade há {0}. O comando pode estar travado: espere ou use Parar.", elapsed(last)));
}
function stopButton(s, compact) {
  if (!canRunSteps() || !(isActive(s) || s.state === "queued")) return null;
  const b = btn(compact ? "" : _t("Parar"), async () => {
    if (!(await confirmDialog({ title: _t("Parar este passo?"), text: _t("{0} será cancelado no agente. O comando em andamento é interrompido.", stepLabel(s)), ok: _t("Parar") }))) return;
    await act(b, () => api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/cancel`), _t("Pedido de parada enviado."));
  }, compact ? { size: "sm", variant: "ghost", ic: "stop", title: _t("Parar"), ariaLabel: _t("Parar") } : { size: "sm", variant: "secondary", ic: "x" });
  return b;
}
/** "corrigido 1 vez", "corrigido 3 vezes". */
const corrected = (n) => _t("corrigido {0} {1}", n, n === 1 ? _t("vez") : _t("vezes"));
// ── Visual mode ──
// By default a step reads as a short list of what it did ("Leu 3 arquivos", "Rodou os testes: falharam"),
// with no raw output. The "Detalhado" switch shows the full live console instead; the choice is remembered.
function verboseSwitch() {
  const b = h("button", { type: "button", class: "switch", role: "switch", "data-verbose": "", "aria-checked": String(state.verbose), title: _t("Alternar entre o resumo visual e o log completo") },
    h("span", { class: "switch-track", "aria-hidden": "true" }, h("span", { class: "switch-knob" })), h("span", { class: "switch-label", text: _t("Detalhado") }));
  b.addEventListener("click", () => {
    state.verbose = !state.verbose;
    localStorage.setItem("autopilot.verbose", state.verbose ? "1" : "0");
    for (const x of document.querySelectorAll(".switch[data-verbose]")) x.setAttribute("aria-checked", String(state.verbose));
    announce(state.verbose ? _t("Modo detalhado: log completo.") : _t("Modo visual: resumo das ações."));
    refreshStepsDialog();
    if (state.route && state.route.page === "updates") renderUpdates(); else scheduleRender();
  });
  return b;
}
/** The step's activity in the current mode: timeline (visual) or console (verbose). */
function stepActivity(s, opts = {}) { return state.verbose ? liveConsole(s, opts) : visualTimeline(s, opts); }

const base = (p) => (p || "").replace(/\/+$/, "").split("/").pop() || p;
/**
 * The part of a shell line that says what it does: without the leading "cd <pasta> &&",
 * environment assignments and "sudo", and only its first command when several are chained.
 */
function mainCommand(cmd) {
  let c = cmd.trim();
  for (let prev = null; prev !== c; ) {
    prev = c;
    c = c.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "").replace(/^\(\s*/, "").replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").replace(/^(?:sudo|time|nice|env)\s+/, "");
  }
  return c;
}
/** A shell command, in words. */
function describeCommand(cmd) {
  const c = mainCommand(cmd);
  // Those that say by their first word what they do come first: a test file in their arguments does not make them a test run.
  const rules = [
    // A script fed inline: its body is code, not a command, so it is matched before anything it might mention.
    [/^(python3?|node|bash|sh|ruby|perl)\s+-\s*<</, _t("Rodou um script"), _t("Rodando um script"), "play"],
    [/^(cat|tee)\s+>/, _t("Escreveu um arquivo"), _t("Escrevendo um arquivo"), "file"],
    [/^(rm|rmdir)\b/, _t("Removeu arquivos"), _t("Removendo arquivos"), "x"],
    [/^git push\b/, _t("Enviou ao repositório remoto"), _t("Enviando ao repositório remoto"), "branch"],
    [/^git (commit|add)\b/, _t("Registrou mudanças no git"), _t("Registrando mudanças no git"), "branch"],
    [/^git\b/, _t("Consultou o git"), _t("Consultando o git"), "branch"],
    [/^(ls|find|tree)\b/, _t("Listou arquivos"), _t("Listando arquivos"), "folder"],
    [/^(cat|head|tail|less|sed -n|wc)\b/, _t("Leu um arquivo"), _t("Lendo um arquivo"), "file"],
    [/^(mkdir|cp|mv|touch)\b/, _t("Organizou arquivos"), _t("Organizando arquivos"), "folder"],
    [/^(curl|wget)\b/, _t("Acessou a rede"), _t("Acessando a rede"), "activity"],
    [/^(docker|kubectl|systemctl)\b/, _t("Operou o ambiente"), _t("Operando o ambiente"), "server"],
    [/^(grep|rg|ag|explore)\b/, _t("Buscou no código"), _t("Buscando no código"), "list"],
    [/\b(vitest|jest|pytest|mocha|go test|cargo test|npm (run )?test|pnpm (run )?test|yarn test|\btest\b)/, _t("Rodou os testes"), _t("Rodando os testes"), "gauge"],
    [/\b(tsc|build|compile|make|cargo build|go build|webpack|vite build)\b/, _t("Compilou o projeto"), _t("Compilando o projeto"), "layers"],
    [/\b(npm|pnpm|yarn|pip|bundle|go mod|cargo) (install|i|add|ci|get|download)\b|\bpnpm install\b|\buv (sync|add|pip install)\b/, _t("Instalou dependências"), _t("Instalando dependências"), "plus"],
    [/\b(npm|pnpm|yarn|bun) (run )?(dev|start|serve|preview)\b|\b(vite|next dev|uvicorn|flask run|rails s|python -m http\.server)\b/, _t("Subiu o servidor de desenvolvimento"), _t("Servidor de desenvolvimento"), "server"],
    [/\b(watch|--watch|nodemon)\b/, _t("Acompanhou mudanças nos arquivos"), _t("Acompanhando mudanças nos arquivos"), "refresh"],
    [/\b(eslint|prettier|lint|ruff|black|gofmt)\b/, _t("Conferiu o estilo do código"), _t("Conferindo o estilo do código"), "check"],
  ];
  for (const [re, done, doing, ic] of rules) if (re.test(c)) return { done, doing, icon: ic };
  return { done: _t("Rodou um comando"), doing: _t("Rodando um comando"), icon: "play" };
}
const GIT_OPS = { status: _t("estado"), log: _t("histórico"), diff: _t("mudanças"), show: _t("versão anterior"), blame: _t("autoria"), branches: _t("branches"), remotes: _t("remotos"), remote_refs: _t("o remoto"), fetch: _t("novidades do remoto") };
/** What a call to the git tool looked at ("log main..HEAD, diff a.js"), in words. */
const gitWords = (arg) => [...new Set(arg.split(", ").map((x) => GIT_OPS[x.split(" ")[0]]).filter(Boolean))].join(", ");
const cutText = (t) => (t.length > 80 ? `${t.slice(0, 80)}…` : t);
/** What a call to run_tests runs ("changed", "paths a.test.js b.test.js", "all <command>"), in words. */
function testWords(arg) {
  const [scope, ...rest] = arg.split(" ");
  if (scope === "changed") return { done: _t("Rodou os testes do que mudou"), doing: _t("Rodando os testes do que mudou") };
  if (scope === "all") return { done: _t("Rodou a suíte inteira"), doing: _t("Rodando a suíte inteira") };
  const end = rest.findIndex((w) => w.includes("=") || !/[/.]/.test(w));
  const n = scope !== "paths" || /…$/.test(arg) ? 0 : end < 0 ? rest.length : end;
  if (n === 1) return { done: _t("Rodou os testes de {0}", base(rest[0])), doing: _t("Rodando os testes de {0}", base(rest[0])) };
  if (n > 1) return { done: _t("Rodou {0} arquivos de teste", n), doing: _t("Rodando {0} arquivos de teste", n) };
  return { done: _t("Rodou os testes"), doing: _t("Rodando os testes") };
}
/** The tool a line of the run went through, before its words; Bash in grey, so what went around the other tools stands out. */
function toolBadges(it) {
  const names = [...new Set((it.type === "group" ? it.actions : [it]).map((a) => a.tool).filter(Boolean))];
  return names.flatMap((n) => [h("span", { class: `badge tl-tool mono${n === "bash" ? "" : " badge-accent"}`, text: n }), " "]);
}
/** One tool call, in words. `group` merges neighbours of the same kind. */
function describeTool(text) {
  const tool = /^[^[\s:]+/.exec(text)?.[0].split("__").pop();
  // Auto Pilot's own runs are no tool the AI picked.
  const own = /^bash\[(Prepara o ambiente|Roda o build|Roda a suíte de testes)\]/.test(text);
  return { ...toolWords(text), tool: own || /^askuserquestion$/i.test(tool || "") ? null : tool };
}
function toolWords(text) {
  const i = text.indexOf(": ");
  const head = i > 0 ? text.slice(0, i) : text, arg = i > 0 ? text.slice(i + 2) : "";
  // "bash[Roda os testes]: npm test": the command's own description, written by Claude as it calls it.
  const t = /^([^[\s]+)\[([^\]]*)\]$/.exec(head);
  const name = (t ? t[1] : head).toLowerCase(), title = t ? t[2] : null;
  switch (name) {
    case "read": return { group: "read", icon: "file", done: _t("Leu {0}", base(arg)), doing: _t("Lendo {0}", base(arg)), target: base(arg), arg };
    case "write": return { group: "change", icon: "file", done: _t("Criou {0}", base(arg)), doing: _t("Criando {0}", base(arg)), target: base(arg), arg };
    case "edit": return { group: "change", icon: "file", done: _t("Editou {0}", base(arg)), doing: _t("Editando {0}", base(arg)), target: base(arg), arg };
    case "grep": return { group: "search", icon: "list", done: _t("Buscou “{0}”", arg), doing: _t("Buscando “{0}”", arg), target: `“${arg}”`, arg };
    case "explore": return { group: "search", icon: "list", done: _t("Buscou “{0}”", arg), doing: _t("Buscando “{0}”", arg), target: `“${arg}”`, arg };
    case "glob": return { group: "search", icon: "list", done: _t("Procurou {0}", arg), doing: _t("Procurando {0}", arg), target: arg, arg };
    case "bash": { const d = describeCommand(oneLine(arg).slice(0, 200)); return { group: null, icon: d.icon, done: title || d.done, doing: title || d.doing, arg, command: true }; }
    case "inspect": return { group: "search", icon: "list", done: _t("Consultou {0}", cutText(arg)), doing: _t("Consultando {0}", cutText(arg)), target: cutText(arg), arg };
    case "read_conventions": return { group: null, icon: "tower", done: _t("Consultou as convenções"), doing: _t("Consultando as convenções"), arg };
    case "note_convention": return { group: null, icon: "tower", done: _t("Anotou nas convenções: {0}", cutText(arg)), doing: _t("Anotando nas convenções: {0}", cutText(arg)), arg };
    case "git": {
      const what = gitWords(arg);
      const back = /(?:^|, )restore(?: ([^\s,]+))?/.exec(arg);
      if (back) return { group: null, icon: "branch", done: _t("Trouxe arquivos de {0}", back[1] || "HEAD"), doing: _t("Trazendo arquivos de {0}", back[1] || "HEAD"), target: what, arg };
      if (/^fetch\b[^,]*$/.test(arg)) return { group: null, icon: "branch", done: _t("Buscou novidades no remoto"), doing: _t("Buscando novidades no remoto"), target: what, arg };
      return { group: "git", icon: "branch", done: what ? _t("Consultou o git: {0}", what) : _t("Consultou o git"), doing: what ? _t("Consultando o git: {0}", what) : _t("Consultando o git"), target: what, arg };
    }
    case "run_tests": return { group: null, icon: "gauge", ...testWords(arg), arg: arg.replace(/^(changed|paths|all)(\s+|$)/, "").replace(/^(?:[^\s=]*[/.][^\s=]*\s+)+(?=\w+=|[^\s/.]+\s)/, ""), command: true };
    case "run_check":
      if (/^install( |$)/.test(arg)) return { group: null, icon: "check", done: _t("Instalou as dependências"), doing: _t("Instalando as dependências"), arg: arg.slice(8), command: true };
      return { group: null, icon: "check", done: _t("Conferiu o projeto"), doing: _t("Conferindo o projeto"), arg, command: true };
    case "start_service": return { group: null, icon: "server", done: _t("Subiu um serviço"), doing: _t("Subindo um serviço"), arg, command: true };
    case "http_request": return { group: null, icon: "activity", done: _t("Acessou a rede"), doing: _t("Acessando a rede"), arg };
    case "run_script": return { group: null, icon: "play", done: title || _t("Rodou um script"), doing: title || _t("Rodando um script"), arg, command: true };
    case "bash_output": return { group: "follow", icon: "clock", done: _t("Acompanhou um comando em segundo plano"), doing: _t("Acompanhando um comando em segundo plano"), arg };
    case "process": {
      const [action, job] = arg.split(" ");
      if (action === "machine") return { group: null, icon: "server", done: _t("Olhou o estado da máquina"), doing: _t("Olhando o estado da máquina"), arg: "" };
      if (action === "stop") return { group: null, icon: "x", done: _t("Parou um comando em segundo plano"), doing: _t("Parando um comando em segundo plano"), arg: job || "" };
      return { group: "follow", icon: "clock", done: _t("Acompanhou um comando em segundo plano"), doing: _t("Acompanhando um comando em segundo plano"), arg: job || "" };
    }
    case "kill_shell": return { group: null, icon: "x", done: _t("Parou um comando em segundo plano"), doing: _t("Parando um comando em segundo plano"), arg };
    case "askuserquestion": return { group: null, icon: "hand", done: _t("Perguntou a você"), doing: _t("Perguntando a você"), arg };
    default: return { group: null, icon: "sparkle", done: _t("Usou uma ferramenta"), doing: _t("Trabalhando"), arg };
  }
}
const GROUP_DONE = { read: (n) => _t("Leu {0} arquivos", n), change: (n) => _t("Alterou {0} arquivos", n), search: (n) => _t("Fez {0} buscas", n), git: (n) => _t("Consultou o git {0} vezes", n), follow: (n) => _t("Acompanhou um comando {0} vezes", n) };

/** Turns raw events into a short story: actions (grouped), Claude's notes, problems and the totals.
 * Also follows what runs beside the main line: subagents (their events carry "#<id> ") and commands in the background. */
function summarizeEvents(events, stepId = null) {
  const items = [], open = [];
  const stats = { commands: 0, read: 0, changed: new Set(), searches: 0, failures: 0, add: 0, del: 0 };
  const agents = new Map(), jobs = new Map();
  /** Edits and writes, in order: each "change" line that follows one says what it did to the file. */
  const changers = [];
  let finished = null;
  const agentFor = (id) => {
    let ag = agents.get(id);
    if (!ag) { ag = { type: "agent", id, step: stepId, desc: _t("Subagente"), status: "running", actions: [], open: [], note: null, start: null, end: null, last: null }; agents.set(id, ag); }
    return ag;
  };
  const closeAction = (a, text, at) => {
    a.end = at;
    // The other files of the same edit end with it.
    if (a.rest) { const rest = a.rest; delete a.rest; for (const x of rest) closeAction(x, /^falhou/.test(text) ? "ok" : text, at), /^falhou/.test(text) && (x.status = "fail"); }
    // Not run, with the call to make instead: Claude goes on by it, so nothing failed.
    const turned = /^falhou:? \(?Não executado: (?:(\w+) covers this)?/.exec(text);
    if (turned) { a.status = "turned"; if (a.tool === "run_tests") a.done = _t("Não rodou os testes"); a.detail = turned[1] ? _t("Não rodou: a IA foi orientada a usar {0}", turned[1]) : _t("Não rodou: a IA recebeu outro jeito de fazer"); return; }
    if (/^falhou/.test(text)) { a.status = "fail"; a.detail = text.replace(/^falhou:?\s*/, "") || null; stats.failures++; return; }
    a.status = "ok";
    let m;
    if (a.command && (m = /^Rodando em segundo plano: (\S+)/.exec(text) || /^\(o comando continua como (\w+)/.exec(text))) {
      a.status = "bg"; a.job = m[1].replace(/\.$/, "");
      jobs.set(a.job, { id: a.job, cmd: a.arg, ref: a.step && a.seq != null ? `${a.step}/${a.seq}` : null, desc: { done: a.done, doing: a.doing }, status: "running", code: null, owner: a.owner || null, start: a.at, end: null, last: at });
    } else if (a.followJob && jobs.has(a.followJob)) {
      const j = jobs.get(a.followJob);
      j.last = at;
      if ((m = /^terminou \(saída (-?\d+|\w+)\)/.exec(text))) { j.status = m[1] === "0" ? "ok" : "fail"; j.code = m[1]; j.end = at; }
    } else if (a.killJob && jobs.has(a.killJob) && /^Parado/.test(text)) { const j = jobs.get(a.killJob); j.status = "killed"; j.end = at; }
  };
  for (const e of events) {
    let text = e.text || "", owner = null, m;
    if ((m = /^#([A-Za-z0-9]{1,8}) /.exec(text))) { owner = m[1]; text = text.slice(m[0].length); }
    let files = null;
    if (e.kind === "tool_use" && /^edit: .*, /.test(text)) { files = text.slice(6).split(", "); text = `edit: ${files.shift()}`; }
    const ag = owner ? agentFor(owner) : null;
    // When the start of a subagent is not among the lines loaded, its first line seen stands for it.
    if (ag) { if (!ag.start) ag.start = e.at; ag.last = e.at; }
    if (e.kind === "tool_use") {
      if ((m = /^agent#([A-Za-z0-9]{1,8}): (.*)$/.exec(text))) {
        const sub = agentFor(m[1]); sub.desc = m[2]; sub.at = e.at; sub.start = e.at; sub.last = e.at;
        (ag ? ag.actions : items).push(sub);
        continue;
      }
      const d = describeTool(text);
      const a = { type: "action", ...d, status: "running", at: e.at, owner, step: stepId, seq: e.seq };
      if (d.group === "change") changers.push(a);
      // One edit of several files: a line for each.
      if (files) a.rest = files.map((f) => ({ type: "action", ...describeTool(`edit: ${f}`), status: "running", at: e.at, owner, step: stepId, seq: e.seq }));
      if (a.rest) { changers.push(...a.rest); for (const x of a.rest) stats.changed.add(x.arg); }
      // bash_output and kill_shell: steps from before the process tool.
      if (/^(bash_output|process: (wait|output)\b)/.test(text)) a.followJob = d.arg;
      if (/^(kill_shell|process: stop\b)/.test(text)) a.killJob = d.arg;
      if (ag) { ag.actions.push(a, ...(a.rest || [])); ag.open.push(a); if (d.command) stats.commands++; continue; }
      if (d.command) stats.commands++; if (d.group === "read") stats.read++; if (d.group === "change") stats.changed.add(d.arg); if (d.group === "search") stats.searches++;
      // Following a background command is shown on the command itself, not as a step of its own.
      if (a.followJob) { open.push(a); continue; }
      const last = items[items.length - 1];
      if (d.group && last && last.type === "group" && last.group === d.group) { last.actions.push(a, ...(a.rest || [])); }
      else if (d.group && last && last.type === "action" && last.group === d.group) { items[items.length - 1] = { type: "group", group: d.group, icon: d.icon, actions: [last, a, ...(a.rest || [])] }; }
      else items.push(a.rest ? { type: "group", group: d.group, icon: d.icon, actions: [a, ...a.rest] } : a);
      open.push(a);
    } else if (e.kind === "tool_result") {
      if ((m = /^agent#([A-Za-z0-9]{1,8}) (ok|falhou)(?::\s*(.*))?/s.exec(text))) {
        const sub = agentFor(m[1]); sub.status = m[2] === "ok" ? "ok" : "fail"; sub.detail = m[3] || null; sub.end = e.at; sub.last = e.at;
        if (sub.status === "fail") stats.failures++;
        continue;
      }
      const a = ag ? ag.open.shift() : open.shift();
      if (a) closeAction(a, text, e.at);
    } else if (e.kind === "change") {
      let c; try { c = JSON.parse(text); } catch { continue; }
      for (let i = changers.length - 1; i >= 0; i--) {
        const a = changers[i];
        if (a.change || a.owner !== owner || base(a.arg) !== base(c.p)) continue;
        a.change = c;
        if (c.k === "write") { a.done = _t("Reescreveu {0}", base(c.p)); }
        break;
      }
      stats.add += Number(c.a) || 0; stats.del += Number(c.d) || 0;
    } else if (e.kind === "stderr") {
      const a = open[0] || items.filter((x) => x.type === "action" && x.command).pop();
      if (a) a.stderr = ((a.stderr || "") + text).split("\n").filter((l) => l.trim()).slice(-3).join("\n");
    } else if (e.kind === "assistant_text") {
      if (ag) { ag.note = text; continue; }
      const last = items[items.length - 1];
      if (last && last.type === "note") { last.text = text; last.at = e.at; } else items.push({ type: "note", text, at: e.at });
    } else if (e.kind === "log") {
      const t = text;
      if ((m = /^permission denied: (.*)/.exec(t))) items.push({ type: "problem", at: e.at, text: _t("Uma pessoa precisava autorizar este comando, e ele não rodou"), detail: m[1].replace(/^bash(\[[^\]]*\])?: /, "") });
      else if (/^API call failed/.test(t)) items.push({ type: "problem", at: e.at, tone: "warning", text: _t("A API do modelo falhou e foi tentada de novo"), detail: t });
      else if (/^MCP server .* is /.test(t)) items.push({ type: "problem", at: e.at, tone: "warning", text: _t("Ferramentas remotas indisponíveis"), detail: t });
      else if (/^assistant error/.test(t)) items.push({ type: "problem", at: e.at, text: _t("O Cap. Tom relatou um erro"), detail: t });
    } else if (e.kind === "status") {
      const f = /^Claude finished: (\w+) after (\d+) turn\(s\), (\d+) s, US\$ ([\d.]+)/.exec(text);
      if (f) finished = { ok: f[1] === "success", turns: Number(f[2]), seconds: Number(f[3]), cost: Number(f[4]) };
    }
  }
  for (const it of items) if (it.type === "group") it.status = it.actions.some((a) => a.status === "fail") ? "fail" : it.actions.some((a) => a.status === "running") ? "running" : "ok";
  return { items, stats, finished, agents: [...agents.values()], jobs: [...jobs.values()] };
}
function itemTitle(it) {
  if (it.type === "agent") { const what = agentLabel(it); return it.status === "running" ? _t("Subagente trabalhando: {0}", what) : it.status === "fail" ? _t("Subagente falhou: {0}", what) : _t("Subagente concluiu: {0}", what); }
  if (it.status === "bg") return _t("{0} em segundo plano", it.done);
  if (it.type === "group") {
    const n = it.actions.length;
    if (it.status === "running") return it.actions[n - 1].doing;
    // Several edits of one file are one file changed.
    const files = it.group === "change" ? new Set(it.actions.map((a) => (a.change ? a.change.p : a.arg))).size : n;
    return files === 1 ? it.actions[0].done : GROUP_DONE[it.group](files);
  }
  if (it.status === "running") return it.doing;
  return it.status === "fail" ? _t("{0}: falhou", it.done) : it.done;
}
const STATUS_ICON = { ok: "check-circle", fail: "x-circle", running: "pulse", turned: "swap" };
/** When a story item ended: its last action's end, a subagent's end, or when a note or problem came. */
function itemEnd(it) {
  if (it.type === "note" || it.type === "problem") return it.at || null;
  if (it.type === "group") return it.actions.every((a) => a.end) ? it.actions.reduce((m, a) => Math.max(m, tms(a.end)), 0) : null;
  return it.end || null;
}
/** The items of a story, joined by how long each took. */
const storyRows = (items, start, live) => withGaps(items.map((it) => ({ el: it.type === "agent" ? agentItem(it, live) : timelineItem(it, live), end: itemEnd(it), live: live && it.status === "running" })), start);
const JOB_STATE = { running: _t("rodando"), ok: _t("terminou"), fail: _t("falhou"), killed: _t("parado") };
/** A subagent in the story: its task, where it stands, and (opened) every action it took. */
function agentItem(it, live) {
  const status = it.status === "running" && !live ? "stopped" : it.status;
  const doing = [...it.actions].reverse().find((a) => a.status === "running");
  const n = it.actions.length;
  const body = h("ol", { class: "timeline timeline-sub" }, ...storyRows(it.actions, it.start, live));
  const summary = h("span", { class: "tl-sub-sum" }, `${n} ${n === 1 ? _t("ação") : _t("ações")}`, doing && status === "running" ? _t(" · agora: {0}", doing.doing) : "");
  return h("li", { class: `tl-item tl-agent tl-${status}` },
    h("span", { class: "tl-dot", "aria-hidden": "true" }, status === "running" ? h("span", { class: "spinner" }) : icon("users", "icon-sm")),
    h("div", { class: "tl-body" }, h("p", { class: "tl-title" }, itemTitle(it), status === "stopped" ? h("span", { class: "tl-stopped", text: _t("interrompido") }) : null),
      it.note && status !== "running" ? h("div", { class: "tl-say md" }, mdBlocks(it.note)) : null,
      it.status === "fail" && it.detail ? h("p", { class: "tl-meta tl-fail-detail mono", text: it.detail }) : null,
      n ? (() => { const d = disclosure(summary, body, { open: state.openAgents.has(it.id) }); d.addEventListener("toggle", () => { if (d.open) state.openAgents.add(it.id); else state.openAgents.delete(it.id); }); return d; })() : h("p", { class: "xs muted", text: status === "running" ? _t("Começando…") : _t("Nenhuma ação registrada.") })),
    h("span", { class: "tl-side" }, status === "running" ? null : tmWhen(it.end),
      status === "running" || status === "stopped" ? null : h("span", { class: `tl-status tl-status-${status}`, "aria-hidden": "true" }, icon(STATUS_ICON[status], "icon-sm"))));
}
// ── Subagents in a few words ──
// A small model writes one line per subagent: what it does (from its task and first actions) and,
// once it ends, what it concluded. The server keeps each line; here they are kept for the page's life.
const agentLines = new Map();
const agentLineQueue = [];
let agentLinesRunning = 0;
/** The kept line, or null; asks the server for it once (a few at a time) and redraws the step when it comes. */
function agentLine(ag, kind) {
  if (!ag.step || !state.project) return null;
  // What it does is asked once its first actions are known, so the line does not change while it works.
  if (kind === "agent" && ag.status === "running" && ag.actions.length < 4) return null;
  if (kind === "agent_result" && (ag.status === "running" || !ag.end)) return null;
  const key = `${state.project.id}:${kind}:${ag.step}/${ag.id}`;
  if (agentLines.has(key)) return agentLines.get(key);
  agentLines.set(key, null);
  agentLineQueue.push({ key, url: `/api/projects/${state.project.id}/summary/${kind}?lang=${LANG}&ref=${encodeURIComponent(`${ag.step}/${ag.id}`)}`, step: ag.step });
  pumpAgentLines();
  return null;
}
function pumpAgentLines() {
  while (agentLinesRunning < 3 && agentLineQueue.length) {
    const job = agentLineQueue.shift();
    agentLinesRunning++;
    api("GET", job.url).then((r) => { if (r && r.text) { agentLines.set(job.key, r.text); redrawVisual(job.step); } }, () => {})
      .finally(() => { agentLinesRunning--; pumpAgentLines(); });
  }
}
const visualRedraws = new Set();
/** Redraws a step's story wherever it is on the page (once per frame). */
function redrawVisual(stepId) {
  if (visualRedraws.has(stepId)) return;
  visualRedraws.add(stepId);
  requestAnimationFrame(() => {
    visualRedraws.delete(stepId);
    for (const box of document.querySelectorAll(`[data-visual="${stepId}"]`)) { const s = state.steps.get(stepId) || box._step; if (s) fillTimeline(box, s); }
  });
}
/** What a subagent does, in a few words: the model's line, else the caller's own description. */
const agentLabel = (ag) => agentLine(ag, "agent") || ag.desc.replace(/ \([\w:-]+\)$/, "");

/** When something happened, in few characters: "agora", "há 5 min", "14:32", "ontem 09:10", "ter 09:10", "12 dez 09:10". */
function smartWhen(at) {
  const d = new Date(at), now = new Date();
  if (isNaN(d)) return "";
  const sec = (now - d) / 1000;
  if (sec < 45) return _t("agora");
  if (sec < 3600) return _t("há {0} min", Math.max(1, Math.round(sec / 60)));
  const hm = d.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 864e5);
  if (days <= 0) return hm;
  if (days === 1) return _t("ontem {0}", hm);
  if (days < 7) return `${d.toLocaleDateString(LOCALE, { weekday: "short" }).replace(/\.$/, "")} ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.toLocaleDateString(LOCALE, { day: "numeric", month: "short" }).replace(/\.$/, "")} ${hm}`;
  return d.toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
}
const fullWhen = (at) => new Date(at).toLocaleString(LOCALE, { dateStyle: "medium", timeStyle: "medium" });
/** How long something ran, short: "8 s", "2 min 5 s", "14 min", "1 h 5 min", "2 d 3 h". */
const runFor = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec} s` : sec < 600 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : sec < 3600 ? `${Math.floor(sec / 60)} min`
    : sec < 86400 ? `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min` : `${Math.floor(sec / 86400)} d ${Math.floor((sec % 86400) / 3600)} h`;
};
// ── Time on a timeline: when each mark ended, Início and Pronto at its ends, and on the line between two, how long it took ──
const tms = (at) => at == null ? null : typeof at === "number" ? at : new Date(at).getTime();
/** When a mark ended, short ("14:32", "ontem 09:10"); the full date on hover. */
function tmWhen(at) {
  if (at == null || isNaN(tms(at))) return null;
  const iso = new Date(tms(at)).toISOString();
  return h("time", { class: "tm-when xs muted num", datetime: iso, title: fullWhen(iso), "data-when": iso, text: smartWhen(iso) });
}
/** How long between two marks, written on the line that joins them; live while the second one runs. Under a second, nothing. */
function tmGap(from, to, { tag = "li", done = true } = {}) {
  const a = tms(from), b = to == null ? Date.now() : tms(to);
  if (a == null || b == null || b - a < 1000) return null;
  const live = to == null;
  return h(tag, { class: `tm-gap${done ? " tm-gap-done" : ""}`, "aria-label": live ? _t("há {0}", runFor(b - a)) : _t("levou {0}", runFor(b - a)) },
    h("span", { class: "tm-gap-text num", "aria-hidden": "true", ...(live ? { "data-dur": String(a) } : {}), text: runFor(b - a) }));
}
/** Início or Pronto: only bounds the line, with its time. Pronto carries the whole time on hover. */
function tlEdge(kind, at, from) {
  const total = kind === "end" && from != null && at != null ? tms(at) - tms(from) : null;
  return h("li", { class: `tl-item tl-edge${at ? " tl-edge-on" : ""}`, title: total > 0 ? _t("Tempo total: {0}", runFor(total)) : null },
    h("span", { class: "tl-dot", "aria-hidden": "true" }),
    h("div", { class: "tl-body" }, h("p", { class: "tl-title", text: kind === "start" ? _t("Início") : _t("Pronto") })),
    h("span", { class: "tl-side" }, tmWhen(at)));
}
/** A list of marks with their end times, joined by how long each took (from the previous end, or from Início). */
function withGaps(rows, start) {
  const out = [];
  let prev = start;
  for (const r of rows) {
    if (r.since != null) prev = r.since;
    if (r.gap !== false && prev != null && (r.end != null || r.live)) out.push(tmGap(prev, r.live ? null : r.end, { done: !r.live }));
    out.push(r.el);
    if (r.end != null) prev = r.end;
    else if (r.was != null) prev = r.was;
  }
  return out;
}
/** A row's time: when it started (running) or ended, and how long it ran, live while it runs. */
function parTime(x, running) {
  const at = running ? x.start : x.end || x.last || x.start;
  if (!at) return null;
  const from = x.start ? new Date(x.start).getTime() : null;
  const to = running ? Date.now() : new Date(x.end || x.last || x.start).getTime();
  const tip = [x.start ? _t("Começou {0}", fullWhen(x.start)) : null, !running && x.end ? _t("Terminou {0}", fullWhen(x.end)) : null].filter(Boolean).join("\n");
  return h("span", { class: "par-time xs muted", title: tip },
    h("span", { "data-when": at, text: smartWhen(at) }),
    from != null ? h("span", { class: "par-dur" }, icon("clock", "icon-sm"), h("span", running ? { "data-dur": String(from), text: runFor(to - from) } : { text: runFor(to - from) })) : null);
}
const PAR_STATE = { running: _t("trabalhando"), ok: _t("concluído"), fail: _t("falhou"), stopped: _t("interrompido") };
function agentRow(ag, st) {
  const n = ag.actions.length;
  const doing = st === "running" ? [...ag.actions].reverse().find((a) => a.status === "running") : null;
  const result = st === "ok" || st === "fail" ? agentLine(ag, "agent_result") : null;
  const sub = st === "running" ? (doing ? _t("agora: {0}", doing.doing) : _t("Começando…"))
    : result || (st === "fail" && ag.detail ? oneLine(ag.detail).slice(0, 160) : ag.note ? oneLine(ag.note).slice(0, 160) : PAR_STATE[st]);
  const label = agentLabel(ag);
  const tip = [label !== ag.desc ? ag.desc : null, `${n} ${n === 1 ? _t("ação") : _t("ações")}`].filter(Boolean).join(" · ");
  return h("li", { class: `par-row par-${st}`, title: tip }, st === "running" ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon(st === "ok" ? "check-circle" : st === "fail" ? "x-circle" : "minus-circle", "icon-sm"),
    h("span", { class: "par-main" }, h("span", { class: "small", text: label }), h("span", { class: "xs muted", text: sub })),
    parTime(ag, st === "running"));
}
function jobRow(j, st) {
  return h("li", { class: `par-row par-${st}` }, st === "running" ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon({ ok: "check-circle", fail: "x-circle", killed: "minus-circle", unknown: "clock" }[st], "icon-sm"),
    h("span", { class: "par-main" }, h("span", { class: "small", text: j.desc.doing === "Rodando um comando" ? _t("Comando") : j.desc.doing }), commandLine(j.cmd, `job|${j.id}`, "xs muted", j.ref),
      h("span", { class: "xs muted", text: _t("Segundo plano · {0}{1}", st === "unknown" ? _t("sem notícia desde o fim do passo") : JOB_STATE[st], j.code && j.code !== "0" ? _t(" (saída {0})", j.code) : "") })),
    parTime(j, st === "running"));
}
/** Groups opened or closed by hand, by step: they stay so while the live page redraws. */
const parOpen = new Map();
/**
 * What runs beside the main line: subagents and background commands. Those running come first (newest
 * started on top), then those done (newest ended on top), each group with its count; the done ones start closed.
 */
function parallelPanel(sum, live, stepId) {
  const time = (x) => new Date(x || 0).getTime();
  const run = [], done = [];
  for (const ag of sum.agents) {
    const st = ag.status === "running" && !live ? "stopped" : ag.status;
    (st === "running" ? run : done).push({ at: st === "running" ? time(ag.start) : time(ag.end || ag.last), row: () => agentRow(ag, st), fail: st === "fail" });
  }
  for (const j of sum.jobs) {
    const st = j.status === "running" && !live ? "unknown" : j.status;
    (st === "running" ? run : done).push({ at: st === "running" ? time(j.start) : time(j.end || j.last), row: () => jobRow(j, st), fail: st === "fail" });
  }
  if (!run.length && !done.length) return null;
  const newest = (a, b) => b.at - a.at;
  const group = (key, rows, title, openByDefault) => {
    if (!rows.length) return null;
    const k = `${stepId}:${key}`;
    const d = disclosure(h("span", { class: "par-head" }, title), h("ul", { class: "par-list" }, ...rows.sort(newest).map((r) => r.row())), { open: parOpen.has(k) ? parOpen.get(k) : openByDefault });
    d.classList.add("par-group");
    d.addEventListener("toggle", () => parOpen.set(k, d.open));
    return d;
  };
  const fails = done.filter((r) => r.fail).length;
  return h("section", { class: "parallel", "aria-label": _t("Em paralelo") },
    group("run", run, _t("Rodando agora · {0}", run.length), true),
    group("done", done, h("span", {}, _t("Concluídos · {0}", done.length), fails ? h("span", { class: "text-danger", text: ` · ${fails === 1 ? _t("1 falhou") : _t("{0} falharam", fails)}` }) : null), false));
}
const oneLine = (t) => String(t || "").replace(/\s+/g, " ").trim();
/** Commands opened by hand; they stay open while the live page redraws. */
const openCommands = new Set();
/**
 * A command in one line. When it is cut (or has more lines), a chevron opens it whole, lines kept;
 * a click on the cut line opens it too. Opened, "Me explique" asks Claude what it does (`explainRef`: "<stepId>/<seq>").
 */
function commandLine(cmd, key, cls = "tl-meta", explainRef = null) {
  const full = String(cmd || ""), short = oneLine(full);
  const wrap = h("div", { class: "cmd" });
  const render = () => {
    const open = openCommands.has(key);
    const toggle = () => { open ? openCommands.delete(key) : openCommands.add(key); render(); };
    const label = open ? _t("Recolher o comando") : _t("Ver o comando inteiro");
    const chev = h("button", { type: "button", class: "btn btn-ghost btn-sm btn-icon cmd-toggle", "aria-expanded": String(open), title: label, "aria-label": label, onclick: toggle }, icon("chevron-down", "icon-sm"));
    const text = open ? h("pre", { class: "cmd-full mono", text: full })
      : h("p", { class: `${cls} mono cmd-line`, title: short, text: short, onclick: () => { if (!chev.hidden) toggle(); } });
    wrap.classList.toggle("cmd-open", open);
    wrap.replaceChildren(...[h("div", { class: "cmd-row" }, text, chev), open && explainRef ? commandExplain(explainRef, render) : null].filter(Boolean));
    // A short command that fits needs no chevron; this is known only once it is on the page.
    if (!open && !full.includes("\n")) { chev.hidden = true; requestAnimationFrame(() => { if (text.scrollWidth > text.clientWidth + 1) { chev.hidden = false; text.classList.add("cmd-cut"); } }); }
    else if (!open) text.classList.add("cmd-cut");
  };
  render();
  return wrap;
}
/** "Me explique" under an opened command: Claude says what it does, in plain words (kept on the server). */
function commandExplain(ref, rerender) {
  const pid = state.project.id, key = `${pid}:command:${ref}:detail`;
  const known = summaryCache.get(key);
  if (known === undefined) {
    return h("div", {}, btn(_t("Me explique"), () => {
      const job = api("GET", `/api/projects/${pid}/summary/command?detail=1&ref=${encodeURIComponent(ref)}`).then((r) => r.text || false, () => false);
      summaryCache.set(key, job);
      job.then((text) => { summaryCache.set(key, text); for (const f of commandRedraw.get(key) || []) f(); commandRedraw.delete(key); });
      rerender();
    }, { variant: "ghost", size: "sm", ic: "sparkle" }));
  }
  if (known instanceof Promise) {
    // The live page may redraw while Claude writes: whichever copy is on the page then gets the answer.
    commandRedraw.set(key, [...(commandRedraw.get(key) || []), rerender]);
    return h("div", { class: "ask-explain", "aria-busy": "true" }, icon("sparkle"), h("span", { class: "skeleton sk-line", style: "width:70%" }));
  }
  if (!known) return h("div", { class: "row" }, h("span", { class: "small muted grow", text: _t("Não foi possível explicar agora.") }),
    btn(_t("Tentar de novo"), () => { summaryCache.delete(key); rerender(); }, { variant: "ghost", size: "sm", ic: "refresh" }));
  return h("div", { class: "ask-explain cmd-explain" }, icon("sparkle"), h("div", { class: "md" }, mdBlocks(known)));
}
const commandRedraw = new Map();
function timelineItem(it, live) {
  if (it.type === "agent") return agentItem(it, live);
  if (it.type === "note") return h("li", { class: "tl-item tl-note" }, h("span", { class: "tl-dot", "aria-hidden": "true" }, icon("sparkle", "icon-sm")),
    h("div", { class: "tl-body" }, h("div", { class: "tl-say md" }, mdBlocks(it.text))), h("span", { class: "tl-side" }, tmWhen(it.at)));
  if (it.type === "problem") return h("li", { class: `tl-item tl-problem tl-${it.tone || "danger"}` }, h("span", { class: "tl-dot", "aria-hidden": "true" }, icon("alert", "icon-sm")),
    h("div", { class: "tl-body" }, h("p", { class: "tl-title", text: it.text }), it.detail ? h("p", { class: "tl-meta mono", text: it.detail }) : null), h("span", { class: "tl-side" }, tmWhen(it.at)));
  const status = it.status === "running" && !live ? "stopped" : it.status === "bg" ? "ok" : it.status;
  const meta = [];
  if (it.type === "group") {
    meta.push(h("div", { class: "tl-chips" }, ...it.actions.slice(0, 8).map((a) => a.change ? changeChip(a)
      : !(a.target || a.arg) ? null : h("span", { class: `chip${a.status === "fail" ? " chip-fail" : ""}`, title: a.arg, text: a.target || a.arg })),
      it.actions.length > 8 ? h("span", { class: "chip chip-more", text: `+${it.actions.length - 8}` }) : null));
    for (const a of it.actions.slice(0, 8)) if (a.change && openChanges.has(changeKey(a))) meta.push(changeBody(a));
  } else if (it.change) {
    if (openChanges.has(changeKey(it))) meta.push(changeBody(it));
  } else if (it.command) meta.push(commandLine(it.arg, `${it.owner || ""}|${it.at}|${it.arg.slice(0, 80)}`, "tl-meta", it.step && it.seq != null ? `${it.step}/${it.seq}` : null));
  if (it.status === "turned") meta.push(h("p", { class: "tl-meta", text: it.detail }));
  if (it.status === "fail" && (it.stderr || it.detail)) meta.push(h("p", { class: "tl-meta tl-fail-detail mono", text: it.stderr || it.detail }));
  return h("li", { class: `tl-item tl-${status}` },
    h("span", { class: "tl-dot", "aria-hidden": "true" }, status === "running" ? h("span", { class: "spinner" }) : icon(it.icon, "icon-sm")),
    h("div", { class: "tl-body" }, h("p", { class: "tl-title" }, ...toolBadges(it), itemTitle(it),
      status === "ok" ? h("span", { class: "visually-hidden", text: _t(" (concluído)") }) : null, status === "stopped" ? h("span", { class: "tl-stopped", text: _t("interrompido") }) : null,
      it.type !== "group" && it.change ? changeToggle(it) : null), ...meta),
    h("span", { class: "tl-side" }, status === "running" ? null : tmWhen(itemEnd(it)),
      status === "running" || status === "stopped" ? null : h("span", { class: `tl-status tl-status-${status}`, "aria-hidden": "true" }, icon(STATUS_ICON[status], "icon-sm"))));
}
// ── A run's edits, each one opened as a small diff in the story ──
const openChanges = new Set();
const changeKey = (a) => `${a.step}/${a.seq}`;
/** Redraws the story of the step an element belongs to (after opening or closing an edit). */
function redrawStory(el) {
  const box = el && el.closest("[data-visual]");
  if (box) fillTimeline(box, state.steps.get(box.dataset.visual) || box._step);
}
function flipChange(a, el) {
  const k = changeKey(a);
  if (openChanges.has(k)) openChanges.delete(k); else openChanges.add(k);
  redrawStory(el);
}
/** A rewritten file: the run kept no "before", so its changes come from git. */
const rewrite = (a) => a.change.k === "write";
function openRewrite(a) {
  const s = state.steps.get(a.step);
  fileChangesDialog({ prefer: s && s.taskKey ? `task:${s.taskKey}` : null, path: a.change.p });
}
/** "+2 −1" and an arrow that opens (or closes) the edit under it. */
function changeToggle(a) {
  const open = openChanges.has(changeKey(a));
  const label = rewrite(a) ? _t("Ver as mudanças de {0}", base(a.change.p)) : open ? _t("Esconder a mudança") : _t("Ver a mudança");
  return h("button", { type: "button", class: "tl-change", title: label, "aria-label": label, "aria-expanded": rewrite(a) ? null : String(open),
    onclick: (e) => rewrite(a) ? openRewrite(a) : flipChange(a, e.currentTarget) },
    lineStat(a.change.a, a.change.d), icon(rewrite(a) ? "branch" : open ? "chevron-down" : "chevron-right", "icon-sm"));
}
/** A file in "Changed N files": its name and lines; a click opens its edit below. */
function changeChip(a) {
  const open = openChanges.has(changeKey(a));
  return h("button", { type: "button", class: `chip chip-btn${open ? " is-open" : ""}${a.status === "fail" ? " chip-fail" : ""}`, title: a.change.p, "aria-expanded": rewrite(a) ? null : String(open),
    onclick: (e) => rewrite(a) ? openRewrite(a) : flipChange(a, e.currentTarget) },
    h("span", { class: "chip-name", text: a.target || a.arg }), lineStat(a.change.a, a.change.d));
}
/** The edit itself: what was there and what came in, with the changed words marked. */
function changeBody(a) {
  const c = a.change;
  const notes = [];
  if (c.x > 1) notes.push(_t("A troca foi feita em {0} lugares.", c.x));
  if (c.cut) notes.push(_t("Trecho longo: mostrando só o começo."));
  let rows = c.k === "new" ? (c.n || "").replace(/\n$/, "").split("\n").map((t) => ({ t: "add", text: t })) : lineDiff(c.o || "", c.n || "");
  if (rows.length > 300) { rows = rows.slice(0, 300); notes.push(_t("Mostrando as primeiras 300 linhas.")); }
  return h("div", { class: "tl-diff" }, miniDiff(rows, notes.join(" ")));
}
/** One file's changes in a source (`prefer`: a task's copy), in the changes dialog. */
async function fileChangesDialog({ prefer, path }) {
  const pid = state.project.id;
  changesDialog({ eyebrow: _t("Mudanças"), title: path.split("/").pop(), load: async () => {
    const s = await api("GET", `/api/projects/${pid}/files/sources?${new URLSearchParams(prefer ? { prefer } : {})}`);
    return api("GET", `/api/projects/${pid}/files/changes?${new URLSearchParams({ source: s.selected, path })}`);
  }, prefer });
}
/** What a step changed: a task's whole diff (live while it runs); for other steps, the edits in its story. */
function stepChanges(s) {
  if (s.taskKey) {
    const t = (state.lifecycle && (state.lifecycle.plan || []).find((x) => x.key === s.taskKey)) || { key: s.taskKey, title: stepLabel(s) };
    return taskChanges(t);
  }
  const sum = summarizeEvents(s.events, s.stepId);
  const edits = [];
  const walk = (list) => { for (const a of list) { if (a.type === "group" || a.type === "agent") walk(a.actions); else if (a.change) edits.push(a); } };
  walk(sum.items);
  changesDialog({ eyebrow: stepLabel(s), title: _t("Mudanças desta execução"), load: async () => ({ list: edits }) });
}
/** Totals in one line of chips: what the step did, at a glance. */
function statChips(sum, s, onFailures) {
  const st = sum.stats, chips = [];
  if (st.commands) chips.push([`${st.commands} ${st.commands === 1 ? _t("comando") : _t("comandos")}`, "play"]);
  if (st.read) chips.push([`${st.read} ${st.read === 1 ? _t("arquivo lido") : _t("arquivos lidos")}`, "file"]);
  const ch = changeTotals(sum, s);
  if (ch.files) chips.push([`${ch.files} ${ch.files === 1 ? _t("arquivo alterado") : _t("arquivos alterados")}`, "changes", ch]);
  if (st.searches) chips.push([`${st.searches} ${st.searches === 1 ? _t("busca") : _t("buscas")}`, "list"]);
  if (sum.agents.length) chips.push([`${sum.agents.length} ${sum.agents.length === 1 ? _t("subagente") : _t("subagentes")}`, "users"]);
  if (sum.jobs.length) chips.push([_t("{0} em segundo plano", sum.jobs.length), "clock"]);
  if (st.failures) chips.push([_t("{0} {1} no caminho", st.failures, st.failures === 1 ? _t("falha") : _t("falhas")), "alert"]);
  if (sum.finished) chips.push([money(sum.finished.cost), "tag"]);
  if (!chips.length) return null;
  return h("div", { class: "stat-chips" }, ...chips.map(([t, ic, ch]) => ic === "alert" && onFailures
    ? h("button", { type: "button", class: "stat-chip stat-warn stat-go", title: _t("Ir para a próxima falha"), onclick: onFailures }, icon(ic, "icon-sm"), t)
    : ic === "changes" ? h("button", { type: "button", class: "stat-chip stat-go stat-changes", title: _t("Ver o que mudou"), onclick: () => stepChanges(state.steps.get(s.stepId) || s) },
      icon("file", "icon-sm"), t, lineStat(ch.add, ch.del))
    : h("span", { class: `stat-chip${ic === "alert" ? " stat-warn" : ""}` }, icon(ic, "icon-sm"), t)));
}
/** Files a step changed and their lines: the server's totals for the whole run, else the lines loaded. */
function changeTotals(sum, s) {
  const c = s && s.changes;
  if (c && (c.paths.length || c.add || c.del)) return { files: c.paths.length, add: c.add, del: c.del };
  return { files: sum.stats.changed.size, add: sum.stats.add, del: sum.stats.del };
}
/** The visual view of a step. `tail`: how many story items to show (the newest). */
function visualTimeline(s, { tail } = {}) {
  const box = h("div", { class: "visual", "data-visual": s.stepId, "data-tail": tail || "" });
  box._step = s;
  fillTimeline(box, s);
  return box;
}
function fillTimeline(box, s) {
  const sum = summarizeEvents(s.events, s.stepId);
  const live = isActive(s);
  const limit = Number(box.dataset.tail) || 0;
  const items = limit ? sum.items.slice(-limit) : sum.items;
  const hidden = sum.items.length - items.length;
  const kids = [statChips(sum, s, () => goToFailure(box, s)), parallelPanel(sum, live, s.stepId)];
  if (!sum.items.length) kids.push(live ? tomWait(h("p", { class: "small muted", "data-progress": s.stepId, text: progressText(s) || _t("Começando…") }), { mood: progressOf(s)?.phase === "writing" ? "tom-working" : "tom-thinking", live: false }) : h("p", { class: "small muted", text: _t("Nenhuma ação registrada.") }));
  else {
    // Início and Pronto bound the story; with the start hidden, the time counts from the last hidden item.
    const from = hidden ? sum.items.slice(0, hidden).reduce((m, it) => itemEnd(it) ?? m, null) : s.createdAt;
    kids.push(h("ol", { class: "timeline", "aria-label": _t("O que {0} fez", stepLabel(s)) },
      hidden ? h("li", { class: "tl-item tl-more" }, h("span", { class: "tl-dot", "aria-hidden": "true" }), h("div", { class: "tl-body" }, h("p", { class: "xs muted", text: `${hidden} ${hidden === 1 ? _t("etapa anterior") : _t("etapas anteriores")}` }))) : null,
      hidden || !s.createdAt ? null : tlEdge("start", s.createdAt),
      ...storyRows(items, from, live),
      !live && s.finishedAt ? tmGap(items.reduce((m, it) => itemEnd(it) ?? m, from), s.finishedAt) : null,
      !live && s.finishedAt ? tlEdge("end", s.finishedAt, s.createdAt) : null));
    if (live && progressOf(s)) kids.push(progressLine(s));
  }
  box.replaceChildren(...kids.filter(Boolean));
}
/** "N falhas no caminho": each click shows the next failure, opening the subagents they are in and the whole story. */
function goToFailure(box, s0) {
  const s = state.steps.get(s0.stepId) || s0;
  const sum = summarizeEvents(s.events, s.stepId);
  const inside = (ag) => ag.status === "fail" || ag.actions.some((a) => a.status === "fail" || (a.type === "agent" && inside(a)));
  for (const ag of sum.agents) if (inside(ag)) state.openAgents.add(ag.id);
  box.dataset.tail = "";
  fillTimeline(box, s);
  const fails = [...box.querySelectorAll(".timeline .tl-fail")];
  if (!fails.length) return;
  const i = (Number(box.dataset.failAt) || 0) % fails.length;
  box.dataset.failAt = String(i + 1);
  const el = fails[i];
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.remove("tl-flash"); void el.offsetWidth; el.classList.add("tl-flash");
}
/** A step's result as a readable summary; the raw JSON only in the detailed mode. */
const OUTPUT_KEYS = { title: _t("Título"), summary: _t("Resumo"), sections: _t("Seções"), open_questions: _t("Perguntas em aberto"), questions: _t("Perguntas"), confidence: _t("Confiança"), ready: _t("Pronto"), findings: _t("Achados"), score: _t("Nota"), overall: _t("Nota"), passed: _t("Passou"), version: _t("Versão"), tasks: _t("Tarefas"), releases: "Releases", milestones: _t("Marcos"), notes: _t("Notas"), files: _t("Arquivos"), commit: "Commit", tag: "Tag", risks: _t("Riscos"), decision: _t("Decisão"), reason: _t("Motivo") };
function humanKey(k) { if (OUTPUT_KEYS[k]) return OUTPUT_KEYS[k];
  const t = k.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); }
function humanValue(v) {
  if (v === null || v === undefined) return h("span", { class: "muted", text: "–" });
  if (typeof v === "boolean") return v ? badge("done", _t("sim")) : badge("pending", _t("não"));
  if (typeof v === "number") return h("span", { class: "num", text: v > 0 && v < 1 ? `${Math.round(v * 100)}%` : String(v).replace(".", DECIMAL) });
  if (typeof v === "string") return h("span", { text: v.length > 240 ? v.slice(0, 240) + "…" : v });
  if (Array.isArray(v)) {
    if (!v.length) return h("span", { class: "muted", text: _t("nenhum") });
    const names = v.map((x) => typeof x === "string" ? x : x && (x.title || x.key || x.name || x.label)).filter(Boolean);
    return h("span", {}, h("strong", { class: "num", text: String(v.length) }), " ", v.length === 1 ? "item" : _t("itens"),
      names.length ? h("div", { class: "tl-chips", style: "margin-top:var(--space-1)" }, ...names.slice(0, 6).map((n) => h("span", { class: "chip", text: String(n).slice(0, 60) })), names.length > 6 ? h("span", { class: "chip chip-more", text: `+${names.length - 6}` }) : null) : null);
  }
  return h("span", { class: "muted", text: _t("{0} campos", Object.keys(v).length) });
}
function outputView(out) {
  if (out === undefined) return null;
  if (state.verbose) return codeBlock(JSON.stringify(out, null, 2));
  if (!out || typeof out !== "object") return h("p", { class: "small", text: String(out) });
  // A document Claude wrote (prd_markdown, plan_markdown...) is shown formatted; the summary too.
  const doc = Object.entries(out).find(([k, v]) => /_markdown$/.test(k) && typeof v === "string" && v.trim());
  const isMd = (k, v) => typeof v === "string" && (k === "summary" || /_markdown$/.test(k));
  const entries = Object.entries(out).filter(([k, v]) => !(typeof v === "string" && (v.length > 2000 || /_markdown$/.test(k))));
  const kv = h("dl", { class: "kv" }, ...entries.flatMap(([k, v]) => [h("dt", { text: humanKey(k) }), h("dd", {}, isMd(k, v) ? mdView(v) : humanValue(v))]));
  return doc ? h("div", { class: "stack" }, h("div", { class: "summary md-box" }, mdView(doc[1], { maxHeight: 360 })), kv) : kv;
}

// ── Queue ──
// Why a step has not started, in words, and whether the person needs to look at the agent at all.
function waitReason(s) {
  const host = (s.machine && s.machine.hostname) || _t("atribuída");
  const live = s.live || {};
  if (s.machine && s.machine.revoked) return { tone: "danger", agent: false, text: _t("O agente {0} foi revogado. Mova o passo para outro agente do projeto ou cancele.", host) };
  if (live.line && live.line.agent) return { tone: "info", agent: false, text: _t("Esperando vaga no agente: {0} de {1} passos rodando nele agora; este é o {2}º da fila. Começa sozinho quando um terminar.", live.line.running, live.line.capacity, live.line.position) };
  if (live.line) return { tone: "info", agent: false, text: _t("Esperando vaga no servidor: {0} de {1} passos rodando agora; este é o {2}º da fila. Nada a fazer no agente: ele começa sozinho.", live.line.running, live.line.capacity, live.line.position) };
  if (s.state === "queued" && !live.machineOnline) {
    const since = live.machineOfflineSince || (s.machine && s.machine.lastSeen);
    return { tone: "warning", agent: true, text: _t("O agente {0} está offline{1}. O passo começa assim que ele voltar. Confira se o agente está rodando nela (autopilot-agent status) ou mova o passo para outro agente.", host, since ? _t(" desde {0}", fmtDate(since)) : "") };
  }
  return { tone: "info", agent: false, text: _t("Começando…") };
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
  const prio = btn(_t("Priorizar"), () => act(prio, async () => {
    const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/prioritize`);
    keepStep(r); scheduleRender();
  }, _t("Passo movido para o início da fila.")), { size: "sm", variant: "secondary", ic: "play" });
  row.append(prio);
  if (s.state === "queued") {
    const sel = h("select", { class: "select select-sm", "aria-label": _t("Mover para o agente") }, h("option", { value: "", text: _t("Mover para…") }));
    sel.disabled = true;
    projectMachines(s.projectId).then((ms) => {
      for (const m of ms.filter((x) => x.id !== s.machineId)) sel.append(h("option", { value: m.id, text: `${m.hostname}${m.online ? " (online)" : " (offline)"}` }));
      sel.disabled = sel.options.length <= 1;
      if (sel.disabled) sel.title = _t("Não há outro agente atribuído a este projeto");
    });
    sel.addEventListener("change", async () => {
      if (!sel.value) return;
      const target = sel.options[sel.selectedIndex].text;
      const ok = await confirmDialog({ title: _t("Mover o passo de agente?"), text: _t("{0} vai rodar em {1}. Os arquivos do projeto naquele agente precisam estar em dia (o workspace de cada agente é dele).", stepLabel(s), target), ok: _t("Mover") });
      if (!ok) { sel.value = ""; return; }
      await act(sel, async () => {
        const r = await api("POST", `/api/projects/${s.projectId}/steps/${s.stepId}/reassign`, { machineId: sel.value });
        keepStep(r); scheduleRender();
      }, _t("Passo movido."));
    });
    row.append(sel);
  }
  const stop = stopButton(s);
  if (stop) row.append(stop);
  return row;
}
// The overview card: steps that have not started yet, why, for how long, and what can be done from here.
function queueCard() {
  // A message to the Cap. Tom says in its own box what it waits for.
  const waiting = [...state.steps.values()].filter((s) => inQueue(s) && !isPilotStep(s)).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  if (!waiting.length) return null;
  const stuck = waiting.some((s) => Date.now() - new Date(s.createdAt) > STUCK_MS);
  const c = card({ class: `queue${stuck ? " queue-stuck" : ""}` }, cardHead(h("h2", { class: "row" }, icon("clock"), _t("Na fila ({0})", waiting.length)),
    stuck ? h("span", { class: "badge badge-warning", text: _t("parado há mais de 5 min") }) : null));
  const list = h("ul", { class: "list" });
  for (const s of waiting.slice(0, 10)) {
    const why = waitReason(s);
    const old = Date.now() - new Date(s.createdAt) > STUCK_MS;
    list.append(h("li", { class: "stack-sm", style: "display:block;padding:var(--space-3) 0" },
      h("div", { class: "row" }, badge(s.state === "queued" ? "queued" : "pending", s.state === "queued" ? _t("na fila do agente") : _t("na fila do servidor")),
        h("strong", { text: stepLabel(s) }), h("span", { class: `xs ${old ? "text-warning" : "muted"}`, "data-since": s.createdAt, text: _t("há {0}", elapsed(s.createdAt)) })),
      h("p", { class: `small wait-why wait-${why.tone}`, text: why.text }),
      queueActions(s)));
  }
  c.append(list);
  return c;
}

// The overview card: what runs right now. Next to a board it is one line per run (the console is one click away);
// alone (conception, planning) it shows the end of the console too.
function nowRunning(board) {
  // A message of the Prompt or the Cap. Tom box runs in its own tab, not in the page's live card. A held step has its own card.
  const active = [...state.steps.values()].filter((s) => isActive(s) && !isPilotStep(s) && !inQueue(s) && !held(s)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (!active.length) return null;
  const c = card({ class: "now" }, cardHead(h("h2", {}, _t("Em execução")), board ? null : verboseSwitch()));
  for (const s of active.slice(0, 3)) {
    const waits = s.state === "waiting", doing = waits ? _t("Esperando sua resposta") : lastAction(s);
    c.append(h("div", { class: "stack-sm now-running" },
      h("div", { class: "now-line" },
        h("img", { class: "tom-wait-face", src: `/brand/ill/${waits ? "tom-thinking" : "tom-working"}.webp`, alt: "", decoding: "async" }),
        h("div", { class: "now-what" }, h("div", {}, h("strong", { text: stepLabel(s) }), " ", h("span", { class: "xs muted", "data-since": s.createdAt, text: _t("há {0}", elapsed(s.createdAt)) })),
          // The timeline already shows the current action; the one-liner stays for the raw console, a paused step and the board.
          waits || board || state.verbose ? h("p", { class: "small muted now-last", "data-last": s.stepId, text: doing }) : null),
        s.type === "write_mockup" ? mockupStepButton(s) : null, execButton({ title: stepLabel(s), ...runOf(s) }), stopButton(s)),
      idleWarning(s),
      board ? null : stepActivity(s, { tail: state.verbose ? 200 : 6 })));
  }
  if (active.length > 3) c.append(h("p", { class: "xs muted", text: _t("+{0} em andamento", active.length - 3) }));
  return c;
}
setInterval(() => {
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = _t("há {0}", elapsed(el.dataset.since));
  for (const el of document.querySelectorAll("[data-idle]")) updateIdle(el);
  for (const el of document.querySelectorAll(".progress-line[hidden]")) {
    const s = state.steps.get(el.dataset.progress), p = s && progressOf(s);
    if (!p || briefThought(p)) continue;
    el.hidden = false;
    for (const last of document.querySelectorAll(`[data-last="${s.stepId}"]`)) last.textContent = lastAction(s);
  }
  for (const el of document.querySelectorAll("[data-run]")) el.textContent = shortTime(Date.now() - Number(el.dataset.run));
  for (const el of document.querySelectorAll("[data-dur]")) el.textContent = runFor(Date.now() - Number(el.dataset.dur));
  for (const el of document.querySelectorAll("[data-when]")) el.textContent = smartWhen(el.dataset.when);
}, 1000);

// ── Execution of one item ──
// There is no list of every step: each item (stage, task, release, review, gate) has an icon that opens
// its own executions here, newest first, live while they run.
const STEPS_LIMIT = 20;
/** One step: status line, and on open its error, queue reason, timeline or console, result and traffic. */
// ── Steps in memory ──
// Lists bring each step with its last few log lines; an opened step loads its latest lines
// (the server keeps the rest a page at a time). Old finished steps leave memory.
const STEPS_KEPT = 150;
/**
 * A step from the server replaces the one in memory, keeping the older log lines already loaded. Lines missed
 * in between (the page was offline) leave a hole: the older ones go, and come back by "Carregar linhas anteriores".
 */
function keepStep(s) {
  const before = state.steps.get(s.stepId);
  if (before && before.events.length) {
    const seen = new Set(s.events.map((e) => e.seq));
    // A pushed header brings one line only, which may come ahead of the lines before it: that is no hole.
    const hole = s.events.length > 1 && s.events[0].seq > before.events[before.events.length - 1].seq + 1;
    const older = hole ? [] : before.events.filter((e) => !seen.has(e.seq));
    if (older.length) s.events = [...older, ...s.events].sort((a, b) => a.seq - b.seq);
  }
  // The server's clock is not this page's: when the phase was first seen here is kept.
  const progress = s.live && s.live.progress, was = before && before.live && before.live.progress;
  if (progress) s.live.progress = { ...progress, seen: was && was.phase === progress.phase && was.since === progress.since ? was.seen : Date.now(), heard: Date.now() };
  if (before && before.eventCount > (s.eventCount || 0)) s.eventCount = before.eventCount;
  state.steps.set(s.stepId, s);
  if (s.modelChoice && s.modelChoice.from !== null && s.modelChoice.work !== "build" && s.taskKey && isActive(s)) {
    firstTime("first.escalation", _t("A revisão não passou. Troquei para um modelo mais forte para corrigir; você não precisa fazer nada."), { label: _t("Ver a execução"), onclick: () => stepsDialog({ stepId: s.stepId, title: s.taskKey }) }, "working");
  }
  if (state.steps.size > STEPS_KEPT + 50) pruneSteps();
  return s;
}
function pruneSteps() {
  const shown = new Set((state.stepsDialog && state.stepsDialog.ids) || []);
  const done = [...state.steps.values()].filter((s) => !isActive(s) && s.state !== "queued" && !shown.has(s.stepId)).sort(byNewest);
  for (const s of done.slice(STEPS_KEPT)) state.steps.delete(s.stepId);
}
const fullLoads = new Set();
/** Step → what was missing when it was last loaded: the same hole is not asked for twice. */
const loadedFor = new Map();
/** An opened step without all its latest log lines (it came from a list, or one was lost on the way): loads them. */
function loadFullStep(s) {
  const missing = missingLines(s);
  if (!missing || fullLoads.has(s.stepId) || loadedFor.get(s.stepId) === missing) return;
  fullLoads.add(s.stepId);
  loadedFor.set(s.stepId, missing);
  api("GET", `/api/projects/${s.projectId}/steps/${s.stepId}`).then((full) => {
    const kept = keepStep(full);
    // Wherever it shows: the timelines on the page, the executions' dialog and the run inside a task.
    for (const box of document.querySelectorAll(`[data-visual="${s.stepId}"]`)) fillTimeline(box, kept);
    refreshStepsDialog();
  }).catch(() => loadedFor.delete(s.stepId)).finally(() => fullLoads.delete(s.stepId));
}
/** "The last N of M lines" with a button for the lines before them. */
function olderLines(s) {
  const total = s.eventCount || 0;
  // An old execution's log was compacted: its last lines and its errors are what is left.
  const compacted = s.eventsDropped ? h("p", { class: "xs muted", text: _t("Execução antiga: o registro guarda só as últimas linhas e os erros.") }) : null;
  if (total <= s.events.length) return compacted;
  const b = btn("", () => act(b, async () => {
    const cur = state.steps.get(s.stepId) || s;
    const first = cur.events.length ? cur.events[0].seq : 2147483647;
    const r = await api("GET", `/api/projects/${s.projectId}/steps/${s.stepId}/events?before=${first}&limit=1000`);
    const seen = new Set(cur.events.map((e) => e.seq));
    cur.events = [...r.events.filter((e) => !seen.has(e.seq)), ...cur.events];
    if (!r.events.length) cur.eventCount = cur.events.length;
    refreshStepsDialog();
  }), { size: "sm", variant: "ghost", ic: "plus", title: _t("Carregar linhas anteriores"), ariaLabel: _t("Carregar linhas anteriores") });
  return h("div", { class: "stack-sm" }, compacted, h("div", { class: "row xs muted" }, h("span", { text: _t("Mostrando as últimas {0} de {1} linhas do registro.", s.events.length, total) }), b));
}
function stepEntry(s, { open: openDefault } = {}) {
  const out = outputView(s.output);
  const details = [];
  const errTitle = { timed_out: _t("O passo esgotou o tempo"), cancelled: _t("O passo foi cancelado") }[s.state] || _t("O passo falhou");
  if (s.error) details.push(h("div", { class: `alert ${s.state === "failed" ? "alert-danger" : "alert-warning"}` }, icon("alert"), h("div", { class: "alert-body" }, h("span", { class: "alert-title", text: errTitle }), h("span", { class: `small${state.verbose ? " mono" : ""}`, style: "white-space:pre-wrap;word-break:break-word", text: state.verbose ? s.error : s.error.split("\n")[0].slice(0, 300) }), credentialFix(s.error))));
  if (inQueue(s)) { const why = waitReason(s); details.push(h("div", { class: "stack-sm" }, h("p", { class: `small wait-why wait-${why.tone}`, text: why.text }), queueActions(s))); }
  const why = modelWhyLine(s);
  if (why) details.push(why);
  details.push(h("div", { class: "stack-sm" }, h("div", { class: "row" }, h("span", { class: "eyebrow grow", text: isActive(s) ? _t("Ao vivo") : _t("Execução") }), inQueue(s) ? null : stopButton(s), retryButton(s)),
    idleWarning(s), olderLines(s), stepActivity(s, { tall: true })));
  if (out) details.push(h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: _t("Resultado") }), out));
  const tr = trafficBlock(s.traffic || (s.live && s.live.traffic));
  if (tr) details.push(tr);
  const took = isActive(s) || s.state === "queued" ? h("span", { class: "xs muted", "data-since": s.createdAt, text: _t("há {0}", elapsed(s.createdAt)) }) : s.finishedAt ? h("span", { class: "xs muted", text: _t("levou {0}", elapsed(s.createdAt, s.finishedAt)) }) : null;
  // Tests count their rounds: each correction runs them again.
  const tries = Math.max(s.attempt, (s.stage === "qa_gate" && s.input && s.input.round) || 1);
  const summary = h("span", { class: "row grow" }, inQueue(s) && s.state !== "queued" ? badge("queued", _t("na fila do servidor")) : badge(s.state, STEP_STATE[s.state] || s.state), h("strong", { class: "small", text: stepLabel(s) }),
    h("span", { class: "xs muted", text: fmtDate(s.createdAt) }), took, tries > 1 ? h("span", { class: "badge badge-muted", text: _t("tentativa {0}", tries) }) : null,
    s.gatePassed === null || s.gatePassed === undefined ? null : s.gatePassed ? badge("passed", _t("passou")) : badge("notpassed", _t("não passou")));
  // What the reader opens or closes stays so across live updates.
  const open = state.openSteps.has(s.stepId) ? state.openSteps.get(s.stepId) : openDefault || isActive(s) || s.state === "queued";
  const d = disclosure(summary, details, { open });
  if (open) loadFullStep(s);
  d.addEventListener("toggle", () => { state.openSteps.set(s.stepId, d.open); if (d.open) loadFullStep(s); });
  return h("li", { style: "display:block" }, d);
}
/**
 * The icon that opens an item's executions. `query` filters the project's steps (stage, task, release);
 * `stepId` opens one step.
 */
function execButton({ title, query, stepId }) {
  return btn("", () => stepsDialog({ title, query, stepId }), { variant: "ghost", size: "sm", ic: "activity", title: _t("Ver execução"), ariaLabel: _t("Ver execução{0}", title ? ": " + title : "") });
}
async function stepsDialog({ title, query, stepId }) {
  const pid = state.project.id;
  let d = $("stepsDialog");
  if (!d) {
    d = h("dialog", { class: "dialog dialog-wide", id: "stepsDialog", "aria-labelledby": "stepsDialogTitle" });
    d.addEventListener("close", () => { state.stepsDialog = null; });
    document.body.append(d);
  }
  const view = { pid, title, ids: null, total: 0, error: null };
  state.stepsDialog = view;
  const load = async () => {
    view.error = null; view.ids = null; fillStepsDialog();
    try {
      if (stepId) {
        const s = await api("GET", `/api/projects/${pid}/steps/${stepId}`);
        keepStep(s);
        view.ids = [s.stepId]; view.total = 1;
        if (!view.title) view.title = stepLabel(s);
      } else {
        const qs = new URLSearchParams({ ...query, limit: String(STEPS_LIMIT) });
        const r = await api("GET", `/api/projects/${pid}/steps?${qs}`);
        for (const s of r.items) keepStep(s);
        view.ids = r.items.map((s) => s.stepId); view.total = r.total; view.loaded = r.items.length;
        view.query = query;
      }
    } catch (e) { view.error = e; }
    view.retry = load;
    if (state.stepsDialog === view) fillStepsDialog();
  };
  view.retry = load;
  if (!d.open) d.showModal();
  load();
}
/** Draws the open dialog from the steps in memory (live updates call it through renderProject). */
function fillStepsDialog() {
  const v = state.stepsDialog;
  if (v && v.host) return fillTaskRun(v);
  const d = $("stepsDialog");
  if (!d || !v) return;
  const { x, head } = dialogHead(d, { title: v.title || _t("Execução"), id: "stepsDialogTitle" });
  head.firstElementChild.classList.add("grow");
  head.lastElementChild.before(verboseSwitch());
  const body = stepsList(v);
  const scroller = d.querySelector(".dialog-body");
  const top = scroller ? scroller.scrollTop : 0;
  const hadFocus = d.contains(document.activeElement) && document.activeElement.classList.contains("dialog-x");
  redrawRun(d, () => d.replaceChildren(head, h("div", { class: "dialog-body" }, body)));
  d.querySelector(".dialog-body").scrollTop = top;
  if (hadFocus || !scroller) x.focus();
}
/** An item's executions, newest first, from the steps in memory. */
function stepsList(v) {
  let body;
  if (v.error) body = errorCard(v.error, v.retry);
  else if (!v.ids) body = skeleton(4);
  else {
    // A new run of the same item (a retry, a new round) shows up on top while the dialog is open.
    if (v.query) {
      const q = v.query;
      for (const s of state.steps.values()) {
        if (v.ids.includes(s.stepId)) continue;
        const hit = (q.stage === "avulso" ? !s.stage : !q.stage || s.stage === q.stage) && (!q.task || s.taskKey === q.task) && (!q.release || s.releaseId === q.release) && (!q.milestone || s.milestoneId === q.milestone);
        if (hit) { v.ids.unshift(s.stepId); v.total += 1; }
      }
    }
    const steps = v.ids.map((id) => state.steps.get(id)).filter(Boolean).sort(byNewest);
    body = steps.length ? h("ul", { class: "list" }, ...steps.map((s, i) => stepEntry(s, { open: !v.collapsed && i === 0 })))
      : empty("activity", _t("Nada executado ainda"), null);
    if (v.total > steps.length) {
      const more = v.query ? btn("", () => moreSteps(v, more), { size: "sm", variant: "ghost", ic: "chevron-down", title: _t("Carregar mais execuções"), ariaLabel: _t("Carregar mais execuções") }) : null;
      body = h("div", { class: "stack-sm" }, body, h("div", { class: "row" }, h("p", { class: "xs muted", text: _t("Mostrando as {0} execuções mais recentes de {1}.", steps.length, v.total) }), more));
    }
  }
  return body;
}
/**
 * A task's executions inside its own dialog, under the details. While the task runs the dialog
 * follows the end of the run, until the reader scrolls up; a finished task's steps start closed.
 */
function taskRun(t, d) {
  const running = t.status === "doing";
  const host = h("section", { class: "stack-sm", "aria-labelledby": "taskRunTitle" });
  const v = { pid: state.project.id, title: t.title, ids: null, total: 0, error: null, query: { task: t.key }, host, follow: running, collapsed: !running };
  state.stepsDialog = v;
  const load = async () => {
    v.error = null;
    try {
      const r = await api("GET", `/api/projects/${v.pid}/steps?${new URLSearchParams({ task: t.key, limit: String(STEPS_LIMIT) })}`);
      for (const s of r.items) keepStep(s);
      v.ids = r.items.map((s) => s.stepId); v.total = r.total; v.loaded = r.items.length;
    } catch (e) { v.error = e; }
    if (state.stepsDialog === v) fillTaskRun(v);
  };
  v.retry = load;
  requestAnimationFrame(() => {
    const scroller = d.querySelector(".dialog-body");
    if (scroller) scroller.addEventListener("scroll", () => {
      if (v.filling || !running) return;
      // Following stops when the reader scrolls up from the end of the run, and starts again back at it.
      const end = taskRunEnd(v);
      v.follow = end ? end.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom < 64 : nearBottom(scroller);
    });
  });
  fillTaskRun(v);
  load();
  return host;
}
function fillTaskRun(v) {
  const d = $("taskDialog");
  const scroller = d && v.host.isConnected ? d.querySelector(".dialog-body") : null;
  const top = scroller ? scroller.scrollTop : 0;
  v.filling = true;
  redrawRun(v.host, () => v.host.replaceChildren(h("div", { class: "row" }, h("h3", { class: "grow", id: "taskRunTitle", text: _t("Execução") }), verboseSwitch()), stepsList(v)));
  if (scroller) scroller.scrollTop = top;
  followTaskRun(v);
  requestAnimationFrame(() => { followTaskRun(v); v.filling = false; });
}
/** The end of the running step's entry (the newest run is on top, older ones below it). */
function taskRunEnd(v) {
  const live = [...v.host.querySelectorAll("[data-visual], [data-console]")].find((el) => { const s = state.steps.get(el.dataset.visual || el.dataset.console); return s && isActive(s); });
  return live ? live.closest("li") || live : null;
}
/** Keeps the end of the running step in view while the reader has not scrolled away. */
function followTaskRun(v) {
  const d = $("taskDialog"), scroller = d && d.open ? d.querySelector(".dialog-body") : null;
  if (!scroller || !v.follow) return;
  const end = taskRunEnd(v);
  if (!end) return;
  v.filling = true;
  scroller.scrollTop += end.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + 16;
  requestAnimationFrame(() => { v.filling = false; });
}
/** The next page of an item's executions, older ones under the ones shown. */
async function moreSteps(v, button) {
  if (button) button.setAttribute("aria-busy", "true");
  try {
    const qs = new URLSearchParams({ ...v.query, limit: String(STEPS_LIMIT), offset: String(v.loaded || 0) });
    const r = await api("GET", `/api/projects/${v.pid}/steps?${qs}`);
    for (const s of r.items) { if (!v.ids.includes(s.stepId)) v.ids.push(s.stepId); keepStep(s); }
    v.loaded = (v.loaded || 0) + r.items.length; v.total = Math.max(v.total, r.total);
    if (state.stepsDialog === v) fillStepsDialog();
  } catch (e) { fail(e); }
  finally { if (button) button.removeAttribute("aria-busy"); }
}
/** Draws the executions on screen again: in their own dialog, or inside the task's. */
function refreshStepsDialog() {
  const v = state.stepsDialog, d = v && $(v.host ? "taskDialog" : "stepsDialog");
  if (d && d.open) fillStepsDialog();
}
const byNewest = (a, b) => new Date(b.createdAt) - new Date(a.createdAt);

// What the step's calls to its machine cost on the tunnel: total, and per operation in a table.
const OP_LABEL = { exec: _t("Comandos"), read_file: _t("Leituras"), write_file: _t("Gravações"), edit_file: _t("Edições"), grep: _t("Buscas (grep)"), explore: _t("Buscas no índice (explore)"), glob: _t("Listagens (glob)"), job_output: _t("Saída em segundo plano"), job_kill: _t("Parar comando"), workspace: "Workspace", stat: "Stat", mkdir: _t("Criar pasta"), remove: _t("Remover"), deploy: "Deploy", list_dir: _t("Listar pasta"), read_ref: _t("Ler da release"), grep_ref: _t("Buscar na release") };
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0).replace(".", DECIMAL)} KB`;
  return `${(n / 1024 / 1024).toFixed(1).replace(".", DECIMAL)} MB`;
}
function fmtMs(ms) { return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1).replace(".", DECIMAL)} s` : `${Math.round(ms / 60_000)} min`; }
function trafficBlock(t) {
  if (!t || !t.calls) return null;
  const line = _t("{0} chamada{1} · {2} enviados · {3} recebidos · {4} esperando o agente", t.calls, t.calls === 1 ? "" : "s", fmtBytes(t.sent), fmtBytes(t.received), fmtMs(t.ms)) +
    (t.saved ? _t(" · {0} poupados", fmtBytes(t.saved)) : "") + (t.compressed ? _t(" · túnel comprimido (valores antes da compressão)") : "");
  const rows = Object.entries(t.ops || {}).map(([op, o]) => h("tr", {}, td(_t("Operação"), OP_LABEL[op] || op), td(_t("Chamadas"), String(o.calls), "num"),
    td(_t("Enviados"), fmtBytes(o.sent), "num"), td(_t("Recebidos"), fmtBytes(o.received), "num"), td(_t("Poupados"), o.saved ? fmtBytes(o.saved) : "–", "num"), td(_t("Espera"), fmtMs(o.ms), "num")));
  if (!state.verbose) return h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: _t("Tráfego com o agente") }),
    h("div", { class: "stat-chips" }, h("span", { class: "stat-chip" }, icon("activity", "icon-sm"), _t("{0} chamada{1}", t.calls, t.calls === 1 ? "" : "s")),
      h("span", { class: "stat-chip" }, icon("server", "icon-sm"), _t("{0} trafegados", fmtBytes(t.sent + t.received))),
      t.saved ? h("span", { class: "stat-chip stat-good" }, icon("check", "icon-sm"), _t("{0} poupados", fmtBytes(t.saved))) : null,
      h("span", { class: "stat-chip" }, icon("clock", "icon-sm"), _t("{0} de espera", fmtMs(t.ms)))));
  return h("div", { class: "stack-sm" }, h("span", { class: "eyebrow", text: _t("Tráfego com o agente") }), h("p", { class: "small muted", text: line }),
    disclosure(h("span", { class: "small", text: _t("Por operação") }), table([_t("Operação"), { label: _t("Chamadas"), num: true }, { label: _t("Enviados"), num: true }, { label: _t("Recebidos"), num: true }, { label: _t("Poupados"), num: true }, { label: _t("Espera"), num: true }], rows)));
}

// ── Tab: settings ──
/**
 * "Add a person": a combobox over the server's people (WAI-ARIA 1.2 pattern: type to filter, arrows to move,
 * Enter to pick, Esc to close). Only people who already signed in are listed; who is already in is left out.
 * load(text) searches them on the server (with `member`, a few at a time), add(person) gives the access; `extra` sits beside the person.
 */
function peoplePicker({ load, add: addPerson, extra, submitLabel }) {
  const listId = "peopleList", inputId = "peopleInput";
  let people = null, chosen = null, active = -1, matches = [];
  const input = h("input", { class: "input", id: inputId, type: "text", role: "combobox", "aria-expanded": "false", "aria-controls": listId, "aria-autocomplete": "list", autocomplete: "off", placeholder: _t("Buscar por nome ou e-mail"), disabled: true });
  const list = h("ul", { class: "combo-list", id: listId, role: "listbox", "aria-label": _t("Pessoas"), hidden: true });
  const add = btn(submitLabel, null, { variant: "primary", type: "submit", ic: "plus", disabled: true });
  const hint = h("span", { class: "hint", id: "peopleHint", text: _t("Carregando a lista de pessoas…") });
  input.setAttribute("aria-describedby", "peopleHint");
  const norm = (t) => (t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const optionId = (i) => `peopleOpt${i}`;
  function open(show) { list.hidden = !show; input.setAttribute("aria-expanded", String(show)); if (!show) { active = -1; input.removeAttribute("aria-activedescendant"); } }
  function highlight(i) {
    active = i;
    for (const [j, li] of [...list.children].entries()) li.setAttribute("aria-selected", String(j === i));
    if (i >= 0 && list.children[i]) { input.setAttribute("aria-activedescendant", optionId(i)); list.children[i].scrollIntoView({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
  }
  function pick(p) {
    chosen = p; input.value = p.name; add.disabled = false; open(false);
    hint.textContent = `${p.name} · ${p.email}`;
  }
  // The server searches (it may have thousands of accounts); the latest answer wins.
  let asked = 0, timer = 0;
  function search(show) {
    const n = ++asked, q = input.value.trim();
    load(q).then((r) => {
      if (n !== asked) return;
      people = r; input.disabled = false;
      if (!q && !r.some((p) => !p.member)) hint.textContent = _t("Todas as pessoas do servidor já estão aqui.");
      else if (hint.textContent === _t("Carregando a lista de pessoas…")) hint.textContent = _t("Só aparecem pessoas que já entraram no Auto Pilot.");
      if (show) draw();
    }).catch((e) => { if (n === asked) { hint.textContent = _t("Não foi possível carregar a lista de pessoas."); fail(e); } });
  }
  function draw() {
    const q = norm(input.value.trim());
    matches = people.filter((p) => !p.member).slice(0, 20);
    list.replaceChildren(...(matches.length ? matches.map((p, i) => h("li", { id: optionId(i), role: "option", class: "combo-opt", "aria-selected": "false",
      onmousedown: (e) => { e.preventDefault(); pick(p); } },
      h("span", { class: "avatar", "aria-hidden": "true", text: initials(p.name) }), h("span", { class: "combo-text" }, h("span", { text: p.name }), h("span", { class: "xs muted", text: p.email }))))
      : [h("li", { class: "combo-empty xs muted", role: "presentation", text: q ? _t("Ninguém com esse nome ou e-mail.") : _t("Todas as pessoas do servidor já estão aqui.") })]));
    open(true); highlight(matches.length && q ? 0 : -1);
  }
  input.addEventListener("input", () => { chosen = null; add.disabled = true; hint.textContent = _t("Só aparecem pessoas que já entraram no Auto Pilot."); clearTimeout(timer); timer = setTimeout(() => search(true), 200); });
  input.addEventListener("focus", () => { if (people && !chosen) draw(); });
  input.addEventListener("blur", () => setTimeout(() => open(false), 100));
  input.addEventListener("keydown", (e) => {
    if (!people) return;
    if (e.key === "ArrowDown") { e.preventDefault(); if (list.hidden) draw(); highlight(Math.min(matches.length - 1, active + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); highlight(Math.max(0, active - 1)); }
    else if (e.key === "Enter" && !list.hidden && active >= 0) { e.preventDefault(); pick(matches[active]); }
    else if (e.key === "Escape" && !list.hidden) { e.preventDefault(); open(false); }
  });
  const form = h("form", { class: "stack", onsubmit: async (e) => {
    e.preventDefault();
    if (!chosen) { input.focus(); return; }
    const p = chosen;
    await act(add, () => addPerson(p));
  } },
    h("div", { class: "field" }, h("label", { class: "label", for: inputId, text: _t("Pessoa") }), h("div", { class: "combo" }, input, list), hint),
    extra || null,
    h("div", {}, add));
  search(false);
  return form;
}

/**
 * The project's folder on its agent: a combobox that suggests the folders the
 * agent already has (asked live, level by level as the person types "/"), and
 * accepts a new name, which is created on the agent only after a confirmation.
 */
function folderPicker(agentOf, initial) {
  const listId = "folderList", inputId = "folderInput", hintId = "folderHint";
  const input = h("input", { class: "input mono", id: inputId, type: "text", role: "combobox", "aria-expanded": "false", "aria-controls": listId,
    "aria-autocomplete": "list", "aria-describedby": hintId, autocomplete: "off", spellcheck: false, placeholder: _t("pasta-do-projeto"), value: initial });
  const list = h("ul", { class: "combo-list", id: listId, role: "listbox", "aria-label": _t("Pastas no agente"), hidden: true });
  const hint = h("span", { class: "hint", id: hintId });
  const cache = new Map(); // "<agent>|<parent>" -> Promise<listing>
  let matches = [], active = -1, seq = 0, timer = 0;
  const optionId = (i) => `folderOpt${i}`;
  const clean = (v) => v.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const split = (v) => { const i = v.lastIndexOf("/"); return i < 0 ? ["", v] : [v.slice(0, i + 1), v.slice(i + 1)]; };
  const norm = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const defaultHint = () => (input.value.trim() ? "" : _t("Escolha uma pasta só deste projeto."));

  function listing(agent, parent) {
    const k = `${agent.id}|${parent}`;
    if (!cache.has(k)) {
      const p = api("GET", `/api/machines/${agent.id}/folders?path=${encodeURIComponent(parent.replace(/\/$/, ""))}`);
      p.catch(() => cache.delete(k));
      cache.set(k, p);
    }
    return cache.get(k);
  }
  function open(show) { list.hidden = !show; input.setAttribute("aria-expanded", String(show)); if (!show) { active = -1; input.removeAttribute("aria-activedescendant"); } }
  function highlight(i) {
    active = i;
    for (const [j, li] of [...list.children].entries()) li.setAttribute("aria-selected", String(j === i));
    if (i >= 0 && list.children[i]) { input.setAttribute("aria-activedescendant", optionId(i)); list.children[i].scrollIntoView({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
  }
  let picked = () => {};
  function pick(name) {
    const [parent] = split(input.value.trim());
    input.value = parent + name;
    open(false);
    picked();
    hint.textContent = _t("Pasta que já existe no agente. Digite / para entrar nela.");
  }
  /** What the agent says about the folder being typed: suggestions and whether it is new. */
  async function draw() {
    const agent = agentOf(), mine = ++seq;
    if (!agent) { open(false); hint.textContent = _t("Escolha o agente para ver as pastas dele."); return; }
    if (!agent.online) { open(false); hint.textContent = _t("{0} está offline: não dá para ver as pastas agora.", agent.hostname); return; }
    const [parent, prefix] = split(input.value.trim());
    let r;
    try { r = await listing(agent, parent); }
    catch (e) {
      if (mine !== seq) return;
      open(false);
      hint.textContent = e.status === 404 && parent ? _t("A pasta {0} não existe no agente.", parent) : (e.message ? _t("Não foi possível ver as pastas: {0}.", e.message) : _t("Não foi possível ver as pastas do agente."));
      return;
    }
    if (mine !== seq) return;
    const q = norm(prefix);
    const all = r.exists ? r.folders : [];
    matches = all.filter((n) => norm(n).startsWith(q)).slice(0, 50);
    const exact = all.some((n) => n === prefix);
    list.replaceChildren(...matches.map((n, i) => h("li", { id: optionId(i), role: "option", class: "combo-opt", "aria-selected": "false",
      onmousedown: (e) => { e.preventDefault(); pick(n); } }, icon("folder"), h("span", { class: "mono", text: parent + n }))));
    open(matches.length > 0 && !(matches.length === 1 && exact) && document.activeElement === input);
    highlight(-1);
    const typed = clean(input.value);
    if (!typed) hint.textContent = _t("Escolha uma pasta só deste projeto dentro de {0}.", r.root);
    else if (!r.exists) hint.textContent = _t("Pasta nova: {0} ainda não existe. Ao salvar, você confirma a criação.", parent.replace(/\/$/, ""));
    else if (exact) hint.textContent = _t("Pasta que já existe no agente.");
    else if (prefix) hint.textContent = _t("Pasta nova: ao salvar, você confirma a criação no agente.");
    else hint.textContent = all.length ? _t("{0}{1} pastas aqui. Escolha uma ou digite um nome novo.", all.length, r.truncated ? "+" : "") : _t("Nenhuma pasta aqui ainda. Digite o nome da nova pasta.");
  }
  const later = () => { clearTimeout(timer); timer = setTimeout(draw, 150); };
  input.addEventListener("input", later);
  input.addEventListener("focus", later);
  input.addEventListener("blur", () => setTimeout(() => open(false), 100));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (list.hidden) { draw(); return; } highlight(Math.min(matches.length - 1, active + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); highlight(Math.max(0, active - 1)); }
    else if ((e.key === "Enter" || e.key === "Tab") && !list.hidden && active >= 0) { e.preventDefault(); pick(matches[active]); }
    else if (e.key === "Escape" && !list.hidden) { e.preventDefault(); open(false); }
  });
  hint.textContent = defaultHint();
  return {
    input,
    field: h("div", { class: "field" }, h("label", { for: inputId, text: _t("Pasta do projeto no agente") }), h("div", { class: "combo" }, input, list), hint),
    value: () => clean(input.value),
    onPick(fn) { picked = fn; },
    agentChanged() { cache.clear(); seq++; open(false); hint.textContent = defaultHint(); },
    /** True when the folder exists, or the person agreed to create it (and it was created). */
    async ensure(path) {
      const agent = agentOf();
      if (!agent || !agent.online) return true; // nothing to ask now: the agent makes it on the first step
      let r;
      try { r = await api("GET", `/api/machines/${agent.id}/folders?path=${encodeURIComponent(path)}`); }
      catch (e) { if (e.status === 409) return true; throw e; } // offline or an old agent: same as above
      if (r.notFolder) throw new Error(_t("{0} é um arquivo, não uma pasta", r.path));
      if (r.exists) return true;
      const ok = await confirmDialog({ title: _t("Criar a pasta no agente?"), text: _t("A pasta {0} não existe em {1}. Criar agora e usar como pasta do projeto?", r.path, agent.hostname), ok: _t("Criar pasta"), danger: false });
      if (!ok) { input.focus(); return false; }
      await api("POST", `/api/machines/${agent.id}/folders`, { path });
      cache.clear();
      toast(_t("Pasta {0} criada em {1}.", r.path, agent.hostname));
      hint.textContent = _t("Pasta que já existe no agente.");
      return true;
    },
  };
}

/** The agent that runs this project and the project's folder there. Only administrators choose it. */
function agentCard(pid, onSaved) {
  const box = card({ class: "stack" }, cardHead(_t("Agente")), skeleton(2));
  (async () => {
    let cur, agents = [];
    try {
      cur = (await api("GET", `/api/projects/${pid}/agent`)).agent;
      if (isAdmin()) agents = (await api("GET", "/api/machines")).filter((m) => !m.revoked_at);
    } catch (e) { box.lastChild.replaceWith(errorCard(e, () => renderProject(true))); return; }
    const where = (a) => (a.path || _t("a pasta liberada no agente"));
    if (!isAdmin()) {
      box.lastChild.replaceWith(cur
        ? h("p", { class: "small" }, h("strong", { text: cur.hostname }), _t(" · {0} · pasta ", cur.online ? "online" : "offline"), h("span", { class: "mono", text: where(cur) }))
        : h("p", { class: "small muted", text: _t("Nenhum agente escolhido. Um administrador escolhe o agente que roda este projeto.") }));
      return;
    }
    const sel = h("select", { class: "select" }, h("option", { value: "", text: _t("Nenhum") }),
      ...agents.map((a) => h("option", { value: a.id, text: `${a.hostname}${a.online ? "" : " (offline)"}`, selected: cur && cur.id === a.id })));
    const picker = folderPicker(() => agents.find((a) => a.id === sel.value), (cur && cur.path) || "");
    sel.addEventListener("change", () => picker.agentChanged());
    // Saved with the button, so a typed folder is never lost. Moving the project to another agent or folder
    // changes where the agent writes, so it asks first.
    let saved = { machineId: (cur && cur.id) || "", path: (cur && cur.path) || "" };
    const next = () => ({ machineId: sel.value, path: picker.value() });
    const dirty = () => { const n = next(); return n.machineId !== saved.machineId || n.path !== saved.path; };
    const saveBtn = btn(_t("Salvar"), () => save(), { variant: "primary", ic: "check" });
    // The folder only means something once an agent is chosen.
    const sync = () => { saveBtn.disabled = !dirty(); picker.field.hidden = !sel.value; };
    const save = async () => {
      const n = next();
      if (!dirty()) return;
      if (n.machineId && !n.path) { picker.input.focus(); toast(_t("Escolha uma pasta só deste projeto."), "error"); return; }
      if (saved.machineId && !(await confirmDialog({ title: _t("Mudar onde o projeto roda?"), text: _t("Os próximos passos passam a escrever no novo agente ou pasta. Os passos que estão rodando terminam onde começaram."), ok: _t("Mudar"), danger: false }))) return;
      await act(saveBtn, async () => {
        // A folder the agent does not have yet is created only after the person confirms it.
        if (n.machineId) await api("PUT", `/api/projects/${pid}/agent`, { machineId: n.machineId, path: n.path, check: true });
        if (n.machineId && !(await picker.ensure(n.path))) return;
        await api("PUT", `/api/projects/${pid}/agent`, { machineId: n.machineId || null, path: n.machineId ? n.path : null });
        saved = n;
        toast(_t("Salvo."));
        if (onSaved) onSaved();
      });
      sync();
    };
    sel.addEventListener("change", sync);
    picker.input.addEventListener("input", sync);
    picker.input.addEventListener("change", sync);
    picker.onPick(sync);
    picker.input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.defaultPrevented && dirty()) { e.preventDefault(); save(); } });
    sync();
    // With one agent there is nothing to choose: it is picked and only the folder shows.
    const one = agents.length === 1 && cur && cur.id === agents[0].id;
    const form = h("div", { class: "stack" },
      agents.length ? null : h("p", { class: "small row" }, _t("Nenhum agente pareado ainda."), iconLink("#/machines", "plus", _t("Adicionar agente"))),
      h("div", { class: "form-grid" }, one ? null : field(_t("Agente"), sel), picker.field),
      agents.length ? h("div", { class: "row" }, saveBtn) : null);
    box.lastChild.replaceWith(form);
  })();
  return box;
}

// Project settings, one subject per section (side menu under Configurações): #/p/<id>/settings/<section>.
const PROJECT_SETTINGS = [
  { id: "general", label: _t("Geral"), ic: "folder" },
  { id: "people", label: _t("Pessoas"), ic: "users", only: () => can("manage_people") },
  { id: "strategy", label: _t("Estratégia"), ic: "sparkle" },
  { id: "course", label: _t("Ajuste automático"), ic: "fuel" },
  { id: "execution", label: _t("Execução"), ic: "gauge" },
  { id: "permissions", label: _t("Permissões"), ic: "check-circle" },
  { id: "advanced", label: _t("Avançado"), ic: "settings" },
];
const settingsSections = () => PROJECT_SETTINGS.filter((x) => !x.only || x.only());
function settingsSection() {
  const list = settingsSections();
  return list.find((x) => x.id === state.route.section) || list[0];
}
function tabSettings(l) {
  if (!canManage()) return card({}, empty("settings", _t("Configurações restritas"), _t("Só quem gerencia o projeto muda as configurações dele.")));
  const sec = settingsSection();
  const body = { general: settingsGeneral, strategy: settingsStrategy, course: settingsCourse, people: settingsPeople, execution: settingsExecution, permissions: settingsPermissions, advanced: settingsAdvanced }[sec.id](l);
  return h("div", { class: "stack-lg settings-body" }, h("h2", { class: "h-section", text: sec.label }), ...[].concat(body).filter(Boolean));
}
/** The project's conventions ("Torre de Comando"): documents by subject that the AI consults and adds to. */
const CONVENTIONS = {
  rules: ["check-circle", _t("Regras"), _t("O que vale para todo o trabalho")],
  decisions: ["swap", _t("Decisões"), _t("O que foi decidido, por quê e o que foi descartado")],
  business: ["users", _t("Negócio"), _t("Termos e regras do negócio")],
  code: ["code", _t("Código"), _t("Padrões, nomes e ligações entre partes")],
  pitfalls: ["alert", _t("Armadilhas"), _t("O que já falhou e o que resolveu")],
  environment: ["terminal", _t("Ambiente"), _t("Serviços, comandos e testes que exigem cuidado")],
  quality: ["shield", _t("Qualidade"), _t("O que as revisões devolvem e o que é rejeitado")],
};
/** What the page showed last: it redraws at once when the project changes, without blinking. */
let conventionsSeen = null;
function tabConventions() {
  const pid = state.project.id;
  const box = h("div", { class: "stack-lg settings-body" }, card({}, skeleton(5)));
  const load = async () => {
    try { draw((conventionsSeen = { pid, data: await api("GET", `/api/projects/${pid}/conventions`) }).data); }
    catch (e) { box.replaceChildren(errorCard(e, load)); }
  };
  const answer = async (list, accept) => {
    for (const r of list) await api("POST", `/api/projects/${pid}/conventions/rules/${r.id}`, { accept });
  };
  const draw = (data) => {
    const on = onChange(h("input", { type: "checkbox", checked: data.enabled }), async (v) => { if (!(await settingsPatch({ conventions: { enabled: v } }, refreshLifecycle))) on.checked = !v; await load(); });
    // An answer that failed halfway still shows what is left.
    const decide = (b, list, accept, said) => act(b, async () => { try { await answer(list, accept); } finally { await refreshLifecycle(); await load(); } }, said);
    const rules = data.enabled && canManage() ? data.rules : [];
    const all = btn(_t("Aceitar todas"), () => decide(all, rules, true, _t("Regras aceitas.")), { variant: "secondary", size: "sm", ic: "check" });
    box.replaceChildren(...[
      canManage() ? card({ class: "stack-sm" }, h("div", { class: "row-between" }, h("label", { class: "check" }, on, _t("Usar a Torre de Comando")), data.enabled ? importConventions(pid, data.imported, load) : null),
        h("p", { class: "small muted", text: _t("A IA consulta estes documentos antes de decidir e anota neles o que aprende.") })) : null,
      rules.length ? card({ class: "card-attention stack", id: "newRules" }, h("div", { class: "row-between" }, h("div", { class: "attention-head" }, icon("hand"), h("h3", { text: _t("Regras novas") })), rules.length > 1 ? all : null),
        h("ul", { class: "plain-list" }, ...rules.map((r) => {
          const no = btn("", () => decide(no, [r], false, _t("Regra recusada.")), { variant: "ghost", ic: "x", title: _t("Recusar"), ariaLabel: _t("Recusar a regra {0}", r.title) });
          const yes = btn("", () => decide(yes, [r], true, _t("Regra aceita.")), { variant: "secondary", ic: "check", title: _t("Aceitar"), ariaLabel: _t("Aceitar a regra {0}", r.title) });
          return h("li", { class: "convention-rule" }, h("div", { class: "stack-sm" }, h("strong", { translate: "no" }, r.title), mdView(r.text)), h("div", { class: "row" }, no, yes));
        }))) : null,
      card({ class: "card-flush" }, h("ul", { class: "plain-list" }, ...data.docs.map((d) => {
        const [ic, title, about] = CONVENTIONS[d.subject];
        return h("li", {}, h("button", { type: "button", class: "convention-row", onclick: () => conventionDialog(pid, d, load) },
          icon(ic), h("span", { class: "convention-text" }, h("span", { class: "convention-title", text: title }), h("span", { class: "small muted", text: about })),
          d.empty || !d.version ? h("span", { class: "xs muted", text: d.empty ? _t("Vazio") : _t("Padrão") }) : null, icon("chevron-right")));
      }))),
    ].filter(Boolean));
  };
  if (conventionsSeen && conventionsSeen.pid === pid) draw(conventionsSeen.data);
  void load();
  return box;
}
/** Brings into the documents what the project already shows: the button, or how the import is going. */
function importConventions(pid, last, load) {
  const exec = last ? execButton({ title: _t("Importação das convenções"), query: { stage: "import_conventions" } }) : null;
  if (last && ["queued", "dispatched", "waiting"].includes(last.state))
    return h("span", { class: "row", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { class: "small muted", text: _t("O Cap. Tom está lendo o projeto") }), exec);
  const b = btn(_t("Importar do projeto"), async () => {
    if (!(await confirmDialog({ title: _t("Importar do projeto?"), text: _t("O Cap. Tom lê o código, os documentos e o histórico e acrescenta o que encontrar. Nada do que já está escrito é alterado."), ok: _t("Importar"), danger: false }))) return;
    await act(b, async () => { await api("POST", `/api/projects/${pid}/conventions/import`); await load(); });
  }, { variant: "secondary", size: "sm", ic: "download" });
  const nothing = last && last.added && !last.added.notes && !last.added.rules;
  const failed = last && (last.state === "failed" || last.state === "timed_out");
  return h("span", { class: "row" }, failed ? h("span", { class: "small text-danger", text: _t("A última importação falhou.") }) : nothing ? h("span", { class: "small muted", text: _t("Nada novo encontrado.") }) : null, failed ? exec : null, b);
}
/** One of the conventions: to read, and to edit over the version shown. */
function conventionDialog(pid, doc, saved) {
  let d = $("conventionDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "conventionDialog", "aria-labelledby": "conventionTitle" }); document.body.append(d); }
  const x = btn("", () => leave(), { variant: "ghost", ic: "x", ariaLabel: _t("Fechar"), title: _t("Fechar") });
  const body = h("div", { class: "dialog-body" }), actions = h("div", { class: "dialog-actions" });
  let text = doc.content;
  const dirty = () => text !== doc.content;
  // Leaving with changes asks first, by the X and by Escape alike.
  const leave = async () => { if (!dirty() || (await confirmDialog({ title: _t("Descartar as alterações?"), ok: _t("Descartar") }))) d.close(); };
  d.oncancel = (e) => { if (dirty()) { e.preventDefault(); void leave(); } };
  const save = btn(_t("Salvar"), async () => {
    if (!(await act(save, () => api("PUT", `/api/projects/${pid}/conventions/${doc.subject}`, { content: text, version: doc.version }), _t("Salvo.")))) return;
    doc.content = text;
    d.close();
    await saved();
  }, { variant: "primary", ic: "check" });
  const edit = btn("", () => write(), { variant: "ghost", ic: "edit", title: _t("Editar"), ariaLabel: _t("Editar") });
  const back = btn("", () => act(back, async () => {
    text = (await api("GET", `/api/projects/${pid}/conventions/${doc.subject}/${doc.version - 1}`)).content;
    write();
  }), { variant: "ghost", ic: "undo", title: _t("Trazer a versão anterior"), ariaLabel: _t("Trazer a versão anterior") });
  function write() {
    edit.hidden = true;
    const sync = () => { save.disabled = !dirty(); };
    body.replaceChildren(codeView(text, `${doc.subject}.md`, null, null, { readOnly: false, onChange: (t) => { text = t; sync(); }, onSave: () => { if (dirty()) save.click(); } }));
    actions.hidden = false;
    sync();
  }
  const canEdit = canManage();
  edit.hidden = !canEdit;
  back.hidden = !canEdit || !doc.version;
  const head = h("div", { class: "dialog-head" }, h("h2", { id: "conventionTitle", text: CONVENTIONS[doc.subject][1] }), h("div", { class: "row dialog-x" }, back, edit, x));
  actions.append(save);
  actions.hidden = true;
  d.replaceChildren(head, body, actions);
  if (doc.empty && canEdit) write(); else body.replaceChildren(h("div", { class: "prose md", translate: "no" }, mdBlocks(doc.content.replace(/^# .*\n+/, ""))));
  if (!d.open) d.showModal();
}
/** Who has access, and whether they may act. Only the project's owner (and server administrators) decide it. */
function settingsPeople() {
  const pid = state.project.id;
  const out = [];
  const peopleCard = card({ class: "card-flush" }, h("div", { style: "padding:var(--space-4)" }, skeleton(3)));
  out.push(peopleCard);
  (async () => {
    try {
      const people = await api("GET", `/api/projects/${pid}/members`);
      const rows = people.map((u) => {
        const acts = h("input", { type: "checkbox", checked: u.roles.some((r) => r !== "viewer") });
        acts.addEventListener("change", async () => {
          const ok = await act(null, () => api("PUT", `/api/projects/${pid}/members/${u.id}`, { roles: [acts.checked ? "manager" : "viewer"] }), _t("Acesso de {0} salvo.", u.name));
          if (!ok) acts.checked = !acts.checked;
        });
        const remove = btn(_t("Remover"), async () => {
          if (!(await confirmDialog({ title: _t("Remover {0}?", u.name), text: _t("A pessoa deixa de ver o projeto."), ok: _t("Remover") }))) return;
          if (await act(remove, () => api("PUT", `/api/projects/${pid}/members/${u.id}`, { roles: [] }), _t("{0} saiu do projeto.", u.name))) renderProject(true);
        }, { size: "sm" });
        return h("tr", {}, td(_t("Pessoa"), h("div", { class: "row" }, h("span", { class: "avatar", "aria-hidden": "true", text: initials(u.name) }), u.name)),
          td(_t("Pode executar ações"), h("label", { class: "check" }, acts, h("span", { class: "visually-hidden", text: _t("{0} pode executar ações", u.name) }))),
          td("", remove));
      });
      const members = rows.length ? table([_t("Pessoa"), _t("Pode executar ações"), ""], rows) : h("p", { class: "small muted", style: "padding:var(--space-4)", text: _t("Ninguém tem acesso ainda.") });
      const find = rows.length ? listFilter(members, { placeholder: _t("Nome da pessoa"), label: _t("Buscar pessoas do projeto") }) : null;
      if (find) find.style.padding = "0 var(--space-4) var(--space-3)";
      peopleCard.lastChild.replaceWith(...[find, members].filter(Boolean));
    } catch (e) { peopleCard.lastChild.replaceWith(h("div", { style: "padding:var(--space-4)" }, errorCard(e, () => renderProject(true)))); }
  })();
  const acts = h("input", { type: "checkbox" });
  // Shown only when there is someone left to add.
  const giveCard = card({ class: "stack", hidden: true });
  out.push(giveCard);
  api("GET", `/api/projects/${pid}/people?q=`).then((r) => { if (r.some((x) => !x.member)) giveCard.hidden = false; }, () => {});
  giveCard.append(cardHead(_t("Dar acesso")), peoplePicker({
    load: (q) => api("GET", `/api/projects/${pid}/people?${new URLSearchParams({ q })}`),
    extra: h("label", { class: "check" }, acts, _t("Pode executar ações no projeto")),
    submitLabel: _t("Dar acesso"),
    add: async (p) => {
      await api("PUT", `/api/projects/${pid}/members/${p.id}`, { roles: [acts.checked ? "manager" : "viewer"] });
      toast(_t("{0} agora tem acesso ao projeto.", p.name));
      renderProject(true);
    },
  }));
  return out;
}
// Each field saves on its own (no Salvar buttons); a short "Salvo" confirms it.
function settingsPatch(body, after) {
  return act(null, async () => { await api("PATCH", `/api/projects/${state.project.id}/settings`, body); if (after) await after(); }, _t("Salvo."));
}
function onChange(el, fn) { let last = el.type === "checkbox" ? el.checked : el.value; el.addEventListener("change", () => { const v = el.type === "checkbox" ? el.checked : el.value; if (v === last) return; last = v; fn(v); }); return el; }
/** A text box for a command that may take several lines; it grows with them (up to 12) and keeps them as typed. */
function scriptBox(value, placeholder) {
  const t = h("textarea", { class: "input mono script-box", rows: 1, spellcheck: false, autocapitalize: "off", autocomplete: "off", placeholder, value });
  t.fit = () => { t.rows = Math.min(12, Math.max(1, t.value.split("\n").length)); };
  t.addEventListener("input", t.fit);
  t.fit();
  return t;
}
/** How the project is built: autonomy, demands, budget, parallel tasks, commands, deploy. */
function settingsExecution(l) {
  const pr = l.project, st = pr.settings || {}, patch = settingsPatch;
  const parMax = l.maxParallel || 6;
  const par = onChange(h("input", { class: "input input-num", type: "number", min: 1, max: parMax, value: Math.min(st.parallel || 2, parMax) }), (v) => patch({ parallel: Math.min(parMax, Math.max(1, Number(v) || 1)) }));
  const cmds = () => ({ commands: { setup: setup.value, build: build.value, test: test.value, run: run.value } });
  // Each command may be a script of several lines (prepare the environment, then the command), run in one shell.
  const setup = onChange(scriptBox((st.commands && st.commands.setup) || "", _t("Descobre sozinho")), () => patch(cmds()));
  const build = onChange(scriptBox((st.commands && st.commands.build) || "", _t("Descobre sozinho")), () => patch(cmds()));
  const test = onChange(scriptBox((st.commands && st.commands.test) || "", _t("Descobre sozinho")), () => patch(cmds()));
  // Iniciar / Parar at the bottom of the project's pages show once there is a command.
  const run = onChange(scriptBox((st.commands && st.commands.run) || "", _t("Descobre sozinho")), () => patch(cmds(), refreshLifecycle));
  run.id = "appRunCmd";
  // Detectar: reads the project's files on its agent (and asks Pilot when they say nothing); the pick saves like a typed one.
  const detect = btn("", async () => {
    detect.setAttribute("aria-busy", "true");
    try {
      const { candidates } = await api("POST", `/api/projects/${state.project.id}/app/detect`, {});
      if (!candidates.length) return toast(_t("Não encontrei como iniciar o app. Escreva o comando no campo."), "error");
      const pick = candidates.length === 1 ? candidates[0].command : await choiceDialog({ title: _t("Qual comando inicia o app?"),
        options: candidates.map((c) => ({ id: c.command, ic: "play", label: c.command })) });
      if (!pick || pick === run.value) return;
      run.value = pick;
      run.fit();
      patch(cmds(), refreshLifecycle);
    } catch (e) { fail(e); }
    finally { detect.removeAttribute("aria-busy"); }
  }, { variant: "ghost", ic: "sparkle", title: _t("Detectar o comando"), ariaLabel: _t("Detectar o comando") });
  const deployCmd = h("div", { class: "stack-sm", hidden: !(st.deploy && st.deploy.enabled) },
    h("p", { class: "small muted", text: _t("O comando de deploy fica só no agente. Rode lá:") }),
    codeBlock(`autopilot-agent deploy ${state.project.key} --command "..." --health <url> --rollback "..."`));
  const deploy = onChange(h("input", { type: "checkbox", checked: !!(st.deploy && st.deploy.enabled) }), (v) => { deployCmd.hidden = !v; patch({ deploy: { enabled: v } }); });
  const oncall = onChange(h("input", { type: "checkbox", checked: !!st.oncall }), (v) => patch({ oncall: v }));
  const autonomy = autonomySlider(autonomyOf(pr), { onChange: (v) => patch({ autonomy: v }, async () => { await refreshLifecycle(); await reloadProjectHeader(); }) });
  const budget = onChange(h("input", { class: "input input-num", type: "number", min: 0, step: 1, placeholder: _t("Sem limite"), value: (st.budget && st.budget.limitUsd) || "" }), (v) => patch({ budget: { limitUsd: Number(v) || 0 } }, refreshLifecycle));
  return card({ class: "stack" },
    autonomy.el,
    h("div", { class: "form-grid" }, field(_t("Orçamento (US$)"), budget), field(_t("Tarefas ao mesmo tempo"), par)),
    field(_t("Comando para preparar o ambiente"), setup), field(_t("Comando de build"), build), field(_t("Comando de testes"), test),
    h("div", { class: "field" }, h("label", { for: "appRunCmd", text: _t("Comando para iniciar o app") }), h("div", { class: "input-with-btn" }, run, detect)),
    h("label", { class: "check" }, oncall, _t("Outros desenvolvedores também podem autorizar comandos e continuar o projeto")),
    h("label", { class: "check" }, deploy, _t("Fazer deploy depois de cada release aprovada")),
    deployCmd);
}
/** What commands see of the machine: everything, or only the project and the folders freed here. */
function isolationCard(l) {
  const cur = (l.project.settings || {}).isolation || {}, on = !!cur.enabled, folders = cur.folders || [];
  const save = async (next) => { const ok = await settingsPatch({ isolation: { ...cur, enabled: on, folders, ...next } }, refreshLifecycle); if (ok) renderProject(true); return ok; };
  const box = onChange(h("input", { type: "checkbox", checked: on }), async (v) => { if (!(await save({ enabled: v, auto: undefined }))) renderProject(true); });
  const input = h("input", { class: "input mono", id: "freeFolder", placeholder: "~/.cache/ms-playwright", maxlength: 1000, spellcheck: false, autocapitalize: "off", autocomplete: "off" });
  const add = btn("", null, { variant: "secondary", ic: "plus", type: "submit", title: _t("Liberar pasta"), ariaLabel: _t("Liberar pasta") });
  return card({ class: "stack", id: "isolationCard" }, cardHead(_t("Isolamento")),
    h("label", { class: "check" }, box, _t("Os comandos da IA só enxergam a pasta deste projeto")),
    on && l.isolates === false ? h("p", { class: "row small" }, icon("alert"), h("span", { text: _t("Ainda sem efeito: atualize o agente. No Linux, ele também precisa do bubblewrap.") })) : null,
    on && folders.length ? h("ul", { class: "plain-list stack-sm" }, ...folders.map((f) => h("li", { class: "row-between rule-row" },
      h("span", { class: "row" }, icon("folder"), h("code", { text: f })),
      btn("", () => save({ folders: folders.filter((x) => x !== f) }), { variant: "ghost", size: "sm", ic: "trash", title: _t("Deixar de liberar"), ariaLabel: _t("Deixar de liberar {0}", f) })))) : null,
    on ? h("form", { class: "field", onsubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (v && !folders.includes(v)) save({ folders: [...folders, v] }); } },
      h("label", { for: "freeFolder", text: _t("Liberar outra pasta") }), h("div", { class: "input-with-btn" }, input, add)) : null);
}
/** What commands may see, and the "Permitir sempre" rules left on permission requests. */
function settingsPermissions(l) {
  const st = l.project.settings || {}, patch = settingsPatch;
  const rules = Array.isArray(st.allowRules) ? st.allowRules : [];
  if (!rules.length) return [isolationCard(l), card({}, empty("check-circle", _t("Nenhum comando sempre permitido"), _t("Ao autorizar um comando, escolha Permitir sempre para ele aparecer aqui.")))];
  const ruleRows = rules.map((r, i) => h("li", { class: "row-between rule-row" },
    h("span", { class: "row" }, icon("check-circle"), r.match === "site" ? h("span", {}, _t("Leituras em "), h("code", { text: r.text })) : h("code", { text: r.match === "prefix" ? `${r.text} …` : r.text })),
    btn("", async () => {
      if (await patch({ allowRules: rules.filter((_, j) => j !== i) }, refreshLifecycle)) renderProject(true);
    }, { variant: "ghost", size: "sm", ic: "trash", title: _t("Remover regra"), ariaLabel: _t("Remover a regra {0}", r.text) })));
  return [isolationCard(l), card({ class: "stack" }, cardHead(_t("Sempre permitidos")), h("ul", { class: "plain-list stack-sm" }, ...ruleRows))];
}
/**
 * The base branch, picked from the repository's branches (read from the
 * machine). Empty value: the repository's default branch. When the machine
 * can't be reached, a text box takes the name instead.
 */
function baseBranchPicker(pid, saved, save) {
  const opt = (value, text) => { const o = h("option", { value, selected: value === saved }); o.textContent = text; return o; };
  const sel = onChange(h("select", { class: "select mono" }, opt("", _t("A branch padrão")), saved ? opt(saved, saved) : null), save);
  api("GET", `/api/projects/${pid}/repo/branches`).then(({ branches, detected }) => {
    const names = branches.includes(saved) || !saved ? branches : [saved, ...branches];
    sel.replaceChildren(opt("", detected ? _t("A branch padrão ({0})", detected) : _t("A branch padrão")), ...names.map((b) => opt(b, b)));
  }).catch(() => {
    const input = onChange(h("input", { class: "input mono", placeholder: _t("A branch padrão"), value: saved }), (v) => save(v.trim()));
    input.id = sel.id;
    sel.replaceWith(input);
  });
  return sel;
}
/** The machine and folder, and the repository. */
function settingsGeneral(l) {
  const pid = state.project.id, st = l.project.settings || {}, patch = settingsPatch;
  // The branches come from the project's folder: a new folder lists its own.
  const branchBox = h("div");
  const branches = () => { const b = baseBranchPicker(pid, (l.project.settings || {}).baseBranch || "", (v) => patch({ baseBranch: v }, refreshLifecycle)); b.id = "baseBranch"; branchBox.replaceChildren(b); };
  branches();
  const out = [nameCard(pid), agentCard(pid, branches)];
  const gh = onChange(h("input", { type: "checkbox", checked: !!(st.github && st.github.enabled) }), (v) => patch({ github: { enabled: v } }, refreshLifecycle));
  const ex = onChange(h("input", { type: "checkbox", checked: !(st.codeSearch && st.codeSearch.enabled === false) }), (v) => patch({ codeSearch: { enabled: v } }, refreshLifecycle));
  const tools = onChange(h("input", { type: "checkbox", checked: !(st.tools && st.tools.mode === "off") }), (v) => patch({ tools: { mode: v ? "strict" : "off" } }, refreshLifecycle));
  out.push(card({ class: "stack" }, cardHead(_t("Repositório")),
    h("div", { class: "form-grid" }, h("div", { class: "field" }, h("label", { for: "baseBranch", text: _t("Branch base") }), branchBox)),
    h("label", { class: "check" }, gh, _t("Publicar as releases por pull request no GitHub (precisa do gh no agente)")),
    h("label", { class: "check" }, tools, _t("Utilizar otimizações de ferramentas de IA do Autopilot")),
    h("label", { class: "check" }, ex, _t("Índice de código para o Claude (explore)"))));
  return out;
}
/** The project's name, saved with the button. */
function nameCard(pid) {
  const input = h("input", { class: "input", id: "projectName", maxlength: 120, value: state.project.name });
  const save = btn(_t("Salvar"), null, { variant: "primary", ic: "check", type: "submit" });
  const sync = () => { const v = input.value.trim(); save.disabled = !v || v === state.project.name; };
  input.addEventListener("input", sync);
  sync();
  return card({ class: "stack" }, cardHead(_t("Nome")), h("form", { class: "row", onsubmit: async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name || name === state.project.name) return;
    if (!(await act(save, () => api("PATCH", `/api/projects/${pid}/settings`, { name }), _t("Salvo.")))) return;
    state.project.name = name;
    const p = (state.projects || []).find((x) => x.id === pid);
    if (p) p.name = name;
    sync();
    scheduleRender();
  } }, input, save));
}
/** A test step for the agent, and deleting the project. */
function settingsAdvanced() {
  const pid = state.project.id, out = [];
  // Diagnostic: ad-hoc step
  const type = h("select", { class: "select" }, h("option", { value: "echo", text: _t("echo (teste de conexão)") }), h("option", { value: "write_prd", text: "write_prd" }));
  const desc = h("textarea", { class: "textarea", rows: 3 });
  const send = btn(_t("Enviar passo"), null, { variant: "secondary", type: "submit" });
  out.push(disclosure(_t("Diagnóstico: enviar um passo avulso"), h("form", { class: "stack", onsubmit: async (e) => {
    e.preventDefault();
    await act(send, async () => { const s = await api("POST", `/api/projects/${pid}/steps`, { type: type.value, input: { description: desc.value } }); keepStep(s); stepsDialog({ stepId: s.stepId }); }, _t("Passo enviado."));
  } }, h("p", { class: "small muted", text: _t("Útil para testar se o agente atribuído responde. Não altera o ciclo de vida.") }),
    h("div", { class: "form-grid" }, field(_t("Tipo"), type)), field(_t("Entrada"), desc), h("div", {}, send))));

  // Delete the project
  const del = btn(_t("Excluir projeto"), async () => {
    const name = state.project.name;
    if (!(await confirmDialog({ title: _t("Excluir {0}?", name), text: _t("O projeto e todo o histórico são apagados. Não dá para desfazer. O código na pasta do agente continua lá."), ok: _t("Excluir") }))) return;
    if (await act(del, () => api("DELETE", `/api/projects/${pid}`), _t("{0} foi excluído.", name))) {
      state.projects = state.projects.filter((x) => x.id !== pid);
      location.hash = "#/projects";
    }
  }, { variant: "danger", ic: "trash" });
  out.push(h("div", {}, del));
  return out;
}

// ── Real time ──
// The top bar shows an activity icon with how many steps are running now, across the person's projects; a click lists them.
const live = { on: false, running: 0, queued: 0, timer: null };
function drawLive() {
  // A pulse with how many run now (even one), red while the connection is down; nothing when all is quiet.
  const el = $("liveDot");
  el.dataset.state = !live.on ? "off" : live.running ? "busy" : "idle";
  el.hidden = live.on && !live.running;
  const text = !live.on ? _t("Reconectando…") : live.running ? _t("{0} em execução", live.running) : _t("Nada em execução");
  const full = live.on && live.queued ? _t("{0}, {1} na fila", text, live.queued) : text;
  if ($("liveText").textContent !== text) $("liveText").textContent = text;
  el.title = full; el.setAttribute("aria-label", full);
  const count = $("liveCount");
  count.hidden = !(live.on && live.running);
  count.textContent = live.running > 99 ? "99+" : String(live.running || "");
  $("stopAll").hidden = !(live.on && live.running);
}
const runs = { data: null, error: null };
async function loadRuns() {
  try { runs.data = await api("GET", "/api/dashboard"); runs.error = null; liveCounts(runs.data); }
  catch (e) { runs.error = e; }
  if (!$("runsPanel").hidden) drawRuns();
}
function drawRuns() {
  const body = $("runsBody"), d = runs.data;
  if (!d) return body.replaceChildren(h("div", { class: "notif-empty" }, runs.error ? h("span", { class: "small", text: _t("Não foi possível carregar.") }) : skeleton(2)));
  // The dashboard keeps the steps that wait for a person apart: here they are runs like the others.
  const waiting = d.needsYou.filter((n) => n.stepId).map((n) => ({ ...n, type: n.stepType, waiting: true }));
  const seen = new Set();
  const items = [...waiting, ...d.inFlight.filter((s) => s.state !== "queued")].filter((s) => !seen.has(s.stepId) && seen.add(s.stepId));
  if (!items.length) return body.replaceChildren(h("div", { class: "notif-empty" }, icon("activity"), h("span", { class: "small", text: _t("Nada em execução") })));
  // A redraw keeps the reader's place in the list.
  const at = [...body.querySelectorAll("a")].findIndex((a) => a === document.activeElement);
  body.replaceChildren(h("ul", { class: "notif-list" }, ...items.map((s) => {
    const known = state.steps.get(s.stepId);
    return h("li", {}, h("a", { class: "notif-item", href: `#/p/${s.projectId}/step/${s.stepId}`, onclick: () => closeRuns(false) },
      s.waiting ? icon("hand") : h("span", { class: "spinner", "aria-hidden": "true" }),
      h("span", { class: "notif-main" }, h("strong", { class: "small", text: s.projectName }),
        h("span", { class: "small", text: known ? stepLabel(known) : s.taskKey ? s.taskTitle || s.taskKey : STEP_TYPE[s.type] || s.type }),
        s.waiting ? h("span", { class: "xs muted", text: _t("Esperando você") }) : h("span", { class: "xs muted", "data-since": s.createdAt, text: _t("há {0}", elapsed(s.createdAt)) })),
      icon("chevron-right", "icon-sm")));
  })));
  if (at >= 0) (body.querySelectorAll("a")[at] || $("runsPanel")).focus();
}
function openRuns() {
  closeUserMenu(false);
  $("runsPanel").hidden = false; $("liveDot").setAttribute("aria-expanded", "true");
  drawRuns();
  $("runsPanel").focus();
  loadRuns();
}
function closeRuns(returnFocus = true) {
  if ($("runsPanel").hidden) return;
  $("runsPanel").hidden = true; $("liveDot").setAttribute("aria-expanded", "false");
  if (returnFocus) $("liveDot").focus();
}
$("liveDot").addEventListener("click", () => ($("runsPanel").hidden ? openRuns() : closeRuns()));
$("runsPanel").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeRuns(); } });
document.addEventListener("click", (e) => { if (e.target.isConnected && !e.target.closest(".runs")) closeRuns(false); });
document.addEventListener("focusin", (e) => { if (!$("runsPanel").hidden && !e.target.closest(".runs")) closeRuns(false); });
/** "Parar tudo": pauses every project with something running and interrupts it. */
async function stopAll() {
  const b = $("stopAll");
  if (!(await confirmDialog({ title: _t("Parar tudo?"), text: _t("Os projetos com algo rodando são pausados e o que está rodando é interrompido. Você retoma cada um quando quiser."), ok: _t("Parar tudo") }))) return;
  await act(b, async () => {
    const d = await api("GET", "/api/dashboard");
    const ids = [...new Set((d.inFlight || []).map((s) => s.projectId))];
    await Promise.allSettled(ids.map((id) => api("POST", `/api/projects/${id}/lifecycle/pause`, { now: true })));
    livePoke(500);
    if (state.route && state.route.page === "project") await refreshLifecycle();
  }, _t("Tudo parado. Os projetos ficam pausados até você retomar."));
}
function liveCounts(d) {
  if (!d || !d.totals) return;
  live.running = d.totals.running || 0; live.queued = d.totals.queued || 0;
  drawLive();
}
async function refreshLive() {
  live.timer = null;
  if (!$("runsPanel").hidden) return loadRuns();
  try { liveCounts({ totals: await api("GET", "/api/live") }); } catch {}
}
function livePoke(delay = 1500) { if (!live.timer) live.timer = setTimeout(refreshLive, delay); }
function setLive(on) {
  live.on = on;
  drawLive();
  if (on) livePoke(0);
}
/** Tells the server which project this page shows: only that one sends log lines and step details. */
function sendWatch() {
  const r = state.route, ws = state.ws;
  const projectId = r && r.page === "project" ? r.id : null;
  if (ws && ws.readyState === 1 && ws.watching !== projectId) { ws.send(JSON.stringify({ type: "watch", projectId })); ws.watching = projectId; }
}
/**
 * What the page missed while it had no connection: nothing sent meanwhile comes again, so the
 * project's steps, its state and the executions on screen load once more.
 */
async function catchUp() {
  dashboardPoke();
  const pid = state.route && state.route.page === "project" && state.project && state.project.id === state.route.id ? state.project.id : null;
  if (!pid) return;
  lifecyclePoke();
  const v = state.stepsDialog;
  const shown = ((v && v.ids) || []).map((id) => state.steps.get(id)).filter((s) => s && (isActive(s) || s.state === "queued"));
  try {
    const [page, ...open] = await Promise.all([api("GET", `/api/projects/${pid}/steps?limit=50`), ...shown.map((s) => api("GET", `/api/projects/${pid}/steps/${s.stepId}`))]);
    if (!state.project || state.project.id !== pid) return;
    // The ones on screen come with more lines, so they go first.
    for (const s of [...open, ...page.items, ...page.active]) keepStep(s);
    scheduleRender();
  } catch { /* the next message or reconnection brings it */ }
}
// A connection can die without a word (the computer slept, the network changed): the page would wait forever
// for lines that never come. It asks for a sign of life now and then, and connects again when none comes.
const PULSE_MS = 20_000, PULSE_WAIT_MS = 8_000;
function checkPulse() {
  const ws = state.ws;
  if (!ws || ws.readyState !== 1 || ws.pulse) return;
  ws.send('{"type":"ping"}');
  ws.pulse = setTimeout(() => { if (state.ws === ws) { setLive(false); connectWs(); } }, PULSE_WAIT_MS);
}
setInterval(checkPulse, PULSE_MS);
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkPulse(); });
window.addEventListener("online", checkPulse);
/** A restart of the server on its way: a bar on top of every page until the new version answers. */
function showRestart(r) {
  const bar = $("restartBar");
  if (!r) { bar.hidden = true; return; }
  const text = r.phase !== "waiting" ? _t("O Auto Pilot está reiniciando agora.")
    : r.running === 1 ? _t("O Auto Pilot vai reiniciar quando o passo em andamento terminar. Passos novos esperam até lá.")
    : r.running > 1 ? _t("O Auto Pilot vai reiniciar quando os {0} passos em andamento terminarem. Passos novos esperam até lá.", r.running)
    : _t("O Auto Pilot vai reiniciar em instantes.");
  bar.replaceChildren(icon("refresh"), h("span", { text }));
  bar.hidden = false;
}
function connectWs() {
  const again = !!state.ws;
  if (state.ws) { clearTimeout(state.ws.pulse); state.ws.onclose = state.ws.onmessage = null; state.ws.close(); }
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/v1/ui`);
  // The server says right away if a restart is still on its way; otherwise the one that ended is gone.
  ws.onopen = () => { setLive(true); sendWatch(); showRestart(null); if (again) void catchUp(); };
  ws.onmessage = (ev) => {
    clearTimeout(ws.pulse); ws.pulse = null;
    const m = JSON.parse(ev.data);
    if (m.type === "pong") return;
    if (m.type === "step" || m.type === "lifecycle") { dashboardPoke(); livePoke(); }
    if (m.type === "step") machineActivityPoke();
    bellPoke(m);
    planPoke(m);
    usagePoke(m);
    appRunPoke(m);
    if (m.type === "restart") showRestart(m.data);
    // Pages that show the project get the step's header; the others only learn that it moved.
    if (m.type === "step" && m.data.asks && state.project && m.data.projectId === state.project.id) {
      const before = state.steps.get(m.data.stepId);
      keepStep(m.data);
      // The conversation follows its answer even while a field on the page holds the redraw.
      if (isPilotStep(m.data)) fillPilotLog();
      if (m.data.asks.some((a) => !a.answered) && !(before && before.asks.some((a) => !a.answered))) announce(_t("Nova pergunta aguardando você."));
      scheduleRender();
    }
    if (m.type === "step_event" && state.project && m.projectId === state.project.id) onStepEvent(m.stepId, m.event);
    if (m.type === "step_progress" && state.project && m.projectId === state.project.id) onStepProgress(m.stepId, m.progress);
    if (m.type === "lifecycle" && state.project && m.projectId === state.project.id) lifecyclePoke();
    if (m.type === "machines" && state.route.page === "machines") renderMachines();
    if (m.type === "agent") {
      const p = state.projects.find((x) => x.id === m.projectId);
      if (p && p.agent && p.agent.id === m.machineId) {
        p.agent.online = m.online;
        if (!m.online) p.agent.lastSeen = new Date().toISOString();
        updateAgentDots(m.projectId);
      }
    }
  };
  ws.onclose = () => { clearTimeout(ws.pulse); setLive(false); setTimeout(() => state.me && connectWs(), 2000); };
  state.ws = ws;
}

// ── Shell events ──
// Phones: the side menu slides in from the hamburger and covers the page.
function closeMenu() { $("side").dataset.open = "false"; $("menuBtn").setAttribute("aria-expanded", "false"); }
$("menuBtn").addEventListener("click", () => {
  $("side").dataset.open = "true"; $("menuBtn").setAttribute("aria-expanded", "true");
  $("side").querySelector("a").focus();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("side").dataset.open === "true") { closeMenu(); $("menuBtn").focus(); } });
$("sideScrim").addEventListener("click", closeMenu);
// A link to the page already open changes no address: the menu closes all the same.
$("side").addEventListener("click", (e) => { if (e.target.closest("a")) closeMenu(); });
$("tipsBtn").addEventListener("click", () => resetTips());
$("logoutBtn").addEventListener("click", async () => { try { await api("POST", "/api/auth/logout", {}); } catch {} location.reload(); });

// Section menu: collapse or expand (from 768px). Without a choice, large screens show it open and medium screens compact.
const wideNav = matchMedia("(min-width: 1200px)");
function navCollapsed() {
  const v = document.documentElement.dataset.nav;
  return v ? v === "collapsed" : !wideNav.matches;
}
function syncNavToggle() {
  const collapsed = navCollapsed();
  $("navToggle").setAttribute("aria-expanded", String(!collapsed));
  $("navToggle").title = collapsed ? _t("Expandir menu") : _t("Recolher menu");
  $("navToggle").setAttribute("aria-label", $("navToggle").title);
}
$("navToggle").addEventListener("click", () => {
  const v = navCollapsed() ? "expanded" : "collapsed";
  document.documentElement.dataset.nav = v;
  try { localStorage.setItem("autopilot.nav", v); } catch {}
  syncNavToggle();
});
wideNav.addEventListener("change", syncNavToggle);

// Account menu on the avatar: a menu button with arrow-key navigation (WAI-ARIA menu pattern).
const menuItems = () => [...$("userMenu").querySelectorAll('[role^="menuitem"]')].filter((x) => x.offsetParent !== null);
function openUserMenu(focusLast) {
  $("userMenu").hidden = false; $("userBtn").setAttribute("aria-expanded", "true");
  const items = menuItems(); (focusLast ? items[items.length - 1] : items[0])?.focus();
}
function closeUserMenu(returnFocus = true) {
  if ($("userMenu").hidden) return;
  $("userMenu").hidden = true; $("userBtn").setAttribute("aria-expanded", "false");
  if (returnFocus) $("userBtn").focus();
}
$("userBtn").addEventListener("click", () => ($("userMenu").hidden ? openUserMenu(false) : closeUserMenu()));
$("userBtn").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openUserMenu(e.key === "ArrowUp"); }
});
$("userMenu").addEventListener("keydown", (e) => {
  const items = menuItems(); const i = items.indexOf(document.activeElement);
  if (e.key === "Escape") { e.preventDefault(); closeUserMenu(); }
  else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  else if (e.key === "Home") { e.preventDefault(); items[0].focus(); }
  else if (e.key === "End") { e.preventDefault(); items[items.length - 1].focus(); }
  else if (e.key === "Tab") closeUserMenu(false);
});
$("userMenu").addEventListener("click", (e) => { if (e.target.closest('a[role="menuitem"]')) closeUserMenu(false); });
document.addEventListener("click", (e) => { if (!e.target.closest(".user-menu")) closeUserMenu(false); });
$("ssoForm").addEventListener("submit", () => { $("ssoButton").setAttribute("aria-busy", "true"); });
$("passwordBtn").addEventListener("click", () => { closeUserMenu(false); passwordDialog(); });

if (loginError) {
  $("loginErrorText").textContent = loginError; $("loginError").hidden = false;
  history.replaceState(null, "", "/" + (invite ? `?invite=${encodeURIComponent(invite)}` : ""));
}
boot();
