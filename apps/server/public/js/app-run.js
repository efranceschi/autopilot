// ── Project: the app's Iniciar / Parar, its console, and the Terminal ──
// A bar docked at the bottom of the project's pages, like the Run panel of an
// IDE. Three tabs: App (the app's state, its address, start and stop, and its
// console; only when the project has a command to start it, in Configurações ›
// Execução) and Terminal (one command at a time, in the project's folder, under
// the agent's sandbox), both only for who manages the project, and Prompt (the
// conversation with the Cap. Tom), for who runs steps. Its top edge drags to
// change the height, and a button maximizes it. Uses app.js helpers.
const APP_LOG_MAX = 256 * 1024;
const DOCK_MIN = 140;   // the lowest the open panel stays
const DOCK_CLOSE = 80;  // dragged below this, it closes
const DOCK_STEP = 40;   // one arrow key on the edge
const appRun = { height: Number(localStorage.getItem("autopilot.dockHeight")) || null, max: false, pid: null, view: null, busy: null, seq: 0, el: null, open: localStorage.getItem("autopilot.appConsole") === "1", tab: localStorage.getItem("autopilot.dockTab"), termBusy: false, termHist: [], termHi: 0 };

function appRunCommand() {
  const st = state.lifecycle && state.lifecycle.project && state.lifecycle.project.settings;
  return ((st && st.commands && st.commands.run) || "").trim();
}

/** Shows, hides or redraws the bar for the page on screen. */
function appDockSync() {
  const r = state.route;
  const show = r && r.page === "project" && state.project && state.project.id === r.id && state.lifecycle && (canManage() || (canRunSteps() && state.lifecycle.project.engine !== "idle"));
  if (!show) {
    if (appRun.el) appRun.el.hidden = true;
    appRun.max = false;
    document.body.classList.remove("has-dock");
    return;
  }
  appDockBuild();
  if (appRun.pid !== state.project.id) {
    appRun.pid = state.project.id; appRun.view = null; appRun.busy = null; appRun.termBusy = false; appRun.promptBusy = false; appRun.termHist = []; appRun.termHi = 0;
    appRun.el.log.textContent = "";
    appRun.el.termOut.replaceChildren();
    if (canManage() && appRunCommand()) appRunLoad();
  }
  appRun.el.hidden = false;
  document.body.classList.add("has-dock");
  appDockDraw();
  // The Prompt tab left open shows its conversation by itself (a failed load waits for the person to open the tab again).
  if (appRun.open && appRunTab() === "prompt") { if (pilot.failed !== state.project.id) loadPilotChat(); fillPilotLog(); }
}

function appDockBuild() {
  if (appRun.el) return;
  const log = h("pre", { class: "app-log", tabindex: "0", "aria-label": _t("Saída do app"), "data-empty": _t("A saída do app aparece aqui.") });
  const logWrap = h("div", { class: "app-dock-part" },
    h("div", { class: "app-log-tools" },
      btn("", () => { navigator.clipboard.writeText(log.textContent).then(() => announce(_t("Copiado.")), () => toast(_t("Não foi possível copiar. Selecione o texto e copie manualmente."), "error")); },
        { size: "sm", variant: "ghost", ic: "copy", title: _t("Copiar"), ariaLabel: _t("Copiar a saída") }),
      btn("", () => { log.textContent = ""; }, { size: "sm", variant: "ghost", ic: "trash", title: _t("Limpar"), ariaLabel: _t("Limpar o console") })),
    log);
  const termOut = h("div", { class: "term-out", tabindex: "0", "aria-label": _t("Saída do terminal"), "data-empty": _t("Digite um comando. Ele roda na pasta do projeto, no agente dele, preso a essa pasta.") });
  const termIn = h("input", { class: "term-input", id: "termInput", "aria-label": _t("Comando"), placeholder: "npm test", spellcheck: "false", autocomplete: "off", autocapitalize: "off" });
  const termForm = h("form", { class: "term-form app-dock-part", onsubmit: (e) => { e.preventDefault(); termSubmit(); } },
    h("span", { class: "term-prompt", "aria-hidden": "true", text: "$" }), termIn,
    h("button", { type: "submit", class: "btn btn-ghost btn-sm btn-icon", title: _t("Rodar"), "aria-label": _t("Rodar o comando") }, icon("play")));
  const termBox = h("div", { class: "term-box app-dock-part" }, termOut, termForm);
  // Prompt: a manual message to the Cap. Tom, outside the development flow, and its answers.
  const promptLog = h("div", { class: "pilot-log prompt-log", role: "log", "aria-live": "polite", "aria-label": _t("Conversa com o Cap. Tom") });
  const promptText = h("textarea", { class: "input", rows: "2", placeholder: _t("Escreva para o Cap. Tom"), "aria-label": _t("Mensagem para o Cap. Tom") });
  const promptSend = h("button", { type: "submit", class: "btn btn-primary", title: _t("Enviar (Enter)"), "aria-label": _t("Enviar ao Cap. Tom") }, icon("send"));
  const promptFresh = btn("", () => promptClear(), { variant: "ghost", size: "sm", ic: "chat-plus", title: _t("Nova conversa"), ariaLabel: _t("Nova conversa") });
  promptText.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); promptSubmit(); } });
  const promptBox = h("div", { class: "prompt-box app-dock-part" },
    promptLog,
    h("form", { class: "pilot-form prompt-form", onsubmit: (e) => { e.preventDefault(); promptSubmit(); } }, promptFresh, promptText, promptSend));
  const body = h("div", { class: "app-dock-body", hidden: !appRun.open }, logWrap, termBox, promptBox);
  const dot = h("span", { class: "dot dot-off" });
  const status = h("span", { class: "app-dock-status" });
  const url = h("span", { class: "app-dock-url" });
  const actions = h("div", { class: "row btn-group" });
  const tabApp = h("button", { type: "button", class: "dock-tab", role: "tab", onclick: () => appRunSetTab("app"), text: _t("App") });
  const tabTerm = h("button", { type: "button", class: "dock-tab", role: "tab", onclick: () => appRunSetTab("terminal"), text: _t("Terminal") });
  const tabPrompt = h("button", { type: "button", class: "dock-tab", role: "tab", onclick: () => appRunSetTab("prompt"), text: _t("Prompt") });
  const toggle = btn("", () => appDockOpen(!appRun.open), { size: "sm", variant: "ghost", ic: "chevron-up" });
  const maxBtn = btn("", () => appDockMax(!(appRun.max && appRun.open)), { size: "sm", variant: "ghost", ic: "maximize" });
  const edge = h("div", { class: "dock-edge", role: "separator", tabindex: "0", "aria-orientation": "horizontal", "aria-label": _t("Altura do painel"), "aria-valuemin": "0", "aria-valuemax": "100" });
  const el = h("section", { class: "app-dock", id: "appDock", "aria-label": _t("Painel do projeto"), hidden: true },
    edge,
    h("div", { class: "app-dock-bar" }, dot, status, h("div", { class: "dock-tabs", role: "tablist" }, tabApp, tabTerm, tabPrompt), url, h("span", { class: "grow" }), actions, maxBtn, toggle),
    body);
  document.body.append(el);
  appDockDrag(edge);
  // What the page leaves free under it follows the panel. Maximized, it covers the page: only its bar counts.
  new ResizeObserver(() => document.documentElement.style.setProperty("--dock-h", `${(!appRun.max && el.offsetHeight) || 48}px`)).observe(el);
  appRun.el = Object.assign(el, { log, logWrap, body, dot, status, url, actions, toggle, maxBtn, edge, tabApp, tabTerm, tabPrompt, termOut, termIn, termBox, termForm, promptBox, promptLog, promptText, promptSend, promptFresh });
}

/** The tab shown: App (only when the project has a command to start it), Terminal or Prompt. Who runs steps without managing the project has only the Prompt. */
function appRunTab() {
  if (!canManage()) return "prompt";
  const hasApp = !!appRunCommand();
  if (appRun.tab === "app" && hasApp) return "app";
  if (appRun.tab === "prompt") return "prompt";
  if (appRun.tab === "terminal") return "terminal";
  return hasApp ? "app" : "terminal";
}

function appRunSetTab(t) {
  appRun.tab = t;
  localStorage.setItem("autopilot.dockTab", t);
  if (!appRun.open) appDockOpen(true);
  appDockDraw();
  if (t === "terminal") appRun.el.termIn.focus();
  if (t === "prompt") { loadPilotChat(); fillPilotLog(true); appRun.el.promptText.focus(); }
}

function appDockOpen(open) {
  appRun.open = open;
  localStorage.setItem("autopilot.appConsole", open ? "1" : "0");
  appRun.el.body.hidden = !open;
  appDockDraw();
  if (open) appRun.el.log.scrollTop = appRun.el.log.scrollHeight;
  if (open && appRunTab() === "prompt") { loadPilotChat(); fillPilotLog(true); }
}

/** The panel over the whole page, under the top bar, or back to its height. */
function appDockMax(max) {
  appRun.max = max;
  if (!appRun.open) appDockOpen(true);
  else appDockKeepEnd(appDockDraw);
}

/** The most the panel's content can take, as in ui.css (.app-dock). */
function appDockRoom() {
  return innerHeight - parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-h")) - 50;
}

/** A new height for the panel's content: too low closes it, up to the top maximizes it. */
function appDockResize(px) {
  const open = px >= DOCK_CLOSE;
  appRun.max = open && px > appDockRoom() - 24;
  if (open && !appRun.max) appRun.height = Math.max(DOCK_MIN, Math.round(px));
  if (open !== appRun.open) appDockOpen(open);
  else appDockKeepEnd(appDockDraw);
}

/** Changes the panel's size without losing the last line of what was at its end. */
function appDockKeepEnd(change) {
  const e = appRun.el;
  const atEnd = [e.log, e.termOut, e.promptLog].filter((x) => x.scrollTop + x.clientHeight >= x.scrollHeight - 8);
  change();
  for (const x of atEnd) x.scrollTop = x.scrollHeight;
}

/** The top edge: drag, double click (maximizes) and, from the keyboard, arrows and Enter. */
function appDockDrag(edge) {
  const height = () => (appRun.open ? appRun.el.body.clientHeight : 0);
  const save = () => { if (appRun.height) localStorage.setItem("autopilot.dockHeight", String(appRun.height)); };
  let drag = null;
  edge.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    edge.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, from: height(), before: appRun.height, moved: false };
  });
  edge.addEventListener("pointermove", (e) => {
    if (!drag || (!drag.moved && Math.abs(e.clientY - drag.y) < 4)) return;
    drag.moved = true;
    document.documentElement.classList.add("dock-dragging");
    appDockResize(drag.from + drag.y - e.clientY);
  });
  const end = () => {
    if (!drag) return;
    // Dragged until it closed or filled the page: it comes back at the height it had.
    if (drag.moved && (!appRun.open || appRun.max)) { appRun.height = drag.before; appDockDraw(); }
    drag = null;
    document.documentElement.classList.remove("dock-dragging");
    save();
  };
  edge.addEventListener("pointerup", end);
  edge.addEventListener("pointercancel", end);
  edge.addEventListener("dblclick", () => appDockMax(!(appRun.max && appRun.open)));
  edge.addEventListener("keydown", (e) => {
    if (e.key === "Enter") appDockMax(!(appRun.max && appRun.open));
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      // Closed, the first arrow up opens it at its lowest.
      appDockResize(e.key === "ArrowUp" ? Math.max(DOCK_MIN, height() + DOCK_STEP) : height() <= DOCK_MIN ? 0 : Math.max(DOCK_MIN, height() - DOCK_STEP));
      save();
    }
  });
  // A link followed from the maximized panel shows the page it opens.
  window.addEventListener("hashchange", () => { if (appRun.max) { appRun.max = false; if (!appRun.el.hidden) appDockDraw(); } });
}

/** The state in words, and the color of its dot. */
function appRunState(v, busy) {
  if (busy === "start") return [_t("Iniciando…"), "dot-off"];
  if (busy === "stop") return [_t("Parando…"), "dot-off"];
  if (!v) return [_t("Carregando…"), "dot-off"];
  // The dot says it in color: green runs, red does not. The words stay for screen readers.
  if (v.status === "running") return [_t("Rodando"), "dot-on"];
  if (v.status === "exited") {
    if (v.signal) return [_t("Encerrado ({0})", v.signal), "dot-down"];
    return v.code === 0 ? [_t("Terminou"), "dot-down"] : [_t("Saiu com código {0}", v.code), "dot-down"];
  }
  if (v.status === "unknown") return [v.reason || _t("Sem contato com o agente"), "dot-off"];
  return [_t("Parado"), "dot-down"];
}

/** The panel's height, and its two buttons: maximize or restore, close or open. */
function appDockSize() {
  const e = appRun.el, open = appRun.open, max = appRun.max && open;
  e.toggleAttribute("data-max", max);
  if (appRun.height) e.style.setProperty("--dock-body-h", `${appRun.height}px`);
  else e.style.removeProperty("--dock-body-h");
  const label = (b, text, ic) => { b.title = text; b.setAttribute("aria-label", text); b.replaceChildren(icon(ic)); };
  label(e.maxBtn, max ? _t("Restaurar o painel") : _t("Maximizar o painel"), max ? "minimize" : "maximize");
  label(e.toggle, open ? _t("Fechar o painel") : _t("Abrir o painel"), open ? "chevron-down" : "chevron-up");
  e.toggle.setAttribute("aria-expanded", String(open));
  e.edge.setAttribute("aria-valuenow", String(max ? 100 : open ? Math.min(100, Math.round((e.body.clientHeight / appDockRoom()) * 100)) : 0));
}

function appDockDraw() {
  tryReleaseSync();
  const e = appRun.el, v = appRun.view, busy = appRun.busy;
  const tab = appRunTab();
  const isApp = tab === "app";
  e.tabApp.setAttribute("aria-selected", String(isApp));
  e.tabTerm.setAttribute("aria-selected", String(tab === "terminal"));
  e.tabPrompt.setAttribute("aria-selected", String(tab === "prompt"));
  e.tabApp.hidden = !canManage() || !appRunCommand();
  e.tabTerm.hidden = !canManage();
  e.logWrap.hidden = !isApp;
  e.termBox.hidden = tab !== "terminal";
  e.promptBox.hidden = tab !== "prompt";
  e.dot.hidden = !isApp;
  e.status.hidden = true;
  appDockSize();
  if (!isApp) {
    e.url.replaceChildren();
    e.actions.replaceChildren();
    e.termIn.disabled = appRun.termBusy;
    e.promptSend.disabled = appRun.promptBusy;
    return;
  }
  const [text, tone] = appRunState(v, busy);
  e.dot.className = `dot ${tone}`;
  e.dot.title = text;
  e.dot.setAttribute("aria-label", text);
  e.status.textContent = text;
  const running = v && v.status === "running";
  e.url.replaceChildren();
  if (running && v.url) {
    const host = v.url.replace(/^https?:\/\//, "").replace(/\/$/, "");
    e.url.append(h("span", { class: "mono xs muted", text: host }),
      h("a", { class: "btn btn-ghost btn-sm btn-icon", href: v.url, target: "_blank", rel: "noopener", title: _t("Abrir o app"), "aria-label": _t("Abrir o app") }, icon("external")));
  }
  const off = !!busy || !v;
  e.actions.replaceChildren(...(running
    ? [btn("", () => appRunAct("restart"), { size: "sm", variant: "ghost", ic: "refresh", title: _t("Reiniciar"), ariaLabel: _t("Reiniciar o app"), disabled: off }),
       btn("", () => appRunAct("stop"), { size: "sm", variant: "ghost", ic: "stop", title: _t("Parar"), ariaLabel: _t("Parar o app"), disabled: off })]
    : [btn("", () => appRunAct("start"), { size: "sm", variant: "ghost", ic: "play", title: _t("Iniciar"), ariaLabel: _t("Iniciar o app"), disabled: off })]));
}

async function appRunLoad() {
  const pid = appRun.pid, seq = appRun.seq;
  try {
    const v = await api("GET", `/api/projects/${pid}/app`);
    if (appRun.pid !== pid) return;
    appRun.view = v;
    // Output that came over the socket meanwhile is already on screen.
    if (appRun.seq === seq) { appRun.el.log.textContent = ""; appRunAppend(v.log || ""); }
  } catch (err) {
    if (appRun.pid !== pid) return;
    appRun.view = { status: "unknown", reason: humanError(err)[0] };
  }
  if (appRun.el && !appRun.el.hidden) appDockDraw();
}

async function appRunAct(what) {
  const pid = appRun.pid;
  appRun.busy = what === "restart" ? "start" : what;
  appDockDraw();
  try {
    if (what === "restart") await api("POST", `/api/projects/${pid}/app/stop`, {});
    const v = await api("POST", `/api/projects/${pid}/app/${what === "stop" ? "stop" : "start"}`, {});
    if (appRun.pid === pid) appRun.view = { ...v, log: undefined };
    if (what !== "stop" && !appRun.open) appDockOpen(true);
  } catch (err) { fail(err); }
  finally {
    if (appRun.pid === pid) { appRun.busy = null; appDockDraw(); }
  }
}

function appRunAppend(text) {
  if (!text) return;
  const log = appRun.el.log;
  const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  log.append(text);
  if (log.textContent.length > APP_LOG_MAX * 1.5) log.textContent = log.textContent.slice(-APP_LOG_MAX);
  if (atEnd) log.scrollTop = log.scrollHeight;
}

/** Messages from the server: the app's state changed, or more of its output came. */
function appRunPoke(m) {
  if (!appRun.el || m.projectId !== appRun.pid) return;
  if (m.type === "app") { appRun.view = { ...(appRun.view || {}), ...m.app }; if (!appRun.el.hidden) appDockDraw(); }
  if (m.type === "app_log") {
    appRun.seq++;
    if (m.reset) appRun.el.log.textContent = "";
    appRunAppend(m.chunk || "");
  }
  // The agent came back: what runs there may have changed.
  if (m.type === "agent" && m.online && !appRun.el.hidden && canManage()) appRunLoad();
}

// ── Terminal: one command at a time, in the project's folder ──
// Each command is posted and its output comes back whole (the agent keeps it
// bounded). A risky command (sudo, git push, ssh…) asks first, on the output.

function termBlock(text) {
  const out = appRun.el.termOut;
  const block = h("div", { class: "term-run" },
    h("div", { class: "term-cmd mono", text }),
    h("div", { class: "term-body" }));
  out.append(block);
  out.scrollTop = out.scrollHeight;
  return block;
}

function termSubmit() {
  const input = appRun.el.termIn;
  const text = input.value.trim();
  if (!text || appRun.termBusy) return;
  input.value = "";
  appRun.termHist.push(text); appRun.termHi = appRun.termHist.length;
  termExec(termBlock(text), text, false);
}

async function termExec(block, text, approved) {
  const pid = appRun.pid;
  const body = block.querySelector(".term-body");
  const out = appRun.el.termOut;
  appRun.termBusy = true;
  appDockDraw();
  const meta = h("div", { class: "term-meta", text: _t("Rodando…") });
  body.replaceChildren(meta);
  try {
    const r = await api("POST", `/api/projects/${pid}/terminal`, { command: text, approved });
    if (appRun.pid !== pid) return;
    const secs = (r.durationMs / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 });
    const ok = r.code === 0;
    body.replaceChildren(
      r.stdout ? h("pre", { class: "term-text", text: r.stdout.replace(/\n$/, "") }) : null,
      r.stderr ? h("pre", { class: "term-text term-err", text: r.stderr.replace(/\n$/, "") }) : null,
      h("div", { class: `term-meta${ok ? "" : " term-err"}`, text: [r.timedOut ? _t("Tempo esgotado (10 min)") : r.code === null ? _t("Interrompido") : ok ? _t("Terminou") : _t("código {0}", r.code), `${secs} s`, r.truncated ? _t("saída cortada") : ""].filter(Boolean).join(" · ") }));
  } catch (err) {
    if (appRun.pid !== pid) return;
    if (err.status === 409 && err.body && err.body.approval) {
      body.replaceChildren(
        h("div", { class: "term-ask" },
          h("span", { text: _t("Este comando precisa da sua confirmação.") }),
          h("span", { class: "grow" }),
          btn(_t("Cancelar"), () => { body.replaceChildren(h("div", { class: "term-meta", text: _t("Cancelado") })); }, { size: "sm", variant: "secondary", ariaLabel: _t("Cancelar") }),
          btn(_t("Rodar mesmo assim"), () => { termExec(block, text, true); }, { size: "sm", variant: "primary", ariaLabel: _t("Rodar mesmo assim") })));
      out.scrollTop = out.scrollHeight;
      return;
    }
    body.replaceChildren(h("div", { class: "term-meta term-err", text: humanError(err)[0] || _t("Não foi possível rodar o comando.") }));
  } finally {
    if (appRun.pid === pid) {
      appRun.termBusy = false;
      appDockDraw();
      out.scrollTop = out.scrollHeight;
      if (appRunTab() === "terminal") appRun.el.termIn.focus();
    }
  }
}

// ── Prompt: a manual message to the Cap. Tom, outside the development flow ──
// Each message is a one-off step in the project's folder, answered
// here, with what the Cap. Tom did. "Nova conversa" starts over.

async function promptSubmit() {
  const e = appRun.el;
  const text = e.promptText.value.trim();
  if (text.length < 2 || appRun.promptBusy) return;
  const pid = appRun.pid;
  appRun.promptBusy = true;
  appDockDraw();
  try {
    await pilotSend(text);
    if (appRun.pid === pid) e.promptText.value = "";
  } catch (err) {
    fail(err);
  } finally {
    if (appRun.pid === pid) {
      appRun.promptBusy = false;
      appDockDraw();
    }
  }
}

async function promptClear() {
  try {
    await api("POST", `/api/projects/${appRun.pid}/chat/clear`);
    pilot.ids = [];
    fillPilotLog(true);
    appRun.el.promptText.focus();
  } catch (err) {
    fail(err);
  }
}
