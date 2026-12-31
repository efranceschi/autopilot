// ── What the AI asks a person, and how they answer ──
// One question at a time: its context, the short question, each answer with its effect and, behind a button,
// a quick drawing of each. The answer may be in the person's own words, with pictures and files; then the AI
// says what it understood before anything goes. Uses app.js helpers.

const ASK_FILES = 6;
const ASK_FILE_MAX = 5_000_000;
const ASK_IMAGE_EDGE = 1600;
/** Where the person is in each question and what they chose, by its key: kept while the page redraws. */
const askDrafts = new Map();
let askSeq = 0;

/** A question as it is read: what goes before, and the short question at its end. */
function askParts(text) {
  const parts = String(text || "").trim().split(/\n\s*\n/);
  let ask = parts.pop(), context = parts.join("\n\n");
  const m = /^([\s\S]*[.!…:?])\s+([^.!?…]+\?)\s*$/.exec(ask);
  if (m) { context = [context, m[1]].filter(Boolean).join("\n\n"); ask = m[2]; }
  return { context, ask };
}

/** A drawing in a page of its own: no scripts, no links, nothing from outside. */
function sketchFrame(html, title) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const e of doc.querySelectorAll("script,iframe,frame,object,embed,meta,base,link,form")) e.remove();
  for (const e of doc.querySelectorAll("*")) for (const a of [...e.attributes]) if (/^on|^(xlink:)?href$|^(form)?action$|^srcdoc$|^ping$/i.test(a.name) && !(a.value.startsWith("#"))) e.removeAttribute(a.name);
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>html{pointer-events:none}body{margin:16px;font:15px/1.5 system-ui,sans-serif;color:#1f2433;background:#fff}*{box-sizing:border-box}svg,img{max-width:100%}</style>${doc.head.innerHTML}</head><body>${doc.body.innerHTML}</body></html>`;
  return h("iframe", { class: "sketch-frame", title, sandbox: "", srcdoc: page });
}

/** The drawings of a question side by side; choosing there answers it. */
function sketchDialog({ title, options, picked, pick }) {
  let d = $("sketchDialog");
  if (!d) { d = h("dialog", { class: "dialog dialog-xl", id: "sketchDialog", "aria-labelledby": "sketchTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title, id: "sketchTitle" });
  d.replaceChildren(head, h("div", { class: "dialog-body" }, h("div", { class: "sketches" }, ...options.filter((o) => o.preview).map((o) =>
    h("figure", { class: "sketch" + (o.id === picked ? " is-picked" : "") }, sketchFrame(o.preview, o.label),
      h("figcaption", {}, h("strong", { text: o.label }), o.description ? h("span", { class: "small muted", text: o.description }) : null,
        pick ? btn(o.id === picked ? _t("Escolhida") : _t("Escolher esta"), () => { pick(o.id); d.close(); }, { variant: o.id === picked ? "primary" : "secondary", ic: o.id === picked ? "check" : undefined }) : null))))));
  d.showModal();
}
/** "Espiar": the button that opens the drawings, or null when the question has none. */
function peekButton(o) {
  return o.options.some((x) => x.preview) ? btn(_t("Espiar"), () => sketchDialog({ ...o, picked: typeof o.picked === "function" ? o.picked() : o.picked }), { ic: "eye", title: _t("Ver o desenho de cada opção") }) : null;
}

const fileData = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = () => no(r.error); r.readAsDataURL(file); });
/** A picture no larger than the AI can use. */
async function smallerImage(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, ASK_IMAGE_EDGE / Math.max(bmp.width, bmp.height));
  const c = h("canvas", { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) });
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  // A browser that does not write WebP gives a PNG instead.
  return c.toDataURL("image/webp", 0.9).split(",")[1];
}

/** The person's own answer: long text, with pictures and files when `send` can take them. */
function answerBox(x, { send, src, changed }) {
  const text = h("textarea", { class: "textarea", rows: 5, maxlength: "5000", placeholder: _t("Como deve funcionar?"), "aria-label": _t("Sua resposta"), oninput: () => { x.text = text.value; x.said = undefined; changed(); } });
  text.value = x.text;
  if (!send) return text;
  const list = h("div", { class: "answer-files" });
  const draw = () => {
    list.hidden = !x.files.length && !x.sending;
    list.replaceChildren(...x.files.map((f) => h("span", { class: "answer-file" }, f.image ? h("img", { src: src(f.id), alt: "" }) : icon("file"), h("span", { text: f.name }),
      btn("", () => { x.files = x.files.filter((y) => y !== f); x.said = undefined; draw(); changed(); }, { variant: "ghost", size: "sm", ic: "x", title: _t("Remover"), ariaLabel: _t("Remover {0}", f.name) }))),
      ...(x.sending ? [h("span", { class: "answer-file" }, h("span", { class: "spinner", role: "status", "aria-label": _t("Enviando o arquivo") }))] : []));
  };
  const add = async (files) => {
    const room = ASK_FILES - x.files.length - x.sending;
    if (files.length > room) toast(_t("Cada resposta leva até {0} arquivos.", ASK_FILES), "error");
    for (const f of [...files].slice(0, Math.max(0, room))) {
      x.sending++; draw(); changed();
      try {
        const image = f.type.startsWith("image/");
        if (!image && f.size > ASK_FILE_MAX) throw new Error(_t("O arquivo é grande demais."));
        x.files.push(await send({ name: f.name || "imagem.png", data: image ? await smallerImage(f) : await fileData(f) }));
        x.said = undefined;
      } catch (e) { if (e instanceof DOMException) toast(_t("Não foi possível abrir esta imagem."), "error"); else fail(e); }
      x.sending--; x.redraw ? x.redraw() : draw(); changed();
    }
  };
  x.redraw = draw;
  const input = h("input", { type: "file", multiple: true, accept: "image/*,.pdf,.txt,.md,.csv,.json,.html,.xml,.yml,.yaml,text/*", class: "visually-hidden", tabindex: "-1", onchange: () => { const files = [...input.files]; input.value = ""; void add(files); } });
  const attach = btn("", () => input.click(), { variant: "ghost", ic: "clip", title: _t("Juntar imagem ou arquivo"), ariaLabel: _t("Juntar imagem ou arquivo") });
  const box = h("div", { class: "answer-box" }, text, list, h("div", { class: "answer-tools" }, attach, input));
  const has = (t) => t && [...t.types].includes("Files");
  box.addEventListener("paste", (e) => { if (e.clipboardData && e.clipboardData.files.length) { e.preventDefault(); void add(e.clipboardData.files); } });
  for (const t of ["dragover", "dragleave", "drop"]) box.addEventListener(t, (e) => { if (!has(e.dataTransfer)) return; e.preventDefault(); box.classList.toggle("is-over", t === "dragover"); if (t === "drop") void add(e.dataTransfer.files); });
  draw();
  return box;
}

/**
 * The questions, one at a time, then their answers together. `body` and `foot` are where it draws (a card, or a
 * dialog's own parts). `questions`: { question, header, multiSelect, options, recommended }. `where`: the small line
 * on top. `submit(button, answers)`: [{ question, answer, files }]. `files`: { send, src } when the answer takes
 * them. `understand(question, text, ids)`: what the AI understood of an answer in the person's own words.
 */
function askFlow({ key, questions, where, submit, submitLabel, files, understand, extra, body, foot, titleId }) {
  let d = askDrafts.get(key);
  if (!d) {
    // The recommended answer comes chosen, as in every decision; one that came with no effects (yes or no) does not.
    d = { step: 0, editing: false, picks: questions.map((q) => ({ set: new Set(!q.multiSelect && q.recommended >= 0 ? [q.recommended] : []), own: false, text: "", files: [], sending: 0, said: undefined, doubt: null })) };
    askDrafts.set(key, d);
  }
  const id = titleId || `ask${++askSeq}`, n = questions.length;
  const told = questions.map((q) => askParts(q.question));
  // Claude may mark its pick in the label itself.
  const clean = (label) => String(label).replace(/\s*\((recomendad[oa]|recommended)\)\s*$/i, "");
  const answered = (i) => { const x = d.picks[i]; return !x.sending && (x.own ? !!x.text.trim() || x.files.length > 0 : x.set.size > 0); };
  const title = (i) => (told[i].context && questions[i].header) || told[i].ask;
  const chosen = (i) => questions[i].options.filter((_, k) => d.picks[i].set.has(k)).map((o) => o.label);
  /** The answer as it goes: the option, or the person's words with what was confirmed of them. */
  const answerOf = (i) => {
    const x = d.picks[i], q = questions[i];
    if (!x.own) return q.full ? q.options.filter((_, k) => x.set.has(k)).map((o) => (o.description ? `${o.label} (${o.description})` : o.label)).join("; ") : chosen(i).join(", ");
    const said = x.said && x.said.points ? x.said : null;
    return [x.text.trim() || _t("Veja o que enviei."), said ? `${_t("Confirmei este entendimento:")}\n${said.points.map((p) => `- ${p.about}: ${p.text}`).join("\n")}` : "", said && said.doubt && x.doubt ? `${said.doubt.question} ${x.doubt}` : ""].filter(Boolean).join("\n\n");
  };
  const go = (step) => { d.step = step; d.editing = false; draw(); $(id)?.focus(); };
  const send = () => { const b = btn(submitLabel || _t("Enviar"), () => submit(b, questions.map((q, i) => ({ question: q.question, answer: answerOf(i), files: d.picks[i].own ? d.picks[i].files.map((f) => f.id) : [] }))), { variant: "primary" }); return b; };
  const heading = (text) => h("h2", { id, tabindex: "-1", class: "ask-title", text });

  function question(i) {
    const q = questions[i], x = d.picks[i], multi = !!q.multiSelect;
    // One question answered with an option goes right away; the person's own words are said back first.
    const last = n === 1 && !d.editing;
    const sendNow = send();
    const next = btn(d.editing ? _t("Salvar") : _t("Continuar"), () => go(d.editing ? n : i + 1), { variant: "primary" });
    const own = answerBox(x, { ...(files || {}), changed: () => sync() });
    const pick = (k) => {
      if (k === "own") { x.own = true; if (!multi) x.set.clear(); }
      else { x.own = false; if (!multi) { x.set.clear(); x.set.add(k); } else if (x.set.has(k)) x.set.delete(k); else x.set.add(k); }
      sync();
      if (k === "own") (own.matches("textarea") ? own : own.querySelector("textarea")).focus();
    };
    const option = (k, label, desc) => h("button", { type: "button", class: "option", role: multi ? "checkbox" : "radio", onclick: () => pick(k) },
      h("span", { class: `opt-mark ${multi ? "opt-mark-check" : "opt-mark-radio"}`, "aria-hidden": "true" }, multi ? icon("check", "icon-sm") : null),
      h("span", { class: "stack-sm", style: "gap:0" }, h("span", { class: "row", style: "gap:var(--space-2)" }, h("span", { class: "opt-label", text: label }),
        k === q.recommended ? h("span", { class: "badge badge-accent", text: _t("Recomendado") }) : null), desc ? h("span", { class: "opt-desc", text: desc }) : null));
    const ids = [...q.options.map((_, k) => k), "own"];
    const opts = [...q.options.map((o, k) => option(k, clean(o.label), o.description)), option("own", _t("Responder do meu jeito"))];
    const sync = () => {
      opts.forEach((b, k) => b.setAttribute("aria-checked", String(ids[k] === "own" ? x.own : !x.own && x.set.has(k))));
      own.hidden = !x.own;
      sendNow.hidden = !last || x.own; next.hidden = !sendNow.hidden;
      sendNow.disabled = next.disabled = !answered(i);
    };
    sync();
    const { context, ask } = told[i];
    const h2 = title(i), short = h2 !== ask;
    const peek = peekButton({ title: ask, options: q.options.map((o, k) => ({ ...o, id: k, label: clean(o.label) })), picked: () => (x.own || multi ? null : [...x.set][0]), pick: multi ? null : pick });
    body.replaceChildren(...[
      h("div", { class: "decision-top" }, h("p", { class: "small muted" }, where || (short ? "" : q.header) || ""), n > 1 ? h("span", { class: "decision-count num", text: _t("{0} de {1}", i + 1, n) }) : null),
      heading(h2),
      context ? h("div", { class: "decision-context prose md" }, mdBlocks(context)) : null,
      short || peek ? h("div", { class: "ask-line-q" }, short ? h("h3", { id: `${id}q`, text: ask }) : h("span"), peek) : null,
      h("div", { class: "options", role: multi ? "group" : "radiogroup", "aria-labelledby": short ? `${id}q` : id }, ...opts, own)].filter(Boolean));
    foot.replaceChildren(...[i > 0 && !d.editing ? btn(_t("Voltar"), () => go(i - 1)) : null, extra ? extra() : null, h("span", { class: "foot-end" }, next, sendNow)].filter(Boolean));
  }

  function recap() {
    for (const [i, q] of questions.entries()) {
      const x = d.picks[i];
      if (!x.own || !understand || x.said !== undefined) continue;
      // null: being written. false: it could not be; the person's own words are what they confirm.
      x.said = null; x.doubt = null;
      const mine = Symbol(); x.turn = mine;
      understand(q.question, x.text.trim(), x.files.map((f) => f.id)).then((r) => r || false, () => false).then((r) => { if (x.turn === mine && x.said === null) { x.said = r; (d.draw || draw)(); } });
    }
    const waiting = d.picks.some((x) => x.own && x.said === null);
    const doubts = d.picks.some((x) => x.own && x.said && x.said.doubt && !x.doubt);
    const answer = (i) => {
      const x = d.picks[i];
      if (!x.own) return h("strong", { text: chosen(i).map(clean).join(", ") });
      if (x.said === null && understand) return h("span", { role: "status", "aria-label": _t("O Cap. Tom está lendo a sua resposta") }, skeleton(3));
      const pics = x.files.length ? h("span", { class: "answer-files" }, ...x.files.map((f) => h("span", { class: "answer-file" }, f.image ? h("img", { src: files.src(f.id), alt: "" }) : icon("file"), h("span", { text: f.name })))) : null;
      if (!x.said) return h("div", { class: "stack-sm" }, h("p", { class: "answer-own", text: x.text.trim() }), pics);
      const { points, doubt } = x.said;
      return h("div", { class: "stack-sm" }, h("dl", { class: "understood" }, ...points.map((p) => h("div", {}, h("dt", { text: p.about }), h("dd", { text: p.text })))), pics,
        doubt ? h("div", { class: "stack-sm understood-doubt" }, h("h3", { text: doubt.question }), h("div", { class: "row", role: "radiogroup", "aria-label": doubt.question }, ...doubt.options.map((o) =>
          h("button", { type: "button", class: "option", role: "radio", "aria-checked": String(x.doubt === o), onclick: () => { x.doubt = o; draw(); } }, h("span", { class: "opt-label", text: o }))))) : null);
    };
    body.replaceChildren(heading(d.picks.some((x) => x.own) ? _t("Entendi assim. Confere?") : _t("Posso seguir assim?")),
      h("ul", { class: "decision-list" }, ...questions.map((q, i) => h("li", { class: "decision-answer" }, h("div", {}, h("span", { class: "small muted", text: title(i) }), answer(i)),
        btn("", () => { d.step = i; d.editing = n > 1; draw(); $(id)?.focus(); }, { variant: "ghost", ic: "edit", title: _t("Mudar"), ariaLabel: _t("Mudar: {0}", title(i)) })))));
    const b = send();
    b.disabled = waiting || doubts;
    foot.replaceChildren(btn(_t("Voltar"), () => go(n - 1)), h("span", { class: "foot-end" }, b));
  }
  const draw = d.draw = () => {
    const typing = body.contains(document.activeElement) && document.activeElement.matches("textarea");
    if (d.step < n) question(d.step); else recap();
    if (typing) body.querySelector("textarea")?.focus();
  };
  draw();
}

/** The questions of a step, on a card. */
function questionCard(step, ask, send) {
  const at = `/api/projects/${step.projectId}/steps/${step.stepId}/asks/${encodeURIComponent(ask.askId)}`;
  const body = h("div", { class: "stack" }), foot = h("div", { class: "decision-foot" });
  // Auto Pilot's own question about a long step has no effects to tell, no drawing and nothing to add.
  const own = ask.questions.some((q) => q.options.some((o) => o.description));
  askFlow({ key: ask.askId, body, foot, where: stepLabel(step),
    questions: ask.questions.map((q) => ({ ...q, recommended: q.options.some((o) => o.description) ? 0 : -1 })),
    files: { send: (f) => api("POST", `${at}/files`, f), src: (id) => `${at}/files/${id}` },
    understand: own ? (question, answer, files) => api("POST", `${at}/understood`, { question, answer, files }).then((r) => r.understood) : null,
    extra: () => explainButton("ask", `${step.stepId}/${ask.askId}`, _t("Não entendi")),
    submit: (b, list) => send(b, Object.fromEntries(list.map((x) => [x.question, x.answer])), Object.fromEntries(list.filter((x) => x.files.length).map((x) => [x.question, x.files]))) });
  return card({ class: "card-attention" }, body, foot);
}
