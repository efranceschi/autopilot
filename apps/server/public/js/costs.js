// ── Project: Custos tab ──
// What the project's steps spent, on every provider: per day (stacked by model),
// per model (with the kinds of tokens), stage, task, release, person who paid and
// provider (each row opens its tasks), for 7, 30 or 90 days or since the start, against the period before.
// Money is an estimate (see usage.js). Uses app.js and usage.js helpers.
const COST_PERIODS = [[7, _t("7 dias")], [30, _t("30 dias")], [90, _t("90 dias")], [0, _t("Tudo")]];
/** One color per model family, the same in the chart, the legend and the table. */
const COST_FAMILIES = ["Fable", "Mythos", "Opus", "Sonnet", "Haiku", ""];
const familyClass = (f) => `fam-${(COST_FAMILIES.includes(f || "") ? f || "outros" : "outros").toLowerCase()}`;
const familyName = (f) => f || _t("Outros");

function tabCosts(l) {
  const pid = state.project.id;
  if (!state.costsUi || state.costsUi.pid !== pid) state.costsUi = { pid, days: 30 };
  const ui = state.costsUi;
  const cd = tabData("costs", `/api/projects/${pid}/costs?${new URLSearchParams({ days: String(ui.days), tz: TZ })}`);
  const periods = h("div", { class: "segmented", role: "group", "aria-label": _t("Período") },
    ...COST_PERIODS.map(([n, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.days === n), text: label,
      onclick: () => { ui.days = n; scheduleRender(); } })));
  const d = cd.data;
  const csv = d && d.total.steps ? btn("", () => costsCsv(l, d), { size: "sm", variant: "ghost", ic: "download", title: _t("Baixar planilha (CSV)"), ariaLabel: _t("Baixar planilha (CSV)") }) : null;
  const bar = h("div", { class: "costs-bar" }, periods, csv);
  const wait = tabDataState(cd, 6);
  if (wait) return [bar, wait];
  if (!d.total.steps) return [bar, card({}, empty("gauge", _t("Nada gasto neste período"), _t("Os custos aparecem aqui assim que um passo termina.")))];
  return [bar, costsKpis(l, d), costsChart(d), costsModels(d),
    h("div", { class: "costs-grid" }, costsStages(l, d), costsReleases(pid, d), costsPayers(d), costsProviders(d))].filter(Boolean);
}

/** Total, tokens, per day and steps, with the period before beside the total. */
function costsKpis(l, d) {
  const delta = d.previous === null ? null : d.previous ? Math.round(((d.total.costUsd - d.previous) / d.previous) * 100) : null;
  const compare = d.previous === null ? _t("desde o início")
    : delta === null ? _t("{0} dias antes: {1}", d.days, est(d.previous))
    : _t("{0} dias antes: {1} ({2})", d.days, est(d.previous), `${delta > 0 ? "+" : ""}${delta}%`);
  const days = d.days || Math.max(1, d.series.length * (d.unit === "month" ? 30 : 1));
  const cachePct = d.total.tokens ? Math.round((d.total.cacheRead / d.total.tokens) * 100) : 0;
  const hours = d.total.durationMs / 3_600_000;
  const tile = (label, value, note, tone) => h("div", { class: "costs-kpi" }, h("span", { class: "small muted", text: label }),
    h("strong", { class: "num", text: value }), h("span", { class: `xs ${tone ? `text-${tone}` : "muted"}`, text: note || "" }));
  // The project's limit counts everything it ever spent, whatever the period on screen.
  const limit = Number(l.project.settings && l.project.settings.budget && l.project.settings.budget.limitUsd) || 0;
  const spent = l.costs.reduce((n, c) => n + Number(c.costUsd || 0), 0);
  const pct = limit ? Math.round((spent / limit) * 100) : null;
  return h("div", { class: "costs-kpis" },
    tile(_t("Custo estimado"), est(d.total.costUsd), compare, delta !== null && delta >= 25 ? "warning" : null),
    tile("Tokens", tokenCount(d.total.tokens), d.total.tokens ? _t("{0}% lidos do cache", cachePct) : ""),
    tile(_t("Média por dia"), est(d.total.costUsd / days), d.unit === "month" ? _t("por mês: {0}", est((d.total.costUsd / days) * 30)) : ""),
    pct === null
      ? tile(_t("Passos"), String(d.total.steps), _t("{0} de modelo", hours >= 1 ? `${hours.toFixed(1).replace(".", DECIMAL)} h` : `${Math.round(d.total.durationMs / 60000)} min`))
      : h("div", { class: "costs-kpi", "data-tone": usageTone(pct) }, h("span", { class: "small muted", text: _t("Limite do projeto") }),
        h("strong", { class: "num", text: `${pct}%` }),
        h("div", { class: "plan-track", role: "progressbar", "aria-label": _t("Limite do projeto"), "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.min(pct, 100)) },
          h("span", { style: `width:${Math.min(Math.max(pct, 2), 100)}%` })),
        h("span", { class: "xs muted", text: _t("{0} de {1}", est(spent), moneyRound(limit)) })));
}

/** Bars per day (per month for a long life), stacked by model family. */
function costsChart(d) {
  const max = Math.max(...d.series.map((x) => x.costUsd), 0);
  const fmt = (key) => d.unit === "month"
    ? new Date(`${key}-15T12:00:00`).toLocaleDateString(LOCALE, { month: "short", year: "2-digit" })
    : new Date(`${key}T12:00:00`).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
  const families = COST_FAMILIES.filter((f) => d.series.some((x) => x.byFamily[f]));
  const col = (x) => {
    const parts = families.filter((f) => x.byFamily[f]).map((f) => `${familyName(f)} ${est(x.byFamily[f])}`);
    const title = [`${fmt(x.key)}: ${est(x.costUsd)} · ${tokenCount(x.tokens)} tokens`, ...parts].join("\n");
    return h("div", { class: "costs-col", title },
      h("div", { class: "costs-stack", style: `height:${max ? Math.max((x.costUsd / max) * 100, x.costUsd ? 2 : 0) : 0}%` },
        ...families.filter((f) => x.byFamily[f]).map((f) => h("span", { class: `costs-seg ${familyClass(f)}`, style: `flex-grow:${x.byFamily[f]}` }))));
  };
  const mid = d.series[Math.floor((d.series.length - 1) / 2)];
  const label = d.unit === "month" ? _t("Custo por mês") : _t("Custo por dia");
  return card({ class: "costs-chart-card" }, cardHead(label,
    h("div", { class: "costs-legend" }, ...families.map((f) => h("span", { class: "costs-key" }, h("span", { class: `costs-swatch ${familyClass(f)}` }), familyName(f))))),
    h("div", { class: "costs-chart" },
      h("div", { class: "costs-scale xs muted num" }, h("span", { text: est(max) }), h("span", { text: est(max / 2) }), h("span", { text: "0" })),
      h("div", { class: "costs-cols", role: "img", "aria-label": label }, ...d.series.map(col))),
    h("div", { class: "costs-axis xs muted" }, h("span", { text: fmt(d.series[0].key) }), d.series.length > 2 ? h("span", { text: fmt(mid.key) }) : null,
      h("span", { text: fmt(d.series[d.series.length - 1].key) })));
}

/** A share of the period's total: a thin bar and the percentage. */
function shareCell(part, total) {
  const pct = total ? (part / total) * 100 : 0;
  return h("div", { class: "costs-share", title: `${Math.round(pct)}%` }, h("span", { class: "costs-share-track" }, h("span", { style: `width:${Math.max(pct, part ? 1 : 0)}%` })),
    h("span", { class: "xs muted num", text: `${Math.round(pct)}%` }));
}
const minutes = (ms) => { const m = Math.round(Number(ms) / 60000); return m >= 120 ? `${(m / 60).toFixed(1).replace(".", DECIMAL)} h` : `${m} min`; };

function costsModels(d) {
  const measured = d.byModel.some((m) => m.label !== null || m.family !== null);
  const nameOf = (m) => m.label === null && m.family === null ? _t("Antes da medição") : m.label || _t("Outros");
  const rows = d.byModel.map((m) => costsRow(d, "model", m, nameOf(m), [
    td(_t("Modelo"), h("span", { class: "row costs-model" }, h("span", { class: `costs-swatch ${familyClass(m.family)}` }),
      h("strong", { text: nameOf(m) }))),
    td(_t("Entrada"), m.input ? tokenCount(m.input) : "–", "num"), td(_t("Saída"), m.output ? tokenCount(m.output) : "–", "num"),
    td(_t("Cache lido"), m.cacheRead ? tokenCount(m.cacheRead) : "–", "num"), td(_t("Cache gravado"), m.cacheWrite ? tokenCount(m.cacheWrite) : "–", "num"),
    td(_t("Passos"), String(m.steps), "num"), td(_t("Custo"), est(m.costUsd), "num"), shareCell(m.costUsd, d.total.costUsd)]));
  const n = { num: true };
  return card({ class: "card-flush" }, cardHead(_t("Por modelo")),
    table([_t("Modelo"), { label: _t("Entrada"), ...n }, { label: _t("Saída"), ...n }, { label: _t("Cache lido"), ...n }, { label: _t("Cache gravado"), ...n },
      { label: _t("Passos"), ...n }, { label: _t("Custo"), ...n }, _t("Parte")], rows),
    measured ? null : h("p", { class: "small muted costs-note", text: _t("Passos de antes da medição só têm o total, sem a divisão por modelo.") }));
}

/** A row that opens the tasks behind its number; one with no task in it stays a plain row. */
function costsRow(d, by, x, name, cells, href) {
  const open = x.tasks ? () => costsTasksDialog({ by, key: x.key, name, days: d.days, href }) : null;
  const share = h("div", { class: "costs-open" }, cells.pop(), h("span", { class: "costs-chevron", "aria-hidden": "true" }, open ? icon("chevron-right", "icon-sm") : null));
  return h("tr", open ? { class: "row-link", tabindex: "0", "aria-label": _t("{0}: ver tarefas", name), title: _t("Ver tarefas"), onclick: open,
    onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) open(); } } : {}, ...cells, td(_t("Parte"), share));
}

/** A small table: name, steps, tokens (or time), money and share. */
function costsTable(d, by, title, col, items, { name, cell, href, time = false }) {
  if (!items.length) return null;
  const total = items.reduce((n, x) => n + x.costUsd, 0);
  const rows = items.map((x) => costsRow(d, by, x, name(x), [td(col, cell ? cell(x) : h("span", { text: name(x) })), td(_t("Passos"), String(x.steps), "num"),
    time ? td(_t("Tempo"), minutes(x.durationMs), "num") : td("Tokens", tokenCount(x.tokens), "num"),
    td(_t("Custo"), est(x.costUsd), "num"), shareCell(x.costUsd, total)], href && href(x)));
  const n = { num: true };
  return card({ class: "card-flush" }, cardHead(title),
    table([col, { label: _t("Passos"), ...n }, time ? { label: _t("Tempo"), ...n } : { label: "Tokens", ...n }, { label: _t("Custo"), ...n }, _t("Parte")], rows));
}
function costsStages(l, d) {
  return costsTable(d, "stage", _t("Por etapa"), _t("Etapa"), d.byStage, { name: (x) => stageName(l, x.stage), time: true });
}
function costsReleases(pid, d) {
  const code = (x) => x.version || `R${x.seq}`;
  return costsTable(d, "release", _t("Por release"), "Release", d.byRelease, {
    name: (x) => x.seq ? `${code(x)} ${x.title || ""}`.trim() : _t("Release removida"),
    cell: (x) => x.seq ? h("span", {}, h("span", { class: "mono xs muted", text: code(x) }), " ", h("span", { text: x.title || "" })) : h("span", { class: "muted", text: _t("Release removida") }),
    href: (x) => x.seq ? `#/p/${pid}/backlog/${x.seq}` : null });
}
function costsPayers(d) {
  if (d.byPayer.length < 2) return null;
  return costsTable(d, "payer", _t("Por pessoa"), _t("Pessoa"), d.byPayer, { name: (x) => x.name || _t("Pessoa removida") });
}
function costsProviders(d) {
  const name = (x) => x.label ? _tx(x.label) : _t("Antes da medição");
  return costsTable(d, "provider", _t("Por provedor"), _t("Provedor"), d.byProvider, { name, cell: (x) => h("span", { text: name(x),
    title: x.provider === "subscription" ? _t("A assinatura tem valor fixo; isto é quanto o mesmo trabalho custaria na API") : x.estimated ? _t("Estimativa pelo preço de tabela") : null }) });
}

/** The tasks behind one row of the report, in the same period; a task opens its own window on top. */
function costsTasksDialog({ by, key, name, days, href }) {
  let d = $("costsTasksDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "costsTasksDialog", "aria-labelledby": "costsTasksTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { title: name, id: "costsTasksTitle" });
  if (href) x.before(iconLink(href, "list", _t("Ver no backlog"), { onclick: () => d.close() }));
  const body = h("div", { class: "dialog-body" }, skeleton(4));
  d.replaceChildren(head, body);
  const load = () => api("GET", `/api/projects/${state.project.id}/costs/tasks?${new URLSearchParams({ by, key, days: String(days), tz: TZ })}`)
    .then((r) => { if (body.isConnected) body.replaceChildren(...costsTaskList(r)); })
    .catch((e) => { if (body.isConnected) body.replaceChildren(errorCard(e, () => { body.replaceChildren(skeleton(4)); load(); })); });
  load();
  d.showModal(); x.focus();
}
function costsTaskList(r) {
  if (!r.items.length) return [empty("list", _t("Nenhuma tarefa encontrada"))];
  const total = [...r.items, r.rest || { costUsd: 0 }].reduce((n, x) => n + x.costUsd, r.moreCostUsd);
  const cells = (x, name) => [td(_t("Tarefa"), name), td(_t("Passos"), String(x.steps), "num"), td(_t("Tempo"), minutes(x.durationMs), "num"),
    td("Tokens", tokenCount(x.tokens), "num"), td(_t("Custo"), est(x.costUsd), "num"), td(_t("Parte"), shareCell(x.costUsd, total))];
  const rows = r.items.map((x) => h("tr", { class: "row-link", tabindex: "0", "aria-label": _t("{0}: ver detalhes", x.title || x.key), onclick: () => openRef(x.key),
    onkeydown: (e) => { if (e.key === "Enter" && e.target === e.currentTarget) openRef(x.key); } },
    ...cells(x, h("span", {}, h("span", { class: "mono xs muted", text: x.key }), " ", h("span", { text: x.title || "" })))));
  // What no task answers for closes the list, so it adds up to the row that was opened.
  if (r.rest) rows.push(h("tr", {}, ...cells(r.rest, h("span", { class: "muted", text: _t("Fora de tarefas") }))));
  const n = { num: true };
  const list = table([_t("Tarefa"), { label: _t("Passos"), ...n }, { label: _t("Tempo"), ...n }, { label: "Tokens", ...n }, { label: _t("Custo"), ...n }, _t("Parte")], rows);
  return [listFilter(list, { placeholder: _t("Buscar tarefa") }), list,
    r.more ? h("p", { class: "small muted", text: r.more === 1 ? _t("Mais 1 tarefa com custo menor.") : _t("Mais {0} tarefas com custo menor.", r.more) }) : null].filter(Boolean);
}

/** The period as a spreadsheet: one line per day (or month) and model family, then the totals per model. */
function costsCsv(l, d) {
  const q = (v) => { const s = String(v ?? ""); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const num = (n) => (Math.round(Number(n) * 10_000) / 10_000).toString();
  const lines = [[d.unit === "month" ? _t("Mês") : _t("Dia"), _t("Modelo"), _t("Custo (US$)")].map(q).join(",")];
  for (const x of d.series) for (const [f, v] of Object.entries(x.byFamily)) lines.push([x.key, familyName(f), num(v)].map(q).join(","));
  lines.push("", [_t("Modelo"), _t("Entrada"), _t("Saída"), _t("Cache lido"), _t("Cache gravado"), _t("Passos"), _t("Custo (US$)")].map(q).join(","));
  for (const m of d.byModel) lines.push([m.label === null && m.family === null ? _t("Antes da medição") : m.label || _t("Outros"), m.input, m.output, m.cacheRead, m.cacheWrite, m.steps, num(m.costUsd)].map(q).join(","));
  lines.push("", [_t("Etapa"), _t("Passos"), "Tokens", _t("Custo (US$)")].map(q).join(","));
  for (const s of d.byStage) lines.push([stageName(l, s.stage), s.steps, s.tokens, num(s.costUsd)].map(q).join(","));
  lines.push("", [_t("Tarefa"), _t("Passos"), "Tokens", _t("Custo (US$)")].map(q).join(","));
  for (const t of d.byTask) lines.push([`${t.key} ${t.title || ""}`.trim(), t.steps, t.tokens, num(t.costUsd)].map(q).join(","));
  const blob = new Blob([`\ufeff${lines.join("\n")}\n`], { type: "text/csv;charset=utf-8" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `${_t("custos")}-${state.project.key || "projeto"}-${d.days ? `${d.days}d` : _t("tudo")}.csv` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
