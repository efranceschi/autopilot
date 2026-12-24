// ── Project: Esforço ──
// The automatic course correction of model and effort (src/course.ts): the report tab (where the project is on the
// five steps, what each milestone needed and every change) and Configurações › Ajuste automático (on or off, floor and
// ceiling, the rules). Uses app.js and usage.js helpers.

/** A step of the ladder as people read it: "Sonnet · Alto". */
function courseName(ladder, n) {
  const x = ladder[n - 1];
  if (!x) return String(n);
  const real = modelLabel(state.me && state.me.models && state.me.models[x.model]).replace(/\s[\d.]+$/, "");
  return `${real || MODEL_LEVEL_NAMES[x.model]} · ${EFFORT_NAMES[x.effort]}`;
}
const courseData = () => tabData("course", `/api/projects/${state.project.id}/course`);
function coursePut(body, okMsg) {
  return act(null, async () => { await api("PUT", `/api/projects/${state.project.id}/course`, body); invalidateTabData(); scheduleRender(); }, okMsg);
}

function tabCourse() {
  const cd = courseData(), wait = tabDataState(cd, 6);
  if (wait) return wait;
  const d = cd.data;
  if (!d.on) {
    return card({}, empty("gauge", _t("Ajuste automático desligado"), null,
      canManage() ? btn(_t("Ligar"), () => coursePut({ on: true }, _t("Salvo.")), { variant: "primary", ic: "play" }) : null));
  }
  return [courseTiles(d),
    d.milestones.length ? card({}, cardHead(_t("Degrau por marco")), courseChart(d)) : null,
    d.changes.length ? card({}, cardHead(_t("Ajustes de curso")), courseLog(d)) : null,
    d.milestones.length ? card({ class: "card-flush" }, h("div", { class: "course-head" }, cardHead(_t("Marcos"))), courseTable(d)) : null].filter(Boolean);
}

function courseTiles(d) {
  const judged = d.milestones.filter((m) => m.attempts);
  const avg = (list, f) => list.reduce((n, x) => n + f(x), 0) / (list.length || 1);
  const num = (n) => n.toFixed(1).replace(".", DECIMAL);
  const tile = (label, value, note, extra) => h("div", { class: "costs-kpi" }, h("span", { class: "small muted", text: label }),
    h("div", { class: "course-value" }, h("strong", { class: "num", text: value }), extra || null), h("span", { class: "xs muted", text: note || "" }));
  const lockText = d.lock ? _t("Destravar") : _t("Travar neste degrau");
  const lock = canManage() ? btn("", () => coursePut({ locked: !d.lock }, d.lock ? _t("Degrau destravado.") : _t("Degrau travado.")),
    { size: "sm", variant: d.lock ? "primary" : "ghost", ic: "lock", title: lockText, ariaLabel: lockText }) : null;
  return h("div", { class: "costs-kpis" },
    tile(_t("Degrau atual"), _t("{0} de {1}", d.level, d.ladder.length), courseName(d.ladder, d.level), lock),
    tile(_t("Aprovados de primeira"), judged.length ? _t("{0} de {1}", judged.filter((m) => m.firstTry).length, judged.length) : "–", _t("últimos marcos")),
    tile(_t("Tentativas por marco"), judged.length ? num(avg(judged, (m) => m.attempts)) : "–", _t("média")),
    tile(_t("Custo por marco"), judged.length ? est(avg(judged, (m) => m.costUsd)) : "–", _t("média")));
}

/** The step each milestone started at (dot) and climbed to (ring), oldest first. */
function courseChart(d) {
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, text) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const list = d.milestones.filter((m) => m.start);
  if (!list.length) return h("p", { class: "small muted", text: _t("Aparece a partir do próximo marco.") });
  const W = 900, H = 220, L = 34, step = (W - L - 16) / Math.max(list.length, 8);
  const y = (n) => H - 34 - ((n - 1) * (H - 52)) / (d.ladder.length - 1);
  const svg = el("svg", { class: "course-chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": _t("Degrau por marco") });
  for (let n = 1; n <= d.ladder.length; n++) {
    svg.append(el("line", { class: "course-grid", x1: L, x2: W - 8, y1: y(n), y2: y(n) }), el("text", { class: "course-axis", x: 12, y: y(n) + 4 }, String(n)));
  }
  svg.append(el("polyline", { class: "course-line", points: list.map((m, i) => `${L + step * (i + 0.5)},${y(m.start)}`).join(" ") }));
  list.forEach((m, i) => {
    const x = L + step * (i + 0.5), g = el("g");
    g.append(el("title", {}, `${m.label || m.title}: ${courseName(d.ladder, m.reached || m.start)}`));
    if (m.reached > m.start) g.append(el("line", { class: "course-climb", x1: x, x2: x, y1: y(m.start), y2: y(m.reached) }), el("circle", { class: "course-reached", cx: x, cy: y(m.reached), r: 6 }));
    g.append(el("circle", { class: "course-start", cx: x, cy: y(m.start), r: 5 }), el("text", { class: "course-axis", x, y: H - 8, "text-anchor": "middle" }, m.label || ""));
    svg.append(g);
  });
  const key = (cls, text) => h("span", { class: "row xs muted" }, h("span", { class: `course-key ${cls}`, "aria-hidden": "true" }), text);
  return h("div", { class: "stack-sm" }, h("div", { class: "row" }, key("is-start", _t("Começou")), key("is-reached", _t("Subiu até"))), h("div", { class: "flow-wrap" }, svg));
}

/** Every change, newest first; the climbs of one milestone make one line. */
function courseLog(d) {
  const rows = [];
  for (const c of d.changes) {
    const climb = c.reason === "gate_failed" || c.reason === "last_attempt";
    const prev = rows[rows.length - 1];
    if (climb && prev && prev.climb && prev.milestone === c.milestone) {
      prev.from = c.from; prev.fails++; prev.last = prev.last || c.reason === "last_attempt";
    } else rows.push({ ...c, climb, fails: 1, last: c.reason === "last_attempt" });
  }
  const why = (r) => r.climb
    ? r.last ? _t("Rodadas esgotadas: última tentativa um degrau acima") : r.fails === 1 ? _t("Os testes do marco reprovaram") : _t("Os testes do marco reprovaram {0} vezes", r.fails)
    : r.reason === "learned_up" ? _t("Marcos seguidos precisaram subir")
    : r.reason === "learned_down" ? _t("Marcos seguidos aprovados de primeira")
    : r.reason === "test_failed" ? _t("{0} reprovou de primeira no degrau abaixo", r.milestone || "")
    : r.reason === "locked" ? _t("Degrau travado") : _t("Degrau destravado");
  return h("ul", { class: "course-log" }, ...rows.map((r) => {
    const ic = r.to > r.from ? "chevron-up" : r.to < r.from ? "chevron-down" : "lock";
    return h("li", {}, h("span", { class: `course-mark ${r.to > r.from ? "is-up" : r.to < r.from ? "is-down" : ""}` }, icon(ic, "icon-sm")),
      h("strong", { class: "small", text: r.climb ? r.milestone || "" : _t("Projeto") }),
      h("span", { class: "small num", text: r.from === r.to ? String(r.to) : `${r.from} → ${r.to}` }),
      h("span", { class: "small muted course-why", text: why(r) }),
      h("span", { class: "xs muted", text: ago(r.at) }));
  }));
}

function courseTable(d) {
  return table([_t("Marco"), { label: _t("Começou"), num: true }, { label: _t("Chegou"), num: true }, { label: _t("Tentativas"), num: true }, { label: _t("Custo"), num: true }],
    [...d.milestones].reverse().map((m) => h("tr", {},
      td(_t("Marco"), m.label || m.title), td(_t("Começou"), m.start ? String(m.start) : "–", "num"), td(_t("Chegou"), m.reached ? String(m.reached) : "–", "num"),
      td(_t("Tentativas"), m.attempts ? String(m.attempts) : "–", "num"), td(_t("Custo"), est(m.costUsd), "num"))));
}

// ── Configurações › Ajuste automático ──
function courseFlow(d) {
  return flightMap({
    label: _t("Plano de voo"),
    cities: {
      ms: { x: 90, y: 190, title: _t("Marco"), sub: _t("começa no degrau do projeto"), below: true },
      build: { x: 270, y: 96, title: _t("Constrói"), sub: _t("degrau {0}", d.level), tone: "accent" },
      gate: { x: 490, y: 150, title: _t("Testes do marco"), sub: _t("o portão julga") },
      done: { x: 690, y: 78, title: _t("Aprovado"), sub: _t("segue"), tone: "success" },
      learn: { x: 870, y: 150, title: _t("Aprende"), sub: _t("próximo marco"), tone: "accent", below: true },
      fail: { x: 560, y: 282, title: _t("Reprovou?"), sub: _t("achados e notas"), tone: "danger", below: true },
      up: { x: 300, y: 268, title: _t("Sobe um degrau"), sub: _t("e corrige, até o teto"), tone: "accent", below: true },
      you: { x: 820, y: 278, title: _t("Sua decisão"), sub: _t("acabou o limite"), tone: "attention", below: true },
    },
    routes: {
      go1: ["ms", "build", -30], go2: ["build", "gate", -26], pass: ["gate", "done", -26], learn: ["done", "learn", -24],
      down: ["gate", "fail", -18, "map-route-bad"], back: ["fail", "up", -26, "map-route-loop"], again: ["up", "gate", -30, "map-route-loop"],
      you: ["fail", "you", 22, "map-route-out"],
    },
    legs: ["go1", "go2", "down", "back", "again", "pass", "learn"],
  });
}

function settingsCourse() {
  const pid = state.project.id;
  const cd = courseData(), wait = tabDataState(cd, 6);
  if (wait) return wait;
  const d = cd.data;
  const on = h("input", { type: "checkbox", role: "switch", checked: d.on });
  on.addEventListener("change", () => coursePut({ on: on.checked }, _t("Salvo.")));
  const head = h("label", { class: "check course-toggle" }, on, _t("Ajustar sozinho"));
  if (!d.on) return head;

  // Floor, ceiling and the rules' numbers are saved together.
  const saved = { floor: d.floor, ceiling: d.ceiling, budgetUsd: d.budgetUsd, up: d.up, down: d.down };
  if (!state.courseDraft || state.courseDraft.pid !== pid || state.courseDraft.from !== JSON.stringify(saved)) state.courseDraft = { pid, from: JSON.stringify(saved), v: { ...saved } };
  const v = state.courseDraft.v;
  const save = btn(_t("Salvar"), () => coursePut(v, _t("Salvo.")), { variant: "primary", ic: "check" });
  const dirty = () => { save.disabled = JSON.stringify(v) === JSON.stringify(saved); };

  const range = h("span", { class: "badge badge-accent num" });
  const bars = d.ladder.map((_, i) => {
    const n = i + 1;
    return h("button", { type: "button", class: "course-bar", onclick: () => {
      // The nearer of the two ends moves to the step clicked.
      if (n < v.floor || (n <= v.ceiling && n - v.floor < v.ceiling - n)) v.floor = n; else v.ceiling = n;
      drawBars(); dirty();
    } }, h("span", { class: "course-bar-fill", style: `height:${28 + i * 16}px` }, h("strong", { class: "num", text: String(n) })), h("span", { class: "xs", text: courseName(d.ladder, n) }));
  });
  function drawBars() {
    bars.forEach((b, i) => b.setAttribute("aria-pressed", String(i + 1 >= v.floor && i + 1 <= v.ceiling)));
    range.textContent = _t("De {0} a {1}", v.floor, v.ceiling);
  }

  const input = (key, min, max, label) => {
    const el = h("input", { class: "input input-num", type: "number", min, max, step: 1, value: v[key], "aria-label": label });
    el.addEventListener("input", () => { if (el.value !== "" && el.checkValidity()) v[key] = Number(el.value); dirty(); });
    return el;
  };
  const rule = (ic, title, ...body) => h("div", { class: "course-rule" }, h("span", { class: "course-mark" }, icon(ic, "icon-sm")), h("strong", { class: "small", text: title }),
    h("span", { class: "row small muted" }, ...body));
  drawBars(); dirty();
  return [head,
    card({}, cardHead(_t("Plano de voo")), courseFlow(d)),
    card({}, cardHead(_t("Piso e teto"), range), h("div", { class: "course-bars", role: "group", "aria-label": _t("Piso e teto") }, ...bars)),
    card({ class: "stack" }, cardHead(_t("Regras")),
      rule("chevron-up", _t("Portão reprovou"), _t("as correções sobem um degrau")),
      rule("refresh", _t("Rodadas esgotadas"), _t("mais uma tentativa um degrau acima, até US$"), input("budgetUsd", 0, 1000000, _t("Limite em US$"))),
      rule("sparkle", _t("Aprender"), _t("começar acima depois de"), input("up", 1, 20, _t("Marcos para subir")), _t("marcos que precisaram subir")),
      rule("chevron-down", _t("Economizar"), _t("testar abaixo depois de"), input("down", 1, 50, _t("Marcos para descer")), _t("marcos aprovados de primeira")),
      rule("hand", _t("Sempre com você"), _t("achado grave, comando arriscado e limite de gasto")),
      h("div", { class: "row", style: "justify-content:flex-end" }, save))];
}
