"use strict";
/*
 * The project's runway: always on screen in a project, with its name on the left corner and the throttle (stop now,
 * pause, go on) on the right. Each stretch is a milestone of the release, or a stage of the phase before there are
 * milestones, and the plane stands where the work is. Large on the overview; a thin strip once the page scrolls and
 * on the other sections. Only the current mark has text; the others say theirs in a tooltip.
 */

/** The release on the board: its rows of the plan, its milestones and the current one. Null before there is a plan. */
function boardRelease(l) {
  if (!l.plan.some((t) => t.key)) return null;
  const open = l.releases.find((r) => r.kind === "hotfix" && r.status !== "released");
  const seqs = [...new Set(l.plan.map((t) => t.releaseSeq))];
  // The server says which release is on the board (the plan also carries blocked tasks of other releases).
  // An open hotfix goes before everything, as the engine builds it first.
  const seq = l.currentReleaseSeq != null ? l.currentReleaseSeq
    : open ? open.seq : seqs.find((r) => l.plan.some((t) => t.releaseSeq === r && t.releaseStatus !== "released")) ?? seqs[seqs.length - 1];
  const rows = l.plan.filter((t) => t.releaseSeq === seq);
  if (!rows.length) return null;
  const milestones = rows.filter((t, i) => rows.findIndex((x) => x.milestoneSeq === t.milestoneSeq) === i);
  const cur = milestones.find((m) => m.milestoneStatus === "active" || m.milestoneStatus === "qa") || milestones.find((m) => m.milestoneStatus !== "closed") || milestones[milestones.length - 1];
  const tasks = rows.filter((t) => t.key);
  return { seq, rows, rel: rows[0], milestones, cur, tasks, done: tasks.filter((t) => t.status === "done").length, hotfix: open || null };
}
/** The release being worked on. While a new one is conceived or planned, the last one to go out is history: nothing to show. */
function workingRelease(l) {
  const b = boardRelease(l);
  const early = l.project.phase === "conception" || l.project.phase === "planning";
  return early && b && b.rel.releaseStatus === "released" ? null : b;
}
/** "Release 1 — Levantamento" already says the number: the release's own name, without it. */
function releaseName(rel) {
  return String(rel.release || "").replace(new RegExp(`^\\s*release\\s*${rel.releaseSeq}\\s*[—–:·-]?\\s*`, "i"), "") || `Release ${rel.releaseSeq}`;
}

/**
 * What the runway shows, from the lifecycle: the marks (st: done, cur or todo; x and w are fractions of the runway),
 * how far the work is (p, 0 to 1), the text of the moment and whether it is in the air (the release went out).
 */
function runwayModel(l) {
  const pr = l.project, idle = pr.engine === "idle";
  const early = pr.phase === "conception" || pr.phase === "planning";
  // The plan is written before it is reviewed: from then on the runway shows the milestones it brings.
  const b = pr.phase === "conception" || idle ? null : workingRelease(l);
  const out = { marks: [], p: 0, sub: PHASES[pr.phase] || "", end: _t("Decolagem"), air: false, code: "", name: "", since: null, parked: early };
  if (idle) return { ...out, sub: "" };
  let stage = null;
  if (early) {
    const proto = pr.quality_preset === "prototype";
    out.end = pr.phase === "conception" ? PHASES.planning : PHASES.construction;
    let from = (l.phases && l.phases[pr.phase] && l.phases[pr.phase].start) || null;
    for (const s of l.stages.filter((x) => x.phase === pr.phase && x.status !== "skipped")) {
      const done = s.status === "done";
      out.marks.push({ key: s.key, code: "", name: (proto && PROTO_LABELS[s.key]) || s.label, n: 1, d: done ? 1 : 0, closed: done, from: s.fixingSince || from, to: done ? s.updatedAt : null });
      if (done || s.fixingSince) from = s.updatedAt;
    }
    stage = out.marks.find((m) => !m.closed) || null;
    if (b) { out.marks = []; out.end = _t("Decolagem"); }
    if (l.awaitingStart) out.sub = `Release ${l.awaitingStart.seq} · ${l.awaitingStart.title}`;
  }
  if (b) {
    const name = releaseName(b.rel);
    if (!early) out.sub = `${name === `Release ${b.seq}` || /^R\d/i.test(name) ? name : `Release ${b.seq} · ${name}`} · ${_t("{0} de {1} tarefas", b.done, b.tasks.length)}`;
    let from = b.rel.releaseStartedAt || null;
    for (const m of b.milestones) {
      const tasks = b.tasks.filter((t) => t.milestoneSeq === m.milestoneSeq), closed = m.milestoneStatus === "closed";
      const quality = m.milestoneKind === "quality";
      out.marks.push({ key: `m${m.milestoneSeq}`, code: quality ? "" : m.label || `M${b.seq}.${m.milestoneSeq}`, name: quality ? PHASES.quality : m.milestone, tasks: tasks.length, n: tasks.length || 1,
        d: tasks.filter((t) => t.status === "done" || t.status === "skipped").length, closed, current: m === b.cur, score: closed ? m.gateScore : null, from, to: closed ? m.milestoneClosedAt : null });
      if (closed && m.milestoneClosedAt) from = m.milestoneClosedAt;
    }
    out.air = b.rel.releaseStatus === "released";
  } else if (!early) out.air = pr.phase === "stable" || pr.phase === "operate";

  // A stretch is as long as its tasks, but never too short to see.
  const marks = out.marks, total = marks.reduce((a, m) => a + m.n, 0);
  const w = marks.map((m) => Math.max(m.n / total, 0.85 / marks.length)), sum = w.reduce((a, x) => a + x, 0);
  let x = 0;
  marks.forEach((m, i) => { m.x = x; m.w = w[i] / sum; x += m.w; });
  const cur = early && b ? null : marks.find((m) => m.current && !m.closed) || marks.find((m) => !m.closed) || null;
  for (const m of marks) m.st = m.closed ? "done" : m === cur ? "cur" : "todo";
  if (out.air) return { ...out, p: 1, code: _t("Decolou"), sub: b && b.rel.releasedAt ? `${releaseName(b.rel)} · ${smartWhen(b.rel.releasedAt)}` : out.sub };
  if (early && b) return { ...out, code: stage ? stage.name : PHASE_VERB[pr.phase] || "", since: stage && stage.from };
  if (cur) {
    // Everything done but not tested yet is still before the mark; a stage has no tasks to count, so it shows halfway.
    const part = cur.tasks === undefined ? 0.5 : Math.min(cur.d / cur.n, 0.94);
    return { ...out, p: cur.x + cur.w * part, code: cur.code || cur.name, name: cur.code ? cur.name : "", since: cur.from };
  }
  // Every mark behind: the plane holds at the end until the release goes out (or the next phase starts).
  const moment = b && constructionMoment(b.rel, b.cur, b.tasks, l);
  return { ...out, p: marks.length ? 1 : 0, code: moment ? moment.text : PHASE_VERB[pr.phase] || "" };
}

/** The tooltip of a mark: its name, then what is known of it. */
function runwayFacts(m) {
  const took = m.from && m.to ? tms(m.to) - tms(m.from) : 0;
  return [[m.code, _tx(m.name)].filter(Boolean).join(" "),
    ...(m.st === "done" ? [m.score != null ? _t("nota {0}", m.score) : null, m.to ? _t("Pronto {0}", smartWhen(m.to)) : null, took >= 1000 ? _t("levou {0}", runFor(took)) : null]
      : m.tasks ? [m.st === "cur" ? _t("{0} de {1} tarefas prontas", m.d, m.tasks) : m.tasks === 1 ? _t("1 tarefa") : _t("{0} tarefas", m.tasks)]
        : [m.st === "cur" ? _t("em andamento") : _t("a fazer")])].filter(Boolean);
}

/**
 * The people of the first phases, drawn in the clay look of the illustrations: passengers climb the stairs while the
 * project is being conceived, and a marshaller with lit wands holds it at the start while it is being planned.
 */
function runwayCrew() {
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, ...kids) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };
  const clay = (id, light, dark) => el("linearGradient", { id: `rwy-${id}`, x1: 0, y1: 0, x2: 1, y2: 1 }, el("stop", { offset: 0, "stop-color": light }), el("stop", { offset: 1, "stop-color": dark }));
  const fill = (id) => `url(#rwy-${id})`;
  const defs = el("defs", {}, clay("indigo", "#7C6BF2", "#4534BD"), clay("lavender", "#C9C0FF", "#8D7DF0"), clay("navy", "#46507A", "#222A47"), clay("mint", "#4FD39A", "#1B8259"), clay("white", "#FCFCFF", "#BFC3DC"),
    clay("skin1", "#FFD9BC", "#E3A57F"), clay("skin2", "#C98D66", "#8E5636"), clay("skin3", "#F1BE95", "#C68558"), clay("amber", "#FFE3A0", "#FB9A1E"));
  // A passenger from the side, walking left; the feet stand on 0,0.
  const passenger = (i, skin, hair, coat, bag) => el("g", { class: "rwy-pax", style: `--i:${i}` }, el("g", { class: "rwy-walk" },
    el("rect", { class: "rwy-leg", x: -3.6, y: -9, width: 3.6, height: 9, rx: 1.8, fill: fill("navy") }), el("rect", { class: "rwy-leg rwy-leg-b", x: 0.4, y: -9, width: 3.6, height: 9, rx: 1.8, fill: fill("navy") }),
    el("rect", { x: 4, y: -17, width: 5, height: 8, rx: 2, fill: fill(bag) }),
    el("rect", { x: -5.5, y: -20, width: 11, height: 13.5, rx: 5, fill: fill(coat) }),
    el("circle", { cx: 0, cy: -25, r: 5.4, fill: fill(skin) }),
    el("path", { d: "M-4.2,-28.4 Q-2,-32.2 2.4,-30.9 Q6.6,-29.4 5.6,-23.6 Q3.6,-23 3.2,-26.2 Q-.6,-26.6 -4.2,-28.4Z", fill: hair })));
  const steps = Array.from({ length: 7 }, (_, i) => el("rect", { x: 15 + i * 6.6, y: 40 + i * 5.6, width: 9, height: 3, rx: 1.4, fill: fill("white") }));
  const boarding = el("svg", { class: "rwy-boarding", viewBox: "0 0 170 82" },
    el("path", { d: "M2,40 L20,40 L66,79 L40,79 L2,47Z", fill: fill("indigo") }), el("circle", { cx: 34, cy: 78, r: 3.4, fill: "#1C2138" }), el("circle", { cx: 58, cy: 78, r: 3.4, fill: "#1C2138" }),
    el("rect", { x: 0, y: 38, width: 21, height: 4, rx: 2, fill: fill("white") }), ...steps,
    passenger(0, "skin1", "#5B3A29", "lavender", "indigo"), passenger(1, "skin2", "#231F2E", "mint", "navy"), passenger(2, "skin3", "#C9803C", "white", "lavender"),
    passenger(3, "skin1", "#2B2A3D", "indigo", "mint"), passenger(4, "skin2", "#3B2620", "lavender", "white"),
    // The near handrail passes in front of who climbs.
    el("path", { d: "M3,24 L20,24 L66,63 M3,24 V40 M20,24 V40 M43,43.5 V60 M66,63 V78", fill: "none", stroke: "#A99CFF", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" }));
  const wand = (side) => el("g", { class: `rwy-arm rwy-arm-${side}` },
    el("rect", { x: -2.6, y: -15, width: 5.2, height: 17, rx: 2.6, fill: fill("navy") }), el("circle", { cx: 0, cy: -15.5, r: 2.9, fill: fill("skin1") }),
    el("rect", { class: "rwy-wand", x: -2, y: -33, width: 4, height: 17, rx: 2, fill: fill("amber") }));
  const marshal = el("svg", { class: "rwy-marshal", viewBox: "0 0 70 76" },
    el("rect", { x: 28, y: 52, width: 6.4, height: 21, rx: 3.2, fill: fill("navy") }), el("rect", { x: 35.6, y: 52, width: 6.4, height: 21, rx: 3.2, fill: fill("navy") }),
    el("g", { transform: "translate(27.5 38)" }, wand("a")), el("g", { transform: "translate(42.5 38)" }, wand("b")),
    el("rect", { x: 25.5, y: 33, width: 19, height: 24, rx: 8, fill: fill("lavender") }), el("rect", { x: 25.6, y: 45, width: 18.8, height: 3.4, fill: "#FFE3A0" }), el("rect", { x: 33.4, y: 33.4, width: 3.2, height: 23, fill: "#FFE3A0" }),
    el("circle", { cx: 35, cy: 24, r: 9, fill: fill("skin1") }), el("path", { d: "M25.6,22 Q26,12.5 35,12.5 Q44,12.5 44.4,22 Q35,17.6 25.6,22Z", fill: fill("white") }),
    el("circle", { cx: 25.8, cy: 25, r: 3.4, fill: fill("indigo") }), el("circle", { cx: 44.2, cy: 25, r: 3.4, fill: fill("indigo") }),
    el("circle", { cx: 31.8, cy: 25, r: 1.1, fill: "#2B2A3D" }), el("circle", { cx: 38.2, cy: 25, r: 1.1, fill: "#2B2A3D" }), el("path", { d: "M32.4,28.6 Q35,30.8 37.6,28.6", fill: "none", stroke: "#8E5636", "stroke-width": 1.2, "stroke-linecap": "round" }));
  // The colours sit in a drawing of their own: inside one that is hidden, the browser would not paint them.
  return [el("svg", { width: 0, height: 0, style: "position:absolute" }, defs), boarding, marshal];
}

const rwy = { el: null, sig: "", pid: null, big: false, slim: null, sliding: false, busy: false };
const RWY_SLIM = 92; // --rwy-slim in runway.css
const rwyPct = (x) => `${(x * 100).toFixed(2)}%`;

function runwayBuild() {
  const img = (cls, name) => h("img", { class: cls, src: `/brand/ill/runway-${name}.webp`, alt: "", decoding: "async" });
  const x = rwy;
  x.lit = h("i"); x.thr = h("div"); x.rail = h("i"); x.lights = h("div", { class: "rwy-track" });
  x.plane = h("div", { class: "rwy-plane" }, h("span", { class: "rwy-trail" }), img("", "plane"), ...runwayCrew());
  x.tag = h("div", { class: "rwy-tag rwy-say" }); x.end = h("span", { class: "rwy-end rwy-end-b" });
  x.hits = h("ol", { class: "rwy-hits" });
  x.scene = h("div", { class: "rwy-scene" },
    h("div", { "aria-hidden": "true" }, img("rwy-c1", "cloud-1"), img("rwy-c2", "cloud-2"), img("rwy-c3", "cloud-2"), img("rwy-tower", "tower"),
      h("div", { class: "rwy-slab" },
        h("div", { class: "rwy-top" }, h("div", { class: "rwy-track" }, h("div", { class: "rwy-dash" }, x.lit), x.thr, h("div", { class: "rwy-rail" }, x.rail))), x.lights),
      h("div", { class: "rwy-mover" }, x.plane, x.tag),
      h("span", { class: "rwy-end rwy-end-a", text: _t("Início") }), x.end),
    x.hits);
  x.scroll = h("div", { class: "rwy-scroll", onscroll: () => runwayTip() }, x.scene);
  x.title = h("h1"); x.sub = h("p", { class: "rwy-sub num" }); x.say = h("p", { class: "rwy-say num" });
  x.tip = h("div", { class: "rwy-tip num", role: "tooltip", hidden: true });
  x.knob = h("span", { class: "rwy-knob" });
  x.range = h("input", { type: "range", min: "0", max: "2", step: "1", "aria-label": _t("Andamento do projeto"), title: `${_t("Parar agora")} · ${_t("Terminar o que está rodando")} · ${_t("Continuar")}`,
    oninput: () => { x.sliding = true; runwayKnob(); }, onchange: () => { x.sliding = false; runwayThrottle(Number(x.range.value)); }, onblur: () => { x.sliding = false; } });
  x.lever = h("div", { class: "rwy-lever" }, icon("stop"), icon("pause"), icon("play"), x.knob, x.range);
  x.el = $("runway");
  x.el.replaceChildren(x.scroll, h("div", { class: "rwy-name" }, x.title, x.sub, x.say), x.lever, x.tip);
  addEventListener("scroll", runwayPlace, { passive: true });
  addEventListener("resize", runwayPlace);
  addEventListener("keydown", (e) => { if (e.key === "Escape") runwayTip(); });
}

/** Draws the runway of the open project. The elements stay, so the plane moves and the focus is kept. */
function runwayShow() {
  if (!rwy.el) runwayBuild();
  const p = state.project, l = state.lifecycle, pr = l.project, x = rwy, m = runwayModel(l);
  const paused = pr.settings && pr.settings.paused, stopped = pr.engine === "blocked", waits = pendingCount(l) > 0, hold = heldStep();
  const moving = pr.engine === "running" && !paused && !stopped && !waits && !hold;
  const tone = m.air ? "success" : pr.engine === "idle" || paused ? "quiet" : stopped ? "danger" : waits ? "attention" : hold ? "quiet" : "";
  const fresh = x.pid !== p.id;
  x.pid = p.id;
  x.el.hidden = false;
  x.el.dataset.tone = tone;
  x.el.classList.toggle("rwy-still", !moving);
  x.el.classList.toggle("rwy-many", m.marks.length > 10);
  // Another project: the plane is already there, it does not fly over from the last one.
  x.el.classList.toggle("rwy-jump", fresh);
  x.el.style.setProperty("--p", rwyPct(m.p));
  x.el.style.setProperty("--n", String(m.marks.length));
  // Until the construction starts the plane stands at the start, so the runway ahead is all for the milestones.
  x.el.dataset.scene = !m.parked || pr.engine === "idle" ? "" : pr.phase === "conception" ? "boarding" : "marshal";
  x.el.style.setProperty("--at", m.parked ? "0%" : rwyPct(m.p));
  x.plane.className = `rwy-plane${m.air ? " rwy-air" : moving ? " rwy-roll" : ""}`;

  const listed = state.projects && state.projects.find((o) => o.id === p.id);
  x.title.replaceChildren(...[listed ? agentDot(listed) : null, h("span", { text: p.name, title: p.name }), projectStateBadge(l), budgetChip(l)].filter(Boolean));
  x.sub.textContent = m.sub;
  x.end.textContent = m.end;
  const say = () => m.code ? [h("b", { text: m.code }), m.name ? h("span", { text: m.name }) : null,
    moving && m.since ? h("small", { class: "num", "data-dur": String(tms(m.since)), text: runFor(Date.now() - tms(m.since)) }) : null].filter(Boolean) : [];
  x.tag.hidden = !m.code;
  x.tag.replaceChildren(...say()); x.say.replaceChildren(...say());

  const sig = JSON.stringify([p.id, m.marks, m.air]);
  if (sig !== x.sig) { x.sig = sig; runwayMarks(m); }
  // The throttle: only for who may pause, and only while there is something to pause.
  x.lever.hidden = !can("resume") || pr.engine === "idle" || pr.engine === "done";
  if (!x.sliding && !x.busy) { x.range.value = String(runwayStop(pr)); runwayKnob(); }
  runwayPlace();
  if (fresh) { void x.el.offsetWidth; x.el.classList.remove("rwy-jump"); }
}
function runwayHide() {
  if (!rwy.el || rwy.el.hidden) return;
  runwayTip();
  rwy.el.hidden = true; rwy.slim = null;
  delete $("appView").dataset.runway;
}

function runwayMarks(m) {
  const x = rwy;
  runwayTip();
  x.thr.replaceChildren(...(m.marks.length ? [h("span", { class: "rwy-thr rwy-on", style: "left:0" })] : []),
    ...m.marks.map((k) => h("span", { class: `rwy-thr${k.closed ? " rwy-on" : ""}`, style: `left:${rwyPct(k.x + k.w)}` })));
  x.lights.replaceChildren(...m.marks.map((k) => {
    const n = Math.max(2, Math.round(k.w * 18)), on = k.closed ? n : Math.min(n - 1, Math.floor((n * k.d) / k.n));
    return h("div", { class: `rwy-lights rwy-${k.st}`, style: `left:${rwyPct(k.x)};width:${rwyPct(k.w)}` }, ...Array.from({ length: n }, (_, i) => h("i", { class: i < on ? "rwy-on" : null, style: `--i:${i}` })));
  }));
  x.hits.setAttribute("aria-label", _t("Milestones e etapas"));
  // One stop for the keyboard: the arrows move between the marks.
  const at = Math.max(0, m.marks.findIndex((k) => k.st === "cur"));
  const focused = [...x.hits.querySelectorAll("button")].indexOf(document.activeElement);
  const buttons = m.marks.map((k, i) => {
    const show = () => runwayTip(b, runwayFacts(k));
    const b = h("button", { type: "button", tabindex: i === at ? "0" : "-1", "aria-label": runwayFacts(k).join(". "),
      onpointerenter: (e) => { if (e.pointerType !== "touch") show(); }, onpointerleave: (e) => { if (e.pointerType !== "touch") runwayTip(); },
      onfocus: show, onclick: show, onblur: () => runwayTip(),
      onkeydown: (e) => {
        const to = buttons[i + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0)];
        if (to && to !== b) { e.preventDefault(); b.tabIndex = -1; to.tabIndex = 0; to.focus(); }
      } }, h("span", { class: "rwy-dot", "aria-hidden": "true" }, k.closed ? icon("check") : null));
    return b;
  });
  x.hits.replaceChildren(...m.marks.map((k, i) => h("li", { class: `rwy-${k.st}`, style: `left:${rwyPct(k.x)};width:${rwyPct(k.w)}`, "aria-current": k.st === "cur" ? "step" : null }, buttons[i])));
  if (focused >= 0 && buttons[focused]) buttons[focused].focus({ preventScroll: true });
  // Many marks on a narrow screen: the runway scrolls sideways and the plane stays in view.
  requestAnimationFrame(() => { const t = x.lights, max = x.scroll.scrollWidth - x.scroll.clientWidth; if (max > 0) x.scroll.scrollLeft = t.offsetLeft + t.offsetWidth * (m.parked ? 0 : m.p) - x.scroll.clientWidth / 2; });
}
/** The tooltip lives outside the part that scrolls, so it is never cut. */
function runwayTip(b, lines) {
  const t = rwy.tip;
  for (const o of rwy.hits.querySelectorAll(".rwy-open")) o.classList.remove("rwy-open");
  t.hidden = !b;
  if (!b) return;
  b.classList.add("rwy-open");
  t.replaceChildren(...lines.map((s, i) => h(i ? "span" : "strong", { text: s })));
  const o = rwy.el.getBoundingClientRect(), r = b.getBoundingClientRect();
  t.style.left = `${Math.max(8, Math.min(o.width - t.offsetWidth - 8, r.left + r.width / 2 - o.left - t.offsetWidth / 2))}px`;
}

/** Large on the overview, a strip once it scrolls away and everywhere else. The page below does not jump: the strip keeps the height it gave up. */
function runwayPlace() {
  const x = rwy;
  if (!x.el || x.el.hidden || !state.route || state.route.page !== "project") return;
  const big = state.route.tab === "overview" && state.lifecycle.project.engine !== "idle";
  const full = matchMedia("(max-width: 767px)").matches ? 226 : 256; // --rwy-h in runway.css
  const folded = big && window.scrollY >= full - RWY_SLIM, slim = !big || folded;
  if (slim !== x.slim) { x.slim = slim; x.el.classList.toggle("rwy-slim", slim); runwayTip(); }
  x.el.classList.toggle("rwy-folded", folded);
  // What it covers now: the side menu and the side column take the rest of the window.
  const shell = $("appView"), covers = `${big ? Math.max(RWY_SLIM, full - window.scrollY) : RWY_SLIM}px`;
  shell.dataset.runway = "true";
  if (shell.style.getPropertyValue("--rwy-now") !== covers) shell.style.setProperty("--rwy-now", covers);
}

// ── The throttle: 0 stopped, 1 pausing (what runs finishes), 2 going ──
function runwayStop(pr) {
  const paused = pr.settings && pr.settings.paused;
  return paused ? (paused.now ? 0 : 1) : pr.engine === "blocked" ? 0 : 2;
}
function runwayKnob() {
  const v = Number(rwy.range.value);
  rwy.lever.dataset.at = String(v);
  rwy.knob.replaceChildren(icon(["stop", "pause", "play"][v]));
  rwy.range.setAttribute("aria-valuetext", [_t("Parado"), _t("Pausado"), _t("Em andamento")][v]);
}
async function runwayThrottle(to) {
  const x = rwy;
  runwayKnob();
  if (x.busy) return; // the move in progress picks up the last position when it ends
  x.busy = true;
  try {
    for (;;) {
      const pid = state.project.id, pr = state.lifecycle.project, paused = pr.settings && pr.settings.paused;
      if (to === runwayStop(pr)) break;
      const path = to < 2 ? "pause" : paused ? "unpause" : "resume";
      const ok = await act(null, async () => { await api("POST", `/api/projects/${pid}/lifecycle/${path}`, to < 2 ? { now: to === 0 } : undefined); await refreshLifecycle(); }, to < 2 ? _t("Projeto pausado.") : _t("Projeto retomado."));
      const next = Number(x.range.value);
      if (!ok || next === to || !state.project || state.project.id !== pid) break;
      to = next;
    }
  } finally { x.busy = false; scheduleRender(); }
}
