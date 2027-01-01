// ── Project: Assertividade tab ──
// How often the project gets it right, in five indicators over time, and how much it asks the person, with the cost beside them and a mark
// where the strategy or Auto Pilot changed; below, the bugs by the release they came from and what the AI
// answered for the person. Uses app.js, usage.js, costs.js and items.js helpers.
/** Key, name, color, and whether a low share is the good one. */
const ACCURACY = [
  ["first", _t("Acerto de primeira"), "acc-good", _t("Marcos que passaram no primeiro gate")],
  ["request", _t("Entendimento do pedido"), "acc-good", _t("Documentos e respostas da IA que você não precisou corrigir")],
  ["release", _t("Aceite da release"), "acc-good", _t("Releases aprovadas sem pedir mudanças")],
  ["rework", _t("Retrabalho"), "acc-warn", _t("Tarefas prontas que só corrigiram o que o gate ou a revisão devolveu")],
  ["escaped", _t("Defeito que escapou"), "acc-bad", _t("Bugs abertos depois da primeira release")],
  ["asked", _t("Perguntas a você"), "acc-ask", _t("Perguntas sobre o produto que você respondeu, e a espera típica até a resposta")],
];
/** The ones that are a count, not a share. */
const COUNTED = ["escaped", "asked"];

function tabAccuracy() {
  const pid = state.project.id;
  if (!state.accuracyUi || state.accuracyUi.pid !== pid) state.accuracyUi = { pid, days: 90 };
  const ui = state.accuracyUi;
  const t = tabData("accuracy", `/api/projects/${pid}/accuracy?${new URLSearchParams({ days: String(ui.days), tz: TZ })}`);
  const bar = h("div", { class: "costs-bar" }, h("div", { class: "segmented", role: "group", "aria-label": _t("Período") },
    ...COST_PERIODS.map(([n, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.days === n), text: label,
      onclick: () => { ui.days = n; scheduleRender(); } }))));
  const wait = tabDataState(t, 6);
  if (wait) return [bar, wait];
  const d = t.data;
  if (!ACCURACY.some(([k]) => d.total[k].n)) return [bar, card({}, empty("check-circle", _t("Nada para medir neste período"), _t("Os números aparecem quando o primeiro marco passa pelo gate.")))];
  return [bar, accuracyKpis(d), accuracyTrend(d), accuracyBugs(d), accuracyAnswers(d)].filter(Boolean);
}

const accuracyValue = (key, x) => !x.n ? "–" : COUNTED.includes(key) ? String(x.n) : `${percent(x.ok, x.n)}%`;
const accuracyCount = (key, x) => !x.n || COUNTED.includes(key) ? "" : _t("{0} de {1}", x.ok, x.n);

function accuracyKpis(d) {
  const tile = ([key, name, , title]) => {
    const x = d.total[key], before = d.previous && d.previous[key];
    const note = [key === "rework" && d.reworkUsd ? `${accuracyCount(key, x)} · ${est(d.reworkUsd)}` : accuracyCount(key, x)].filter(Boolean);
    if (key === "asked" && x.n) note.push(_t("{0} com a resposta sugerida", x.ok), ...(d.askedWaitMs === null ? [] : [_t("espera: {0}", minutes(d.askedWaitMs))]));
    // What a small number says is weak: the count comes before the comparison.
    if (before && before.n) note.push(COUNTED.includes(key) ? _t("antes: {0}", before.n) : _t("antes: {0} ({1})", accuracyValue(key, before), accuracyCount(key, before)));
    return h("div", { class: "costs-kpi", title }, h("span", { class: "small muted", text: name }), h("strong", { class: "num", text: accuracyValue(key, x) }),
      ...note.map((n) => h("span", { class: "xs muted num", text: n })));
  };
  return h("div", { class: "costs-kpis acc-kpis" }, ...ACCURACY.map(tile));
}

/** One line of bars per indicator, all on the same time axis: a change in one is read against the others, the cost and the marks. */
function accuracyTrend(d) {
  const fmt = (key) => d.unit === "month"
    ? new Date(`${key}-15T12:00:00`).toLocaleDateString(LOCALE, { month: "short", year: "2-digit" })
    : new Date(`${key}T12:00:00`).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
  const when = (key) => d.unit === "week" ? _t("Semana de {0}", fmt(key)) : fmt(key);
  const cols = `grid-template-columns:repeat(${d.series.length}, minmax(0, 1fr))`;
  const line = (name, value, bars, label) => h("div", { class: "acc-row" }, h("span", { class: "small", text: name }), h("div", { class: "acc-cols", style: cols, role: "img", "aria-label": label }, ...bars), h("span", { class: "small num acc-value", text: value }));
  const bar = (share, cls, title) => h("div", { class: "acc-col", title }, share === null ? null : h("span", { class: cls, style: `height:${Math.max(share * 100, 4)}%` }));
  const marks = new Map(d.marks.map((m) => [m.key, m]));
  const markText = (m) => [m.strategy ? _t("Estratégia alterada") : "", m.version ? _t("Auto Pilot atualizado") : ""].filter(Boolean).join("\n");
  const maxOf = (key) => Math.max(...d.series.map((x) => x[key].n)), maxCost = Math.max(...d.series.map((x) => x.costUsd));
  const rows = ACCURACY.map(([key, name, cls]) => line(name, accuracyValue(key, d.total[key]), d.series.map((x) => {
    const v = x[key];
    if (!v.n) return bar(null, cls, `${when(x.key)}: –`);
    return COUNTED.includes(key) ? bar(v.n / maxOf(key), cls, `${when(x.key)}: ${v.n}`) : bar(v.ok / v.n, cls, `${when(x.key)}: ${accuracyValue(key, v)} (${accuracyCount(key, v)})`);
  }), `${name}: ${d.series.filter((x) => x[key].n).map((x) => `${when(x.key)} ${COUNTED.includes(key) ? x[key].n : accuracyCount(key, x[key])}`).join("; ")}`));
  const cost = line(_t("Custo"), est(d.total.costUsd), d.series.map((x) => bar(x.costUsd ? x.costUsd / maxCost : null, "acc-cost", `${when(x.key)}: ${est(x.costUsd)}`)), `${_t("Custo")}: ${est(d.total.costUsd)}`);
  const legend = h("div", { class: "costs-legend" },
    d.marks.some((m) => m.strategy) ? h("span", { class: "costs-key" }, icon("settings", "icon-sm"), _t("Estratégia alterada")) : null,
    d.marks.some((m) => m.version) ? h("span", { class: "costs-key" }, icon("refresh", "icon-sm"), _t("Auto Pilot atualizado")) : null);
  return card({ class: "costs-chart-card" }, cardHead(d.unit === "month" ? _t("Por mês") : d.unit === "week" ? _t("Por semana") : _t("Por dia"), legend),
    h("div", { class: "acc-trend" },
      d.marks.length ? h("div", { class: "acc-row" }, h("span", {}), h("div", { class: "acc-marks", style: cols }, ...d.series.map((x) => {
        const m = marks.get(x.key);
        return h("span", m ? { class: "acc-mark", title: `${when(x.key)}\n${markText(m)}` } : {}, m && m.strategy ? icon("settings", "icon-sm") : null, m && m.version ? icon("refresh", "icon-sm") : null);
      })), h("span", {})) : null,
      ...rows, cost,
      h("div", { class: "acc-row" }, h("span", {}), h("div", { class: "acc-axis xs muted" }, h("span", { text: fmt(d.series[0].key) }), d.series.length > 1 ? h("span", { text: fmt(d.series[d.series.length - 1].key) }) : null), h("span", {}))));
}

/** The release a bug came from: the suggestion waits for a person, who confirms it or picks another. */
function originControl({ key, release, confirmed, releases }) {
  const save = (b, seq) => act(b, async () => { await api("PUT", `/api/projects/${state.project.id}/issues/${key}/origin`, { release: seq }); invalidateTabData(); scheduleRender(); });
  if (!canManage()) return h("div", { class: "row" }, h("span", { text: release ? `R${release}` : "–" }), confirmed ? null : h("span", { class: "badge badge-muted", text: _t("Sugestão") }));
  const pick = h("select", { class: "select acc-origin", "aria-label": _t("Release de origem de {0}", key), onchange: async () => {
    if (await save(pick, pick.value ? Number(pick.value) : null)) ok.remove();
  } }, h("option", { value: "", text: _t("Nenhuma"), selected: !release }), ...releases.map((r) => h("option", { value: String(r.seq), text: `R${r.seq} · ${r.title}`, selected: r.seq === release })));
  const ok = btn("", async () => { if (await save(ok, pick.value ? Number(pick.value) : null)) ok.remove(); }, { size: "sm", variant: "ghost", ic: "check", title: _t("Confirmar a sugestão"), ariaLabel: _t("Confirmar a sugestão") });
  return h("div", { class: "row acc-origin-row" }, pick, confirmed ? null : ok);
}

function accuracyBugs(d) {
  if (!d.bugs.length) return null;
  const by = new Map();
  for (const b of d.bugs) by.set(b.release || 0, [...(by.get(b.release || 0) || []), b]);
  const groups = [...by].sort((a, b) => b[1].length - a[1].length || b[0] - a[0]);
  const rows = groups.flatMap(([seq, bugs]) => [
    h("tr", { class: "acc-group" }, h("th", { scope: "rowgroup", colspan: "3" }, h("div", { class: "row" }, h("span", { text: seq ? `R${seq} · ${bugs[0].releaseTitle}` : _t("Sem release de origem") }), h("span", { class: "badge badge-muted num", text: String(bugs.length) })))),
    ...bugs.map((b) => h("tr", {}, td("Bug", refLink(b.key)), td(_t("Título"), b.title), td(_t("Release de origem"), originControl({ ...b, releases: d.releases })))),
  ]);
  return card({ class: "card-flush" }, cardHead(_t("Defeitos por release de origem")), table(["Bug", _t("Título"), _t("Release de origem")], rows));
}

function accuracyAnswers(d) {
  if (!d.answers.length) return null;
  const rows = d.answers.map((a) => h("tr", {},
    td(_t("Pergunta"), h("div", { class: "acc-question", text: a.question })),
    td(_t("Resposta"), h("div", { class: "row" }, h("span", { text: a.corrected || a.answer }), a.corrected ? h("span", { class: "badge badge-warning", text: _t("Corrigida") }) : null)),
    td(_t("Tarefa"), a.task ? refLink(a.task) : "–"),
    td("", can("confirm_checkpoints") ? btn("", () => correctAnswerDialog(a), { size: "sm", variant: "ghost", ic: "edit", title: _t("Corrigir"), ariaLabel: _t("Corrigir") }) : null)));
  return card({ class: "card-flush" }, cardHead(_t("O que a IA respondeu por você")), table([_t("Pergunta"), _t("Resposta"), _t("Tarefa"), ""], rows));
}

function correctAnswerDialog(a) {
  let d = $("correctAnswerDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "correctAnswerDialog", "aria-labelledby": "correctAnswerTitle" }); document.body.append(d); }
  let picked = a.corrected || a.answer;
  const known = (a.options || []).some((o) => o.label === picked);
  const free = h("textarea", { class: "textarea", rows: 2, maxlength: 2000, oninput: () => { picked = free.value.trim(); sync(); } });
  if (!known) free.value = picked;
  const opts = (a.options || []).map((o) => h("button", { type: "button", class: "option", role: "radio", "data-label": o.label, onclick: () => { picked = o.label; free.value = ""; sync(); } },
    h("span", { class: "opt-mark opt-mark-radio", "aria-hidden": "true" }), h("span", { class: "stack-sm", style: "gap:0" }, optLabel(o.label), o.description ? h("span", { class: "opt-desc", text: o.description }) : null)));
  const save = btn(_t("Salvar"), () => act(save, async () => {
    await api("PUT", `/api/projects/${state.project.id}/answers/${a.askId}`, { question: a.question, answer: picked });
    d.close(); invalidateTabData(); scheduleRender();
  }), { variant: "primary" });
  const sync = () => { for (const o of opts) o.setAttribute("aria-checked", String(o.dataset.label === picked)); save.disabled = !picked; };
  sync();
  const { head } = dialogHead(d, { title: _t("Corrigir a resposta"), id: "correctAnswerTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body stack" }, h("p", { class: "prose", text: a.question }), h("div", { class: "options", role: "radiogroup", "aria-label": a.question }, ...opts),
    // Without it a person expects what is already built to change.
    field(_t("Ou responda com suas palavras"), free, _t("Vale para as próximas tarefas; o que já está pronto não muda."))), h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close(), { variant: "ghost" }), save));
  d.showModal();
}
