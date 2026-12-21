"use strict";
// ── Command palette (Ctrl/⌘ K) and keyboard shortcuts ──
// One box to go anywhere: projects, the sections of the open project, decisions waiting, a task by its key,
// and a few actions. Shortcuts: g d (Painel), g p (Projetos), ? (this list), j/k on the Painel.
// Uses app.js's helpers (h, icon, state, $, TABS, SETTINGS, isAdmin, openTask).

const SHORTCUTS = [
  ["Ctrl K", _t("Ir para qualquer lugar")],
  ["g d", _t("Painel")],
  ["g p", _t("Projetos")],
  ["j / k", _t("Próxima / anterior decisão no Painel")],
  ["Ctrl Enter", _t("Enviar o texto que você está escrevendo")],
  ["?", _t("Esta lista")],
];

const norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function paletteItems(q) {
  const items = [];
  const nq = norm(q.trim());
  const key = /^t-?(\d{1,7})$/i.exec(q.trim());
  if (key && state.project) {
    const k = `T-${key[1].padStart(3, "0")}`;
    items.push({ ic: "list", label: _t("Abrir a tarefa {0}", k), hint: state.project.name, run: () => openTask(k) });
  }
  // Any other item: by its code (ADR-001, I-004, R3) or its title.
  const refs = state.project ? paletteRefs(q).map((i) => ({ ic: "file", label: i.title ? `${i.key} · ${i.title}` : _t("Abrir {0}", i.key), hint: state.project.name, run: () => openRef(i.key), found: true })) : [];
  items.push(...refs);
  for (const p of state.projects || []) if (p.decision) items.push({ ic: "hand", label: _t("Decidir: {0}", p.name), hint: _t("Esperando você"), href: `#/p/${p.id}/overview`, tone: "attention" });
  items.push({ ic: "dashboard", label: _t("Painel"), href: "#/" }, { ic: "folder", label: _t("Projetos"), href: "#/projects" });
  if (state.project && state.route && state.route.page === "project") {
    for (const [k, label, ic] of TABS) items.push({ ic, label, hint: state.project.name, href: `#/p/${state.project.id}/${k}` });
  }
  for (const p of state.projects || []) items.push({ ic: "folder", label: p.name, hint: _t("Projeto"), href: `#/p/${p.id}` });
  for (const x of adminSections()) items.push({ ic: x.ic, label: x.label, hint: _t("Administração"), href: `#/settings/${x.id}` });
  items.push({ ic: "plus", label: _t("Novo projeto"), hint: _t("Ação"), run: () => { location.hash = "#/projects/new"; } });
  if (!nq) return items.slice(0, 12);
  return items.filter((i) => i.found || norm(`${i.label} ${i.hint || ""}`).includes(nq)).slice(0, 12);
}

function openPalette() {
  let d = $("paletteDialog");
  if (!d) {
    d = h("dialog", { class: "dialog palette", id: "paletteDialog", "aria-label": _t("Ir para") });
    document.body.append(d);
  }
  const input = h("input", { class: "input palette-input", type: "text", placeholder: _t("Ir para um projeto, página, decisão ou item (T-005, ADR-001)"), "aria-label": _t("Buscar"), role: "combobox", "aria-expanded": "true", "aria-controls": "paletteList", autocomplete: "off" });
  const list = h("ul", { class: "palette-list", id: "paletteList", role: "listbox", "aria-label": _t("Resultados") });
  let items = [], at = 0;
  const go = (i) => {
    const it = items[i];
    if (!it) return;
    d.close();
    if (it.run) it.run(); else location.hash = it.href;
  };
  const draw = () => {
    items = paletteItems(input.value);
    at = Math.min(at, Math.max(0, items.length - 1));
    list.replaceChildren(...(items.length ? items.map((it, i) => h("li", { id: `pal-${i}`, role: "option", class: "palette-item", "aria-selected": String(i === at), onclick: () => go(i), onmousemove: () => { if (at !== i) { at = i; mark(); } } },
      icon(it.ic, it.tone ? `icon-${it.tone}` : ""), h("span", { class: "grow", text: it.label }), it.hint ? h("span", { class: "xs muted", text: it.hint }) : null))
      : [h("li", { class: "palette-empty small muted", text: _t("Nada encontrado.") })]));
    mark();
  };
  const mark = () => {
    list.querySelectorAll("[role=option]").forEach((el, i) => el.setAttribute("aria-selected", String(i === at)));
    input.setAttribute("aria-activedescendant", items.length ? `pal-${at}` : "");
    const cur = list.children[at];
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: "nearest" });
  };
  input.addEventListener("input", () => { at = 0; draw(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); at = Math.min(items.length - 1, at + 1); mark(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); at = Math.max(0, at - 1); mark(); }
    else if (e.key === "Enter") { e.preventDefault(); go(at); }
  });
  d.replaceChildren(h("div", { class: "dialog-body palette-body" }, input, list));
  draw();
  d.showModal();
  input.focus();
}

function shortcutsDialog() {
  let d = $("shortcutsDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "shortcutsDialog", "aria-labelledby": "shortcutsTitle" }); document.body.append(d); }
  const { head, x } = dialogHead(d, { title: _t("Atalhos do teclado"), id: "shortcutsTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body" }, h("dl", { class: "kv" }, ...SHORTCUTS.flatMap(([k, t]) => [h("dt", {}, ...k.split(" ").map((p) => (p === "/" ? " / " : h("kbd", { text: p })))), h("dd", { text: t })]))));
  d.showModal(); x.focus();
}

const typing = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
let gAt = 0;
document.addEventListener("keydown", (e) => {
  if (!state.me) return;
  if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey) {
    e.preventDefault();
    const d = $("paletteDialog");
    if (d && d.open) d.close(); else openPalette();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector("dialog[open]")) return;
  if (e.key === "?") { e.preventDefault(); shortcutsDialog(); return; }
  if (e.key === "g") { gAt = Date.now(); return; }
  if (Date.now() - gAt < 1200) {
    gAt = 0;
    if (e.key === "d") { e.preventDefault(); location.hash = "#/"; }
    else if (e.key === "p") { e.preventDefault(); location.hash = "#/projects"; }
  }
});

// Radio groups (the options of a question, how to start, …): arrows move between the choices, Tab leaves the group.
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (!t || t.getAttribute("role") !== "radio") return;
  const group = t.closest("[role=radiogroup]");
  if (!group) return;
  const radios = [...group.querySelectorAll("[role=radio]")].filter((r) => !r.disabled);
  const i = radios.indexOf(t);
  const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
  if (!step || i < 0) return;
  e.preventDefault();
  const next = radios[(i + step + radios.length) % radios.length];
  next.focus();
  next.click();
});
// Roving tabindex: only the chosen radio (or the first) is a Tab stop.
document.addEventListener("focusin", (e) => {
  const t = e.target;
  if (!t || t.getAttribute("role") !== "radio") return;
  const group = t.closest("[role=radiogroup]");
  if (!group) return;
  for (const r of group.querySelectorAll("[role=radio]")) r.tabIndex = r === t ? 0 : -1;
});
