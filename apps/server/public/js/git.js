"use strict";
// ── Project: Git tab ──
// The repository as a developer follows it: the branch the project's folder is on (and whether it is
// the base), what is not committed, the history of every branch drawn as a graph (forks and merges),
// the branches against their upstream and the base, tags and stashes. Shown only when the project's
// folder is a git repository. Here a person can create a branch and clean up Auto Pilot's branches that
// were already integrated; updating and sending stay on the overview's line.
// Uses app.js helpers (h, card, btn, tabData, diffView, changesDialog…).

const GIT_ROW = 40, GIT_LANE = 16, GIT_COLORS = 7;

/** The Git tab shows only when the project's folder is a repository (learned from GET /repo, cached by app.js). */
function gitEnabled(pid) {
  if (state.repo && state.repo.pid === pid) return !!state.repo.data.repo;
  if (state.repoAsked !== pid) {
    state.repoAsked = pid;
    loadRepo(pid).then(() => { if (state.project && state.project.id === pid) scheduleRender(); }).catch(() => {});
  }
  return false;
}

/** "há 5 min", "há 3 h", "há 2 dias", then the date. */
function gitWhen(d) {
  if (!d) return "";
  const s = Math.max(0, (Date.now() - new Date(d)) / 1000);
  if (s < 60) return _t("agora");
  if (s < 3600) return _t("há {0} min", Math.floor(s / 60));
  if (s < 86400) return _t("há {0} h", Math.floor(s / 3600));
  const days = Math.floor(s / 86400);
  if (days === 1) return _t("ontem");
  if (days < 30) return _t("há {0} dias", days);
  return new Date(d).toLocaleDateString(LOCALE, { dateStyle: "medium" });
}
const shortHash = (x) => (x || "").slice(0, 7);

function tabGit() {
  const pid = state.project.id;
  if (!state.gitUi || state.gitUi.pid !== pid) state.gitUi = { pid, ref: null, limit: 150, branchView: "local", allBranches: false, prev: null };
  const ui = state.gitUi;
  const ov = tabData("git", `/api/projects/${pid}/git`);
  const wait = tabDataState(ov, 5);
  if (wait) return wait;
  const o = ov.data;
  if (!o.repo) return card({}, empty("branch", _t("A pasta do projeto ainda não é um repositório git"), _t("O repositório é criado quando o projeto começa.")));
  // A branch picked earlier may be gone (deleted, or only the remote had it).
  // First visit: the history starts on the branch the folder is on.
  if (ui.ref === null) ui.ref = o.branch ? `refs/heads/${o.branch}` : "";
  if (ui.ref && !o.branches.some((b) => b.ref === ui.ref) && !o.tags.some((t) => t.ref === ui.ref)) ui.ref = "";
  const q = new URLSearchParams({ limit: String(ui.limit) });
  if (ui.ref) q.set("ref", ui.ref);
  const lg = tabData("gitlog", `/api/projects/${pid}/git/log?${q}`);
  if (lg.data) ui.prev = { ref: ui.ref, data: lg.data };
  return h("div", { class: "git-layout" },
    h("div", { class: "git-main" }, gitHistory(o, lg, ui)),
    h("div", { class: "git-side" }, gitHere(o), gitBranches(o, ui), gitTags(o, ui), gitStashes(o)));
}

/** Refreshes the page's data now (both requests). */
function gitReload() {
  const pid = state.project.id;
  for (const [k, e] of tabCache) if (k.startsWith(`${pid}|git`)) e.stale = true;
  loadRepo(pid).catch(() => {});
  scheduleRender();
}

// ── Where the checkout is ──
function gitHere(o) {
  const pid = state.project.id;
  const onBase = o.branch === o.base;
  const rows = [];
  // The branch, big, is also what picks the history on the left.
  if (!o.branch) rows.push(h("span", { class: "small" }, _t("Nenhuma branch"), " ", h("span", { class: "mono muted", text: `(${shortHash(o.head)})` })));
  rows.push(h("div", { class: "git-here-branch" }, icon("branch"), gitRefSelect(o, state.gitUi), o.branch ? copyButton(o.branch) : null));
  rows.push(onBase ? h("span", { class: "xs muted", text: _t("É a branch base do projeto.") })
    : h("span", { class: "small git-warn" }, icon("alert", "icon-sm"), o.branch ? _t("A branch base do projeto é {0}.", o.base) : _t("A pasta não está em uma branch (HEAD solto). A base é {0}.", o.base)));
  if (o.operation) {
    const op = { merge: _t("Um merge está pela metade na pasta."), rebase: _t("Um rebase está pela metade na pasta."), "cherry-pick": _t("Um cherry-pick está pela metade na pasta."), revert: _t("Um revert está pela metade na pasta.") }[o.operation];
    const quit = can("resume") ? btn("", (e) => gitQuitOperation(pid, o.operation, e.currentTarget), { variant: "ghost", size: "sm", ic: "x",
      title: _t("Encerrar (os arquivos ficam como estão)"), ariaLabel: _t("Encerrar (os arquivos ficam como estão)") }) : null;
    rows.push(h("span", { class: "small git-warn" }, icon("alert", "icon-sm"), op, quit));
  }
  // Against its upstream.
  const up = o.upstream;
  const sync = !o.branch ? null : !up ? h("span", { class: "small muted", text: _t("Sem branch no remoto") })
    : !up.ahead && !up.behind ? h("span", { class: "small git-ok" }, icon("check-circle", "icon-sm"), _t("Em dia com {0}", up.name))
    : h("span", { class: "small" }, gitAheadBehind(up.ahead, up.behind), " ", h("span", { class: "muted", text: up.name }));
  // What is not committed: a click shows the diff.
  const st = o.status, parts = [];
  if (st.conflicted) parts.push(h("span", { class: "text-danger", text: st.conflicted === 1 ? _t("1 em conflito") : _t("{0} em conflito", st.conflicted) }));
  if (st.staged) parts.push(st.staged === 1 ? _t("1 preparado") : _t("{0} preparados", st.staged));
  if (st.changed) parts.push(st.changed === 1 ? _t("1 alterado") : _t("{0} alterados", st.changed));
  if (st.untracked) parts.push(st.untracked === 1 ? _t("1 novo") : _t("{0} novos", st.untracked));
  const dirty = parts.length
    ? h("button", { type: "button", class: "git-link small", title: _t("Ver as alterações"),
      onclick: () => changesDialog({ eyebrow: o.branch || shortHash(o.head), title: _t("Alterações não salvas"), prefer: "folder",
        load: () => api("GET", `/api/projects/${pid}/files/changes?${new URLSearchParams({ source: "folder" })}`) }) },
      icon("edit", "icon-sm"), ...parts.flatMap((p, i) => (i ? [" · ", p] : [p])))
    : h("span", { class: "small git-ok" }, icon("check", "icon-sm"), _t("Nada a salvar"));
  const facts = h("div", { class: "git-facts" }, sync, dirty,
    o.stashes.length ? h("span", { class: "small muted", text: o.stashes.length === 1 ? _t("1 stash guardado") : _t("{0} stashes guardados", o.stashes.length) }) : null,
    o.remoteUrl ? gitRemoteLink(o.remoteUrl) : null);
  return card({ class: "git-here" },
    cardHead(_t("Você está em"), btn("", () => gitReload(), { variant: "ghost", size: "sm", ic: "refresh", title: _t("Atualizar"), ariaLabel: _t("Atualizar") })),
    h("div", { class: "stack-sm" }, ...rows, facts));
}

/** ↑2 ↓1 with words for screen readers. */
function gitAheadBehind(ahead, behind) {
  const t = [ahead ? (ahead === 1 ? _t("1 commit a enviar") : _t("{0} commits a enviar", ahead)) : "", behind ? (behind === 1 ? _t("1 commit a receber") : _t("{0} commits a receber", behind)) : ""].filter(Boolean).join(", ");
  return h("span", { class: "git-ab num", title: t, "aria-label": t },
    ahead ? h("span", { class: "git-ahead", text: `↑${ahead}` }) : null, behind ? h("span", { class: "git-behind", text: `↓${behind}` }) : null);
}

/** origin as a link to its page when it is on the web (https, or GitHub/GitLab over SSH). */
function gitRemoteLink(url) {
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?$/.exec(url);
  const web = /^https?:\/\//.test(url) ? url.replace(/\.git$/, "") : ssh ? `https://${ssh[1]}/${ssh[2]}` : null;
  const label = (web || url).replace(/^https?:\/\//, "");
  return web ? h("a", { class: "small git-remote", href: web, target: "_blank", rel: "noopener noreferrer", title: _t("Abrir o repositório remoto") }, icon("external", "icon-sm"), h("span", { text: label }))
    : h("span", { class: "small muted git-remote", title: url, text: label });
}

/**
 * The branch the folder is on, as the combo that picks the history shown: it starts there (first,
 * marked), with all branches, the other local and remote branches and the tags to pick.
 */
function gitRefSelect(o, ui) {
  const local = o.branches.filter((b) => !b.remote), remote = o.branches.filter((b) => b.remote);
  const cur = local.find((b) => b.current);
  const opt = (b) => h("option", { value: b.ref, text: b.name });
  const select = h("select", { class: "select git-here-select", "aria-label": _t("Mostrar o histórico de") },
    cur ? h("option", { value: cur.ref, text: _t("{0} · atual", cur.name) }) : null,
    h("option", { value: "", text: _t("Todas as branches") }),
    local.length > (cur ? 1 : 0) ? h("optgroup", { label: _t("Locais") }, ...local.filter((b) => b !== cur).map(opt)) : null,
    remote.length ? h("optgroup", { label: _t("Remotas") }, ...remote.map(opt)) : null,
    o.tags.length ? h("optgroup", { label: _t("Tags") }, ...o.tags.map((t) => h("option", { value: t.ref, text: t.name }))) : null);
  select.value = ui.ref;
  select.addEventListener("change", () => { ui.ref = select.value; ui.limit = 150; scheduleRender(); });
  return select;
}

// ── History with its graph ──
function gitHistory(o, lg, ui) {
  const pid = state.project.id;
  const head = cardHead(_t("Histórico"));
  const data = lg.data || (ui.prev && ui.prev.ref === ui.ref ? ui.prev.data : null);
  if (!data) return card({ class: "git-history" }, head, lg.error ? errorCard(lg.error, () => { lg.stale = true; lg.error = null; scheduleRender(); }) : skeleton(8));
  if (!data.commits.length) return card({ class: "git-history" }, head, empty("branch", _t("Nenhum commit")));
  const graph = gitGraph(data.commits);
  const width = graph.width * GIT_LANE + 8;
  const headHash = o.head;
  const rows = data.commits.map((c, i) => h("li", { class: "git-row" },
    h("button", { type: "button", class: "git-row-btn", onclick: () => gitCommitDialog(pid, c.hash), "aria-label": _t("Abrir o commit {0}: {1}", shortHash(c.hash), c.subject) },
      gitRowSvg(graph.rows[i], width, c.hash === headHash, c.parents.length > 1),
      h("span", { class: "git-msg" }, ...gitRefChips(c.refs), h("span", { class: "git-subject", text: c.subject, title: c.subject })),
      h("span", { class: "git-author small muted", text: c.author, title: c.email }),
      h("span", { class: "git-when xs muted num", text: gitWhen(c.date), title: fmtDate(c.date) }),
      h("span", { class: "git-hash xs mono muted", text: shortHash(c.hash) }))));
  const more = data.more ? h("div", { class: "git-more" }, btn(lg.loading ? _t("Carregando…") : _t("Mostrar mais"), () => { ui.limit = Math.min(ui.limit + 300, 2000); scheduleRender(); },
    { variant: "ghost", size: "sm", ic: "chevron-down", disabled: lg.loading || ui.limit >= 2000 })) : null;
  return card({ class: "git-history" }, head,
    h("ol", { class: "git-log", style: `--git-graph:${width}px`, "aria-label": _t("Commits") }, ...rows), more);
}

/**
 * Lanes of the commit graph, one row per commit (newest first, parents after children): the column
 * of its dot, the lines that pass by, the ones that end in it (branches that forked from it, or a
 * child it is the parent of) and the ones that leave it towards its parents (two or more: a merge).
 */
function gitGraph(commits) {
  const lanes = [];
  const rows = [];
  let width = 1;
  const free = () => { let k = lanes.indexOf(null); if (k < 0) { k = lanes.length; lanes.push(null); } return k; };
  for (const c of commits) {
    let col = lanes.indexOf(c.hash);
    const had = col >= 0;
    if (!had) col = free();
    const before = lanes.slice();
    const into = [];
    before.forEach((x, i) => { if (x === c.hash && i !== col) { into.push(i); lanes[i] = null; } });
    lanes[col] = c.parents[0] || null;
    const outs = c.parents[0] ? [col] : [];
    for (const p of c.parents.slice(1)) {
      let k = lanes.indexOf(p);
      if (k < 0) { k = free(); lanes[k] = p; }
      outs.push(k);
    }
    const pass = [];
    before.forEach((x, i) => { if (x && i !== col && !into.includes(i)) pass.push(i); });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    width = Math.max(width, before.length, lanes.length, col + 1);
    rows.push({ col, had, into, outs, pass });
  }
  return { rows, width };
}

function gitRowSvg(r, width, isHead, isMerge) {
  const H = GIT_ROW, mid = H / 2, x = (i) => i * GIT_LANE + GIT_LANE / 2 + 4;
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("class", "git-graph"); s.setAttribute("width", width); s.setAttribute("height", H); s.setAttribute("aria-hidden", "true");
  const path = (d, lane) => { const p = document.createElementNS(SVG, "path"); p.setAttribute("d", d); p.setAttribute("class", `gl gl-${lane % GIT_COLORS}`); s.append(p); };
  const curve = (x1, y1, x2, y2) => (x1 === x2 ? `M${x1} ${y1}L${x2} ${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`);
  for (const i of r.pass) path(`M${x(i)} 0L${x(i)} ${H}`, i);
  if (r.had) path(`M${x(r.col)} 0L${x(r.col)} ${mid}`, r.col);
  for (const i of r.into) path(curve(x(i), 0, x(r.col), mid), i);
  for (const k of r.outs) path(curve(x(r.col), mid, x(k), H), k);
  const dot = document.createElementNS(SVG, "circle");
  dot.setAttribute("cx", x(r.col)); dot.setAttribute("cy", mid); dot.setAttribute("r", isHead ? 6 : isMerge ? 4.5 : 4);
  dot.setAttribute("class", `gd gd-${r.col % GIT_COLORS}${isMerge ? " gd-merge" : ""}${isHead ? " gd-head" : ""}`);
  s.append(dot);
  return s;
}

/** Branch, remote branch, tag and HEAD names on a commit, as chips. */
function gitRefChips(refs) {
  const out = [];
  for (const raw of refs) {
    let ref = raw, head = false;
    if (ref.startsWith("HEAD -> ")) { head = true; ref = ref.slice(8); }
    if (ref === "HEAD") { out.push(h("span", { class: "git-ref git-ref-head", title: _t("A pasta do projeto está neste commit"), text: "HEAD" })); continue; }
    if (/^refs\/remotes\/[^/]+\/HEAD$/.test(ref)) continue;
    if (ref.startsWith("tag: ")) { out.push(h("span", { class: "git-ref git-ref-tag", title: _t("Tag") }, icon("tag", "icon-sm"), ref.slice(15))); continue; }
    if (ref.startsWith("refs/heads/")) out.push(h("span", { class: `git-ref${head ? " git-ref-current" : ""}`, title: head ? _t("Branch atual da pasta do projeto") : _t("Branch local") }, icon("branch", "icon-sm"), ref.slice(11)));
    else if (ref.startsWith("refs/remotes/")) out.push(h("span", { class: "git-ref git-ref-remote", title: _t("Branch no remoto") }, ref.slice(13)));
  }
  return out;
}

// ── One commit ──
async function gitCommitDialog(pid, hash) {
  let d = $("gitCommitDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "gitCommitDialog", "aria-labelledby": "gitCommitTitle" }); document.body.append(d); }
  const { x, head } = dialogHead(d, { eyebrow: _t("Commit {0}", shortHash(hash)), title: _t("Carregando…"), id: "gitCommitTitle" });
  const body = h("div", { class: "dialog-body stack" }, skeleton(6));
  d.replaceChildren(head, body);
  if (!d.open) d.showModal();
  x.focus();
  try {
    const c = await api("GET", `/api/projects/${pid}/git/commits/${hash}`);
    const title = $("gitCommitTitle");
    if (title) title.textContent = c.subject || shortHash(c.hash);
    const meta = h("div", { class: "git-commit-meta small" },
      h("span", {}, h("strong", { text: c.author }), " ", h("span", { class: "muted", text: fmtDate(c.date) })),
      c.committer && c.committer !== c.author ? h("span", { class: "muted", text: _t("gravado por {0}", c.committer) }) : null,
      h("span", { class: "row" }, h("span", { class: "mono muted", text: c.hash }), copyButton(c.hash)),
      c.parents.length ? h("span", { class: "row" }, h("span", { class: "muted", text: c.parents.length > 1 ? _t("Merge de") : _t("Pai") }),
        ...c.parents.map((p) => h("button", { type: "button", class: "git-link mono", text: shortHash(p), title: _t("Abrir o commit {0}", shortHash(p)), onclick: () => gitCommitDialog(pid, p) }))) : null,
      c.refs.length ? h("span", { class: "row" }, ...gitRefChips(c.refs)) : null);
    body.replaceChildren(...[meta,
      c.body ? h("pre", { class: "git-commit-body", text: c.body }) : null,
      c.parents.length > 1 ? h("p", { class: "xs muted", text: _t("O que o merge trouxe para {0}.", shortHash(c.parents[0])) }) : null,
      diffView(c.diff, null, null)].filter(Boolean));
  } catch (e) {
    body.replaceChildren(h("p", { class: "small", text: humanError(e)[0] }));
  }
}

// ── Branches, tags and stashes ──
function gitBranches(o, ui) {
  const remote = ui.branchView === "remote";
  const list = o.branches.filter((b) => b.remote === remote);
  const seg = h("div", { class: "segmented", role: "group", "aria-label": _t("Branches") },
    ...[["local", _t("Locais")], ["remote", _t("Remotas")]].map(([k, label]) => h("button", { type: "button", class: "seg-btn seg-text", "aria-pressed": String(ui.branchView === k), text: label,
      onclick: () => { ui.branchView = k; ui.allBranches = false; scheduleRender(); } })));
  const MAX = 10;
  const shown = ui.allBranches ? list : list.slice(0, MAX);
  const row = (b) => {
    const vsBase = b.name === o.base || b.name.endsWith(`/${o.base}`) && b.remote ? null
      : b.baseAhead !== null ? (b.baseAhead === 0 ? h("span", { class: "xs muted", text: _t("já está na {0}", o.base) })
        : h("span", { class: "xs muted", title: _t("Em relação a {0}", o.base) }, _t("{0} à frente da {1}", b.baseAhead, o.base), b.baseBehind ? ` · ${_t("{0} atrás", b.baseBehind)}` : ""))
      : b.merged ? h("span", { class: "xs muted", text: _t("já está na {0}", o.base) }) : null;
    return h("li", { class: `git-branch${b.current ? " is-current" : ""}${ui.ref === b.ref ? " is-picked" : ""}` },
      h("button", { type: "button", class: "git-branch-btn", title: _t("Ver o histórico desta branch"), onclick: () => { ui.ref = ui.ref === b.ref ? "" : b.ref; ui.limit = 150; scheduleRender(); } },
        h("span", { class: "git-branch-name" }, icon(b.current ? "check-circle" : "branch", "icon-sm"), h("span", { class: "mono", text: b.name, title: b.name }),
          b.current ? h("span", { class: "badge badge-accent", text: _t("atual") }) : null,
          b.name === o.base ? h("span", { class: "badge badge-muted", text: _t("base") }) : null),
        h("span", { class: "git-branch-info" },
          b.upstream ? (b.gone ? h("span", { class: "xs text-warning", text: _t("apagada no remoto") }) : b.ahead || b.behind ? gitAheadBehind(b.ahead, b.behind) : null) : !remote ? h("span", { class: "xs muted", text: _t("só local") }) : null,
          vsBase,
          h("span", { class: "xs muted", title: b.subject, text: [gitWhen(b.date), b.author].filter(Boolean).join(" · ") }))));
  };
  const pid = state.project.id;
  const tools = can("resume") ? [
    o.prunable ? btn("", (e) => gitPrune(pid, o.prunable, e.currentTarget), { variant: "ghost", size: "sm", ic: "trash",
      title: o.prunable === 1 ? _t("Apagar 1 branch do Auto Pilot já integrada") : _t("Apagar {0} branches do Auto Pilot já integradas", o.prunable),
      ariaLabel: _t("Limpar branches já integradas") }) : null,
    btn("", () => gitNewBranchDialog(pid, o), { variant: "ghost", size: "sm", ic: "plus", title: _t("Nova branch"), ariaLabel: _t("Nova branch") }),
  ] : [];
  return card({ class: "git-branches" }, cardHead(_t("Branches"), seg, ...tools.filter(Boolean)),
    list.length ? h("ul", { class: "git-branch-list" }, ...shown.map(row)) : h("p", { class: "small muted", text: remote ? _t("Nenhuma branch do remoto foi lida ainda.") : _t("Nenhuma branch.") }),
    list.length > MAX ? h("div", { class: "git-more" }, btn(ui.allBranches ? _t("Mostrar menos") : _t("Mostrar todas ({0})", list.length), () => { ui.allBranches = !ui.allBranches; scheduleRender(); }, { variant: "ghost", size: "sm" })) : null);
}

function gitTags(o, ui) {
  if (!o.tags.length) return null;
  return card({ class: "git-tags" }, cardHead(_t("Tags")),
    h("ul", { class: "git-chip-list" }, ...o.tags.slice(0, 12).map((t) => h("li", {},
      h("button", { type: "button", class: `git-ref git-ref-tag git-tag-btn${ui.ref === t.ref ? " is-picked" : ""}`, title: _t("{0} · ver o histórico até aqui", gitWhen(t.date)),
        onclick: () => { ui.ref = ui.ref === t.ref ? "" : t.ref; ui.limit = 150; scheduleRender(); } }, icon("tag", "icon-sm"), t.name)))));
}

function gitStashes(o) {
  if (!o.stashes.length) return null;
  return card({ class: "git-stashes" }, cardHead(_t("Guardados (stash)")),
    h("ul", { class: "git-stash-list" }, ...o.stashes.slice(0, 10).map((s) => h("li", { class: "small" },
      h("span", { class: "git-subject", text: s.message.replace(/^(WIP on|On) [^:]+: /, "").replace(/^[0-9a-f]{7,40} /, ""), title: s.message }), h("span", { class: "xs muted", text: gitWhen(s.date), title: fmtDate(s.date) })))));
}

// ── Clean up and new branch ──
/** Deletes Auto Pilot's task and release branches whose work is already integrated. */
async function gitPrune(pid, n, button) {
  const ok = await confirmDialog({
    title: n === 1 ? _t("Apagar 1 branch já integrada?") : _t("Apagar {0} branches já integradas?", n),
    text: _t("São branches de tarefas e releases do Auto Pilot cujo trabalho já está na release ou na base. Nenhum commit se perde."),
    ok: _t("Apagar"),
  });
  if (!ok) return;
  let r;
  if (await act(button, async () => { r = await api("POST", `/api/projects/${pid}/git/prune`); }))
    toast(r.deleted === 1 ? _t("1 branch apagada") : _t("{0} branches apagadas", r.deleted));
  gitReload();
}

function gitNewBranchDialog(pid, o) {
  let d = $("gitBranchDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "gitBranchDialog", "aria-labelledby": "gitBranchTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Nova branch"), id: "gitBranchTitle" });
  const name = h("input", { class: "input mono", required: true, maxLength: 200, autocomplete: "off", spellcheck: false, placeholder: "feature/…" });
  // From: the branch the folder is on first, then the base, then the other local and remote branches.
  const local = o.branches.filter((b) => !b.remote && !/^(release|task)\//.test(b.name)), remote = o.branches.filter((b) => b.remote && !/\/(release|task)\//.test(b.name));
  const from = h("select", { class: "select" },
    h("optgroup", { label: _t("Locais") }, ...local.map((b) => h("option", { value: b.ref, text: b.name }))),
    remote.length ? h("optgroup", { label: _t("Remotas") }, ...remote.map((b) => h("option", { value: b.ref, text: b.name }))) : null);
  const cur = local.find((b) => b.current) || local.find((b) => b.name === o.base);
  if (cur) from.value = cur.ref;
  // With a merge, rebase, cherry-pick or revert half done, git will not move the folder.
  const checkout = h("input", { type: "checkbox", checked: !o.operation, disabled: !!o.operation });
  const create = btn(_t("Criar"), null, { variant: "primary", type: "submit", ic: "branch" });
  d.replaceChildren(h("form", { onsubmit: async (e) => {
    e.preventDefault();
    const body = { name: name.value.trim(), from: from.value, checkout: checkout.checked };
    if (await act(create, () => api("POST", `/api/projects/${pid}/git/branches`, body), _t("Branch {0} criada", body.name))) { d.close(); gitReload(); }
  } }, head,
    h("div", { class: "dialog-body stack" }, field(_t("Nome"), name), field(_t("A partir de"), from),
      h("label", { class: "check" }, checkout, h("span", { text: _t("Mudar a pasta do projeto para ela") })),
      o.operation ? h("span", { class: "small git-warn" }, icon("alert", "icon-sm"), _t("Encerre antes a operação pela metade em Você está em.")) : null),
    h("div", { class: "dialog-actions" }, btn(_t("Cancelar"), () => d.close()), create)));
  d.showModal();
  name.focus();
}

/** Ends the operation git stopped half way in the folder; nothing is undone. */
async function gitQuitOperation(pid, operation, button) {
  const ok = await confirmDialog({
    title: _t("Encerrar o {0}?", operation),
    text: _t("O git esquece a operação e os arquivos ficam como estão. Depois você pode salvar ou descartar as alterações."),
    ok: _t("Encerrar"), danger: false,
  });
  if (!ok) return;
  await act(button, () => api("POST", `/api/projects/${pid}/git/operation/quit`, { operation }));
  gitReload();
}
