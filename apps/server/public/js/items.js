"use strict";
// ── Any item by its code ──
// A code written anywhere (ADR-001, US-01, AC-01, I-004, R3, M1.2, T-012) opens the item it names, in one
// window: only that item, with an icon to the page or document it belongs to. Tasks keep their own dialog.
// Uses app.js helpers (h, api, btn, dialogHead, tabData, taskDialog, mdBlocks…).

const ITEM_KIND = { adr: _t("Decisão de arquitetura"), story: _t("História de usuário"), criterion: _t("Critério de aceite"), other: null, issue: _t("Pedido"), release: "Release", milestone: _t("Marco") };

/** The lists beside the documents (#/p/<id>/docs/adrs…). */
const ITEM_LISTS = [{ key: "adrs", type: "adr", label: _t("Decisões (ADR)") }, { key: "stories", type: "story", label: _t("Histórias") }, { key: "criteria", type: "criterion", label: _t("Critérios de aceite") }];
/** One of these lists: the whole line opens the item. */
function itemsView({ label, items }) {
  return h("section", { class: "file-view", "aria-label": label },
    h("div", { class: "file-head" }, h("strong", { class: "grow", text: label }), h("span", { class: "xs muted num", style: "padding-right:var(--space-3)", text: String(items.length) })),
    h("ul", { class: "item-list item-list-open" }, ...items.map((i) => h("li", {}, h("button", { type: "button", class: "item-row", onclick: (e) => openRef(i.key, e.currentTarget) },
      h("span", { class: "mono small item-key" }, i.key), h("span", { class: "grow" }, i.title || i.key))))));
}

/** What the project's documents define and its milestones' codes; null while loading. */
function projectItems() {
  if (!state.project) return null;
  return tabData("items", `/api/projects/${state.project.id}/items`).data;
}
const itemKeySets = new WeakMap();
/** Whether a code that could be anything (R2, AC-1, M1.2) really is an item of this project. */
function itemExists(key) {
  const rel = /^R(\d+)$/.exec(key);
  if (rel) return !!(state.lifecycle && (state.lifecycle.releases || []).some((r) => r.seq === Number(rel[1])));
  const d = projectItems();
  if (!d) return false;
  if (!itemKeySets.has(d)) itemKeySets.set(d, new Set([...d.items.map((i) => i.key), ...d.milestones]));
  return itemKeySets.get(d).has(key);
}

/** Closes every open window, before going to a page. */
function closeDialogs() { document.querySelectorAll("dialog[open]").forEach((d) => d.close()); }

const kvList = (rows) => h("dl", { class: "kv" }, ...rows.filter(Boolean).flatMap(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)]));
const itemList = (title, list) => list.length ? h("div", { class: "stack-sm" }, h("h3", { text: title }), h("ul", { class: "item-list" }, ...list)) : null;

const ITEM_BODY = {
  issue: ({ issue: i, releases = [] }) => [
    openRequirements(i),
    kvList([
      [_t("Tipo"), h("span", { text: `${{ bug: "Bug", improvement: _t("Melhoria"), change: _t("Mudança de escopo") }[i.kind] || i.kind}${i.severity ? " · " + SEVERITY[i.severity] : ""}` })],
      [_t("Estado"), badge(i.status, ISSUE[i.status] || i.status)],
      i.reportedBy ? [_t("Quem pediu"), h("span", {}, `${i.reportedBy} · ${fmtDate(i.createdAt)}`)] : [_t("Quando"), h("span", { text: fmtDate(i.createdAt) })],
      i.taskKey ? [_t("Tarefa"), refLink(i.taskKey)] : null,
      i.releaseSeq ? ["Release", refLink(`R${i.releaseSeq}`)] : null,
      i.kind === "bug" && i.originSeq !== undefined && releases.length ? [_t("Release de origem"), originControl({ key: i.key, release: i.originSeq, confirmed: i.originConfirmed, releases })] : null,
      i.external && i.external.url ? ["GitHub", safeLink(i.external.url, `#${i.external.number}`)] : null,
    ]),
    i.description ? h("div", { class: "md" }, mdBlocks(i.description)) : null,
    i.images.length || i.prototype ? h("div", { class: "pics" },
      ...i.images.map((id, n) => h("a", { class: "pic", href: `/api/projects/${state.project.id}/images/${id}`, target: "_blank", rel: "noopener", title: _t("Abrir a imagem {0}", n + 1) }, h("img", { src: `/api/projects/${state.project.id}/images/${id}`, alt: _t("Imagem {0}", n + 1) }))),
      i.prototype ? h("a", { class: "pic-add", href: `/api/projects/${state.project.id}/ideas/${i.prototype.idea}/mockup/${i.prototype.version}`, target: "_blank", rel: "noopener" }, icon("monitor"), h("span", { text: _t("Ver o protótipo") })) : null) : null,
  ],
  release: ({ release: r }) => [
    kvList([[_t("Estado"), badge(r.status, REL[r.status] || r.status)], r.version ? [_t("Versão"), h("span", { class: "mono", text: r.tag || `v${r.version}` })] : null]),
    r.goal ? h("p", { class: "prose", text: r.goal }) : null,
    itemList(_t("Marcos"), r.milestones.map((m) => h("li", {}, refLink(m.code), h("span", { class: "grow", text: m.title }), badge(m.status, MS[m.status] || m.status)))),
  ],
  milestone: ({ milestone: m }) => [
    kvList([
      [_t("Estado"), badge(m.status, MS[m.status] || m.status)],
      ["Release", h("span", {}, refLink(`R${m.releaseSeq}`), ` · ${m.release}`)],
      m.exitCheck ? [_t("Critério de saída"), h("span", {}, mdInline(m.exitCheck))] : null,
      m.gate ? [_t("Nota"), scoreCell(m.gate.overall, m.gate.cutoff, m.gate.passed)] : null,
    ]),
    m.goal ? h("p", { class: "prose", text: m.goal }) : null,
    itemList(_t("Tarefas"), m.tasks.map((t) => h("li", {}, refLink(t.key), h("span", { class: "grow", text: t.title }), badge(t.status, TASK[t.status] || t.status)))),
  ],
};
/** What holds a request before it is built, as a small mark: the person's answers, or the analyst still reading it. */
function waitsMark(waits) {
  if (!waits) return null;
  const text = waits === "answers" ? _t("Espera respostas") : _t("Conferindo se falta algo");
  return h("span", { class: waits === "answers" ? "waits-mark waits-answers" : "waits-mark", title: text }, icon(waits === "answers" ? "hand" : "clock", "icon-sm"), h("span", { class: "visually-hidden", text }));
}
/** On the request itself: what is missing, and the way to answer it. */
function openRequirements(i) {
  if (!i.waits) return null;
  const mayAnswer = i.mine ? canReport() : canManage();
  const answers = i.waits === "answers", n = answers ? i.questions.length : 0;
  const text = !answers ? _t("Conferindo se falta algo antes de construir.")
    : i.status === "done" ? _t("O hotfix saiu. Confirme como ficou.")
    : n === 1 ? _t("Falta uma resposta para construir.") : _t("Faltam {0} respostas para construir.", n);
  const again = (e) => act(e.currentTarget, () => api("POST", `/api/projects/${state.project.id}/issues/${i.id}/requirements`, { again: true }), _t("Conferindo de novo."));
  return h("div", { class: "card card-attention" }, h("div", { class: "row-between" }, h("span", { class: "row", style: "flex-wrap:nowrap" }, icon(answers ? "hand" : "clock"), h("span", { text })),
    !mayAnswer ? null : answers ? btn(_t("Responder"), () => requirementsDialog(i), { variant: "primary" })
      : btn("", again, { variant: "ghost", ic: "refresh", title: _t("Conferir de novo"), ariaLabel: _t("Conferir de novo") })));
}
/** The analyst's questions about a request, one at a time. */
function requirementsDialog(i) {
  let d = $("requirementsDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "requirementsDialog", "aria-labelledby": "requirementsDialogTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { eyebrow: i.key, title: i.title, id: "requirementsDialogTitle" });
  const body = h("div", { class: "dialog-body stack" }), foot = h("div", { class: "dialog-actions decision-foot" });
  d.replaceChildren(head, body, foot);
  const pid = state.project.id, key = `requirements:${i.id}`;
  askFlow({ key, body, foot, questions: i.questions.map((q) => ({ ...q, recommended: 0 })),
    submit: async (b, list) => {
      let r = null;
      if (!(await act(b, async () => { r = await api("POST", `/api/projects/${pid}/issues/${i.id}/requirements`, { answers: Object.fromEntries(list.map((x) => [x.question, x.answer])) }); }))) return;
      askDrafts.delete(key);
      d.close();
      toast(r.opened ? _t("{0} foi aberto com o que você quer diferente.", r.opened) : i.status === "done" ? _t("Confirmado.") : _t("{0} já pode ser construído.", i.key));
      await refreshLifecycle(); invalidateTabData(); scheduleRender();
      if ($("itemDialog")?.open) await openItem(i.key);
    } });
  d.showModal();
}
/** Where the item lives: the document that defines it, or its release in the Backlog. */
function itemHome(it) {
  const pid = state.project.id;
  if (it.doc) return [`#/p/${pid}/docs/${it.doc}`, "file", _t("Abrir o documento {0}", DOCS[it.doc] || it.doc)];
  const seq = it.release ? it.release.seq : it.milestone ? it.milestone.releaseSeq : null;
  return seq ? [`#/p/${pid}/backlog/${seq}`, "list", _t("Ver no backlog")] : null;
}
/** One item in its window; following a code inside it keeps the way back. */
function itemDialog(it, { back = false } = {}) {
  let d = $("itemDialog");
  if (!d) {
    d = h("dialog", { class: "dialog dialog-wide", id: "itemDialog", "aria-labelledby": "itemDialogTitle" }); document.body.append(d);
    d.addEventListener("close", () => { state.itemTrail = []; state.itemShown = null; });
  }
  const trail = state.itemTrail || (state.itemTrail = []);
  if (d.open && !back && state.itemShown && state.itemShown.key !== it.key) trail.push(state.itemShown);
  state.itemShown = it;
  const own = it.issue || it.release || it.milestone || it;
  const { x, head } = dialogHead(d, { eyebrow: ITEM_KIND[it.type] ? `${it.key} · ${ITEM_KIND[it.type]}` : it.key, title: own.title || it.key, id: "itemDialogTitle" });
  const home = itemHome(it);
  head.replaceChildren(head.firstChild, h("div", { class: "row" },
    trail.length ? btn("", () => itemDialog(trail.pop(), { back: true }), { variant: "ghost", size: "sm", ic: "chevron-left", title: _t("Voltar"), ariaLabel: _t("Voltar") }) : null,
    home ? iconLink(home[0], home[1], home[2], { onclick: closeDialogs }) : null, x));
  const body = (ITEM_BODY[it.type] ? ITEM_BODY[it.type](it) : [it.content ? h("div", { class: "md" }, mdBlocks(it.content)) : null]).filter(Boolean);
  d.replaceChildren(head, h("div", { class: "dialog-body stack", tabindex: "-1" }, ...body));
  if (!d.open) d.showModal();
  d.querySelector(".dialog-body").scrollTop = 0;
  x.focus();
}
/** Opens what the server has under this code; false when it has none. */
async function openItem(key) {
  let it;
  try { it = await api("GET", `/api/projects/${state.project.id}/items/${encodeURIComponent(key)}`); }
  catch (e) { if (e.status === 404) return false; throw e; }
  if (it.type !== "task") { itemDialog(it); return true; }
  // The task's own dialog may already be open underneath.
  const d = $("itemDialog");
  if (d && d.open) d.close();
  taskDialog(it.task, state.lifecycle);
  return true;
}
/** The codes that match what was typed in the command palette (adr1, ADR-001, i4, m1.2) or an item's title. */
function paletteRefs(q) {
  const text = q.trim(), d = projectItems();
  if (!text || !d) return [];
  const out = [];
  const m = /^([a-z][a-z0-9]{0,9}?)-?(\d{1,7})$/i.exec(text);
  const prefix = m && m[1].toUpperCase();
  if (prefix === "I") out.push({ key: `I-${m[2].padStart(3, "0")}`, title: "" });
  else if (itemExists(text.toUpperCase())) out.push({ key: text.toUpperCase(), title: "" });
  const nq = norm(text);
  for (const i of d.items) {
    if (out.length >= 8) break;
    const [p, n] = i.key.split("-");
    if (out.some((o) => o.key === i.key)) continue;
    if ((m && p === prefix && Number(n) === Number(m[2])) || norm(`${i.key} ${i.title}`).includes(nq)) out.push(i);
  }
  return out;
}
