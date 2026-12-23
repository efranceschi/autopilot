// ── Project: Tempo tab ──
// Where the steps' time went (tests, other tools, the AI, waiting): per day and per
// stage, what was wasted and how each tool did, against the period before.
// Uses app.js, usage.js and costs.js helpers.
const TIME_PARTS = [["testsMs", _t("Testes"), "time-tests"], ["toolsMs", _t("Outras ferramentas"), "time-tools"], ["aiMs", _t("IA trabalhando"), "time-ai"], ["waitMs", _t("Esperando"), "time-wait"]];
const COMMAND_KIND = { tests: _t("Testes"), checks: _t("Build e conferências"), deps: _t("Dependências"), git: "git", files: _t("Ler, buscar e listar"), script: _t("Scripts"), wait: _t("Esperar com sleep"), other: _t("Outros") };
const TIME_ERROR = { cut: _t("Cortado pelo tempo"), refused: _t("Recusado pelas regras"), output: _t("Resposta final fora do formato"), edit: _t("Edição que não se aplicou"), missing: _t("Arquivo que não existe"), command: _t("Comando que terminou com erro"), other: _t("Outros") };

function tabTime(l) {
  const pid = state.project.id;
  if (!state.timeUi || state.timeUi.pid !== pid) state.timeUi = { pid, days: 30 };
  const ui = state.timeUi;
  const td_ = tabData("time", `/api/projects/${pid}/time?${new URLSearchParams({ days: String(ui.days), tz: TZ })}`);
  const bar = h("div", { class: "costs-bar" }, h("div", { class: "segmented", role: "group", "aria-label": _t("Período") },
    ...COST_PERIODS.map(([n, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.days === n), text: label,
      onclick: () => { ui.days = n; scheduleRender(); } }))));
  const wait = tabDataState(td_, 6);
  if (wait) return [bar, wait];
  const d = td_.data;
  // Steps from before the measure are counted a few at a time: ask for the rest.
  if (d.partial && !td_.loading) { td_.stale = true; scheduleRender(); }
  if (!d.total.steps) return [bar, card({}, empty("clock", _t("Nada rodou neste período"), _t("O tempo aparece aqui assim que um passo termina.")))];
  return [bar, timeKpis(d), timeChart(d), timeStages(l, d), h("div", { class: "costs-grid" }, timeWaste(d), timeErrors(d), timeTools(d), timeCommands(d))].filter(Boolean);
}

const percent = (part, all) => (all ? Math.round((part / all) * 100) : 0);
/** "12 min (-20%)": the same number in the period before. */
function timeBefore(days, now, before) {
  if (!before) return "";
  const delta = Math.round(((now - before) / before) * 100);
  return _t("{0} dias antes: {1} ({2})", days, minutes(before), `${delta > 0 ? "+" : ""}${delta}%`);
}

function timeKpis(d) {
  const tile = (label, value, note) => h("div", { class: "costs-kpi" }, h("span", { class: "small muted", text: label }), h("strong", { class: "num", text: value }), h("span", { class: "xs muted", text: note || "" }));
  return h("div", { class: "costs-kpis" },
    tile(_t("Tempo de execução"), minutes(d.total.totalMs), timeBefore(d.days, d.total.totalMs, d.previousMs)),
    tile(_t("Média por tarefa pronta"), d.perTask.ms === null ? "–" : minutes(d.perTask.ms), d.perTask.ms === null ? "" : timeBefore(d.days, d.perTask.ms, d.perTask.previousMs)),
    tile(_t("Rodando testes"), `${percent(d.total.testsMs, d.total.totalMs)}%`, minutes(d.total.testsMs)),
    tile(_t("Marcos aprovados de primeira"), d.gates.first ? _t("{0} de {1}", d.gates.passed, d.gates.first) : "–", ""));
}

/** The four parts of one row's time, as one thin bar. */
function timeSplit(x) {
  const parts = TIME_PARTS.filter(([k]) => x[k] > 0);
  return h("div", { class: "time-split", title: parts.map(([k, label]) => `${label}: ${minutes(x[k])}`).join("\n") }, ...parts.map(([k, , cls]) => h("span", { class: cls, style: `flex:${x[k]} 0 0` })));
}

function timeChart(d) {
  const max = Math.max(...d.series.map((x) => x.totalMs), 0);
  const fmt = (key) => d.unit === "month"
    ? new Date(`${key}-15T12:00:00`).toLocaleDateString(LOCALE, { month: "short", year: "2-digit" })
    : new Date(`${key}T12:00:00`).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
  const col = (x) => {
    const parts = TIME_PARTS.filter(([k]) => x[k] > 0);
    return h("div", { class: "costs-col", title: [`${fmt(x.key)}: ${minutes(x.totalMs)}`, ...parts.map(([k, label]) => `${label} ${minutes(x[k])}`)].join("\n") },
      h("div", { class: "costs-stack", style: `height:${max && x.totalMs ? Math.max((x.totalMs / max) * 100, 2) : 0}%` },
        ...parts.map(([k, , cls]) => h("span", { class: `costs-seg ${cls}`, style: `flex-grow:${x[k]}` }))));
  };
  const label = d.unit === "month" ? _t("Tempo por mês") : _t("Tempo por dia");
  const mid = d.series[Math.floor((d.series.length - 1) / 2)];
  return card({ class: "costs-chart-card" }, cardHead(label,
    h("div", { class: "costs-legend" }, ...TIME_PARTS.map(([, name, cls]) => h("span", { class: "costs-key" }, h("span", { class: `costs-swatch ${cls}` }), name)))),
    h("div", { class: "costs-chart" },
      h("div", { class: "costs-scale xs muted num" }, h("span", { text: minutes(max) }), h("span", { text: minutes(max / 2) }), h("span", { text: "0" })),
      h("div", { class: "costs-cols", role: "img", "aria-label": label }, ...d.series.map(col))),
    h("div", { class: "costs-axis xs muted" }, h("span", { text: fmt(d.series[0].key) }), d.series.length > 2 ? h("span", { text: fmt(mid.key) }) : null,
      h("span", { text: fmt(d.series[d.series.length - 1].key) })));
}

const timeNum = { num: true };
function timeStages(l, d) {
  const rows = d.byStage.map((x) => h("tr", {}, td(_t("Etapa"), stageName(l, x.stage)), td(_t("Passos"), String(x.steps), "num"), td(_t("Tempo"), minutes(x.totalMs), "num"),
    td(_t("Divisão"), timeSplit(x)), td(_t("Parte"), shareCell(x.totalMs, d.total.totalMs))));
  return card({ class: "card-flush" }, cardHead(_t("Por etapa")), table([_t("Etapa"), { label: _t("Passos"), ...timeNum }, { label: _t("Tempo"), ...timeNum }, _t("Divisão"), _t("Parte")], rows));
}

/** Time that gave no new work; the kinds may overlap, so there is no total. */
function timeWaste(d) {
  const items = [[_t("Tarefas de correção do gate"), d.waste.fixes], [_t("Passos que falharam ou foram parados"), d.waste.failed], [_t("Comandos cortados pelo tempo"), d.waste.cut]].filter(([, x]) => x.n);
  if (!items.length) return null;
  return card({ class: "card-flush" }, cardHead(_t("Refeito ou perdido")), table([_t("Motivo"), { label: _t("Vezes"), ...timeNum }, { label: _t("Tempo"), ...timeNum }, _t("Parte")],
    items.map(([name, x]) => h("tr", {}, td(_t("Motivo"), name), td(_t("Vezes"), String(x.n), "num"), td(_t("Tempo"), minutes(x.ms), "num"), td(_t("Parte"), shareCell(x.ms, d.total.totalMs))))));
}
function timeErrors(d) {
  if (!d.errors.length) return null;
  const all = d.errors.reduce((n, x) => n + x.n, 0);
  return card({ class: "card-flush" }, cardHead(_t("Erros das ferramentas")), table([_t("Motivo"), { label: _t("Vezes"), ...timeNum }, _t("Parte")],
    d.errors.map((x) => h("tr", {}, td(_t("Motivo"), TIME_ERROR[x.cause] || TIME_ERROR.other), td(_t("Vezes"), String(x.n), "num"), td(_t("Parte"), shareCell(x.n, all))))));
}
const seconds = (ms) => ms < 60_000 ? `${ms < 9_950 ? (ms / 1000).toFixed(1).replace(".", DECIMAL) : Math.round(ms / 1000)} s` : minutes(ms);
function timeTools(d) {
  if (!d.tools.length) return null;
  const name = (n) => n === "StructuredOutput" ? _t("Resposta final") : n === "autopilot" ? "Auto Pilot" : n;
  const calls = d.tools.reduce((n, x) => n + x.n, 0);
  // What Auto Pilot runs by itself is no choice of the AI's.
  const chosen = calls - (d.tools.find((x) => x.name === "autopilot") || { n: 0 }).n;
  const bash = (d.tools.find((x) => x.name === "bash") || { n: 0 }).n;
  return card({ class: "card-flush" }, cardHead(_t("Ferramentas"), h("span", { class: "badge badge-muted", text: _t("{0} fora do Bash", `${Math.round((1 - bash / (chosen || 1)) * 100)}%`) })), table([_t("Ferramenta"), { label: _t("Chamadas"), ...timeNum }, { label: _t("Erros"), ...timeNum }, { label: _t("Tempo"), ...timeNum }, _t("Parte")],
    d.tools.map((x) => h("tr", {}, td(_t("Ferramenta"), name(x.name)), td(_t("Chamadas"), String(x.n), "num"), td(_t("Erros"), x.errors ? String(x.errors) : "–", "num"),
      td(_t("Tempo"), seconds(x.ms), "num"), td(_t("Parte"), shareCell(x.n, calls))))));
}
function timeCommands(d) {
  if (!d.commands.length) return null;
  const ms = d.commands.reduce((n, x) => n + x.ms, 0);
  return card({ class: "card-flush" }, cardHead(_t("Comandos do Bash")), table([_t("Para quê"), { label: _t("Vezes"), ...timeNum }, { label: _t("Tempo"), ...timeNum }, _t("Parte")],
    d.commands.map((x) => h("tr", {}, td(_t("Para quê"), COMMAND_KIND[x.kind] || COMMAND_KIND.other), td(_t("Vezes"), String(x.n), "num"), td(_t("Tempo"), seconds(x.ms), "num"), td(_t("Parte"), shareCell(x.ms, ms))))));
}
