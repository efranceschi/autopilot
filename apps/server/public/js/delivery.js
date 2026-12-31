// ── What a release delivers, to who approves it ──
// What changed in plain words, the screens before and after, trying it, what the AI decided alone and what
// nobody could check. Asking for a change takes text, pictures and files. Uses app.js, ask.js and app-run.js helpers.

/** What the person wrote and marked on each release's card, by its decision: kept while the page redraws. */
const deliveryDrafts = new Map();
const captureUrl = (pid, id) => `/api/projects/${pid}/captures/${id}`;

/** The screens in full size, one at a time. `shots`: [{ title, note, before, after }] or [{ title, after }]. */
function shotsDialog(pid, shots, at = 0) {
  let d = $("shotsDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "shotsDialog", "aria-labelledby": "shotsTitle" }); document.body.append(d); }
  const draw = () => {
    const s = shots[at];
    const { head } = dialogHead(d, { title: s.title || _t("Tela"), id: "shotsTitle" });
    const nav = shotNav(shots.length, at, (k) => { at = k; draw(); d.querySelector(".shot-nav button:not([disabled])")?.focus(); });
    d.replaceChildren(...[head, h("div", { class: "dialog-body" }, shotPair(pid, s)), nav ? h("div", { class: "dialog-actions" }, nav) : null].filter(Boolean));
  };
  draw();
  d.showModal();
}
function shotNav(n, at, go) {
  if (n < 2) return null;
  return h("div", { class: "shot-nav" }, btn("", () => go(at - 1), { variant: "ghost", ic: "chevron-left", title: _t("Tela anterior"), ariaLabel: _t("Tela anterior"), disabled: at === 0 }),
    h("span", { class: "decision-count num", text: _t("{0} de {1}", at + 1, n) }),
    btn("", () => go(at + 1), { variant: "ghost", ic: "chevron-right", title: _t("Próxima tela"), ariaLabel: _t("Próxima tela"), disabled: at === n - 1 }));
}
/** A screen before and after, side by side; one that is new comes alone. */
function shotPair(pid, s, open) {
  const pic = (id, label) => {
    const img = h("img", { src: captureUrl(pid, id), alt: [s.title || _t("Tela"), label].filter(Boolean).join(": "), loading: "lazy" });
    return h("figure", { class: "shot" }, label ? h("figcaption", { class: "small", text: label }) : null, open ? h("button", { type: "button", class: "shot-open", title: _t("Ampliar"), onclick: open }, img) : img);
  };
  return h("div", { class: "stack-sm" }, h("div", { class: "shots" + (s.before ? "" : " is-new") }, s.before ? pic(s.before, _t("Antes")) : null, pic(s.after, s.before ? _t("Agora") : s.before === "" ? _t("Tela nova") : "")),
    s.note ? h("p", { class: "small muted", text: s.note }) : null);
}

/** "Testar agora": starts the app as the release leaves it, then opens it. */
function tryButton(pid, rel) {
  if (!canManage() || !appRunCommand()) return null;
  const box = h("span", { class: "row", id: "tryRelease" });
  const draw = box.draw = () => {
    const v = appRun.view, mine = appRun.pid === pid && v && v.release === rel.id && v.status === "running";
    if (mine && v.url) box.replaceChildren(h("a", { class: "btn btn-primary", href: v.url, target: "_blank", rel: "noopener" }, icon("external"), _t("Abrir a nova versão")),
      btn("", (e) => act(e.currentTarget, () => appRunAct("stop")), { variant: "ghost", ic: "stop", title: _t("Parar o teste"), ariaLabel: _t("Parar o teste") }));
    else if (mine || box.starting) box.replaceChildren(btn(_t("Preparando…"), null, { disabled: true, ic: "clock" }), mine ? btn("", () => appDockOpen(true), { variant: "ghost", ic: "terminal", title: _t("Ver a saída do app"), ariaLabel: _t("Ver a saída do app") }) : "");
    else box.replaceChildren(btn(_t("Testar agora"), start, { ic: "play" }));
  };
  const start = async () => {
    const running = appRun.view && appRun.view.status === "running";
    if (running && !(await confirmDialog({ title: _t("Trocar o app que está rodando?"), text: _t("Ele para, e a nova versão entra no lugar."), ok: _t("Testar agora"), danger: false }))) return;
    box.starting = true; draw();
    try {
      const v = await api("POST", `/api/projects/${pid}/releases/${rel.id}/try`, {});
      if (appRun.pid === pid) { appRun.view = { ...v, log: undefined }; appDockDraw(); }
    } catch (e) { fail(e); }
    box.starting = false; draw();
  };
  draw();
  return box;
}
/** The app's state changed: the button of the release on screen says so. */
function tryReleaseSync() { const b = $("tryRelease"); if (b && b.draw) b.draw(); }

/** What was and was not checked; the second is what an approval risks, so it says it in words. */
function checkedList(v) {
  if (!v.checked.length && !v.unchecked.length) return null;
  return h("section", { class: "stack-sm" }, h("h3", { text: _t("O que foi conferido") }), h("ul", { class: "delivery-list" },
    ...v.unchecked.map((x) => h("li", { class: "is-unchecked" }, icon("alert"), h("span", {}, h("strong", { text: _t("Não conferido: {0}", x.what) }), x.why ? h("span", { class: "small muted", text: x.why }) : null))),
    ...v.checked.map((x) => h("li", { class: "is-checked" }, icon("check"), h("span", { text: x })))));
}

function deliveryCard(pid, cp, rel) {
  const v = cp.delivery, allowed = canDecide(cp);
  let d = deliveryDrafts.get(cp.id);
  if (!d) deliveryDrafts.set(cp.id, (d = { shot: 0, changing: false, marked: new Set(), text: "", files: [], sending: 0 }));
  const at = `/api/projects/${pid}/checkpoints/${cp.id}`;
  const decide = (b, body) => act(b, async () => { await api("POST", `${at}/decide`, body); deliveryDrafts.delete(cp.id); await refreshLifecycle(); }, _t("Decisão registrada."));

  const shots = h("div", { class: "stack-sm" });
  const drawShot = () => {
    const s = v.shots[d.shot] || v.shots[(d.shot = 0)];
    if (!s) return;
    shots.replaceChildren(h("div", { class: "row-between" }, h("h3", { text: s.title || _t("Tela") }), shotNav(v.shots.length, d.shot, (k) => { d.shot = k; drawShot(); })),
      shotPair(pid, s, () => shotsDialog(pid, v.shots, d.shot)));
  };
  drawShot();

  const chosen = h("ul", { class: "delivery-list" }), foot = h("div", { class: "stack" });
  const drawChosen = () => chosen.replaceChildren(...v.chosen.map((x, i) => {
    const on = d.marked.has(i), label = on ? _t("Tirar do pedido de mudança") : _t("Quero diferente");
    const b = btn("", () => { if (on) d.marked.delete(i); else { d.marked.add(i); d.changing = true; } drawChosen(); drawFoot(); if (!on) foot.querySelector("textarea")?.focus(); }, { variant: "ghost", ic: on ? "undo" : "edit", title: label, ariaLabel: `${label}: ${x.what}` });
    return h("li", { class: on ? "is-marked" : "" }, h("span", {}, h("strong", { text: x.what }), x.why ? h("span", { class: "small muted", text: x.why }) : null), allowed ? b : null);
  }));
  const drawFoot = () => {
    if (!allowed) return foot.replaceChildren(tomWait(h("p", { class: "small muted", text: _t("Aguardando quem pode decidir. Você será avisado aqui quando houver novidade.") }), { mood: "tom-thinking", live: false }));
    if (!d.changing) return foot.replaceChildren(h("div", { class: "decision-foot" }, btn(_t("Pedir mudança"), () => { d.changing = true; drawFoot(); foot.querySelector("textarea").focus(); }), btn(_t("Aprovar e publicar"), (e) => decide(e.currentTarget, { decision: "approve" }), { variant: "primary" })));
    const marks = [...d.marked].sort((a, b) => a - b).map((i) => v.chosen[i].what);
    const send = btn(_t("Enviar o pedido"), () => decide(send, { decision: "reject", note: [d.text.trim() || _t("Veja o que enviei."), marks.length ? `${_t("Sobre o que foi decidido sem perguntar:")}\n${marks.map((m) => `- ${m}`).join("\n")}` : ""].filter(Boolean).join("\n\n"), files: d.files.map((f) => f.id) }), { variant: "primary" });
    // A mark alone does not say what the person wants instead.
    const sync = () => { send.disabled = !!d.sending || !(d.text.trim() || d.files.length); };
    const box = answerBox(d, { send: (f) => api("POST", `${at}/files`, f), src: (id) => `${at}/files/${id}`, changed: sync });
    sync();
    foot.replaceChildren(h("h3", { text: _t("O que precisa mudar?") }), ...(marks.length ? [h("ul", { class: "small muted" }, ...marks.map((m) => h("li", { text: m })))] : []), box,
      h("div", { class: "decision-foot" }, btn(_t("Cancelar"), () => { d.changing = false; d.marked.clear(); drawChosen(); drawFoot(); }), send));
  };
  drawChosen(); drawFoot();

  const more = moreMenu([[_t("Ver mudanças no código"), () => releaseChanges(rel)], [_t("Revisão da release"), () => releaseReviewDialog(pid, rel)]]);
  const checks = checkedList(v);
  return card({ class: "card-attention delivery", id: "decisao", tabindex: "-1", "aria-labelledby": "cpTitle" },
    ...[h("div", { class: "decision-top" }, h("div", { class: "attention-head" }, icon("hand"), h("strong", { text: _t("Release {0} pronta", rel.seq) })), allowed ? explainButton("checkpoint", cp.id) : null, more),
      h("h2", { id: "cpTitle", text: v.headline }), v.story ? h("p", { class: "decision-context", text: v.story }) : null,
      v.shots.length ? shots : null, tryButton(pid, rel),
      v.chosen.length || checks ? h("div", { class: "delivery-cols" }, v.chosen.length ? h("section", { class: "stack-sm" }, h("h3", { text: _t("Decidi sem perguntar") }), chosen) : null, checks) : null,
      prLine(rel), foot].filter(Boolean));
}

/** The written review of a release, for who wants the detail. */
async function releaseReviewDialog(pid, rel) {
  let d = $("releaseReview");
  if (!d) { d = h("dialog", { class: "dialog dialog-wide", id: "releaseReview", "aria-labelledby": "releaseReviewTitle" }); document.body.append(d); }
  const body = h("div", { class: "dialog-body" }, skeleton(5));
  d.replaceChildren(dialogHead(d, { eyebrow: `Release ${rel.seq}`, title: _t("Revisão da release"), id: "releaseReviewTitle" }).head, body);
  d.showModal();
  try { const r = await api("GET", `/api/projects/${pid}/backlog/releases/${rel.seq}`); body.replaceChildren(h("div", { class: "prose md" }, mdView(r.release.review || ""))); }
  catch (e) { body.replaceChildren(errorCard(e)); }
}
