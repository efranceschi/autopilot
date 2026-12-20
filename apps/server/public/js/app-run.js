// ── Project: the app's Iniciar / Parar and its console ──
// A bar docked at the bottom of the project's pages, like the Run panel of an
// IDE: the app's state, its address, start and stop, and the console with its
// output as it comes. Only for who manages the project, and only when the
// project has a command to start the app (Configurações › Execução).
// Uses app.js helpers.
const APP_LOG_MAX = 256 * 1024;
const appRun = { pid: null, view: null, busy: null, seq: 0, el: null, open: localStorage.getItem("autopilot.appConsole") === "1" };

function appRunCommand() {
  const st = state.lifecycle && state.lifecycle.project && state.lifecycle.project.settings;
  return ((st && st.commands && st.commands.run) || "").trim();
}

/** Shows, hides or redraws the bar for the page on screen. */
function appDockSync() {
  const r = state.route;
  const show = r && r.page === "project" && state.project && state.project.id === r.id && state.lifecycle && can("manage_project") && !!appRunCommand();
  if (!show) {
    if (appRun.el) appRun.el.hidden = true;
    document.body.classList.remove("has-dock");
    return;
  }
  appDockBuild();
  if (appRun.pid !== state.project.id) {
    appRun.pid = state.project.id; appRun.view = null; appRun.busy = null;
    appRun.el.log.textContent = "";
    appRunLoad();
  }
  appRun.el.hidden = false;
  document.body.classList.add("has-dock");
  appDockDraw();
}

function appDockBuild() {
  if (appRun.el) return;
  const log = h("pre", { class: "app-log", tabindex: "0", "aria-label": _t("Saída do app"), "data-empty": _t("A saída do app aparece aqui.") });
  const body = h("div", { class: "app-dock-body", hidden: !appRun.open },
    h("div", { class: "app-log-tools" },
      btn("", () => { navigator.clipboard.writeText(log.textContent).then(() => announce(_t("Copiado.")), () => toast(_t("Não foi possível copiar. Selecione o texto e copie manualmente."), "error")); },
        { size: "sm", variant: "ghost", ic: "copy", title: _t("Copiar"), ariaLabel: _t("Copiar a saída") }),
      btn("", () => { log.textContent = ""; }, { size: "sm", variant: "ghost", ic: "trash", title: _t("Limpar"), ariaLabel: _t("Limpar o console") })),
    log);
  const dot = h("span", { class: "dot dot-off" });
  const status = h("span", { class: "app-dock-status" });
  const url = h("span", { class: "app-dock-url" });
  const actions = h("div", { class: "row btn-group" });
  const toggle = btn("", () => appDockOpen(!appRun.open), { size: "sm", variant: "ghost", ic: "chevron-up" });
  const el = h("section", { class: "app-dock", id: "appDock", "aria-label": _t("App do projeto"), hidden: true },
    h("div", { class: "app-dock-bar" }, dot, h("strong", { text: _t("App") }), status, url, h("span", { class: "grow" }), actions, toggle),
    body);
  document.body.append(el);
  appRun.el = Object.assign(el, { log, body, dot, status, url, actions, toggle });
}

function appDockOpen(open) {
  appRun.open = open;
  localStorage.setItem("autopilot.appConsole", open ? "1" : "0");
  appRun.el.body.hidden = !open;
  appDockDraw();
  if (open) appRun.el.log.scrollTop = appRun.el.log.scrollHeight;
}

/** The state in words, and the color of its dot. */
function appRunState(v, busy) {
  if (busy === "start") return [_t("Iniciando…"), "dot-off"];
  if (busy === "stop") return [_t("Parando…"), "dot-off"];
  if (!v) return [_t("Carregando…"), "dot-off"];
  if (v.status === "running") return [_t("Rodando"), "dot-on"];
  if (v.status === "exited") {
    if (v.signal) return [_t("Encerrado ({0})", v.signal), "dot-down"];
    return v.code === 0 ? [_t("Terminou"), "dot-off"] : [_t("Saiu com código {0}", v.code), "dot-down"];
  }
  if (v.status === "unknown") return [v.reason || _t("Sem contato com o agente"), "dot-off"];
  return [_t("Parado"), "dot-off"];
}

function appDockDraw() {
  const e = appRun.el, v = appRun.view, busy = appRun.busy;
  const [text, tone] = appRunState(v, busy);
  e.dot.className = `dot ${tone}`;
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
  e.toggle.title = appRun.open ? _t("Fechar o console") : _t("Abrir o console");
  e.toggle.setAttribute("aria-label", e.toggle.title);
  e.toggle.setAttribute("aria-expanded", String(appRun.open));
  e.toggle.replaceChildren(icon(appRun.open ? "chevron-down" : "chevron-up"));
  document.documentElement.style.setProperty("--dock-h", `${e.offsetHeight || 48}px`);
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
  if (m.type === "agent" && m.online && !appRun.el.hidden) appRunLoad();
}
