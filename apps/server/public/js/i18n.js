"use strict";
/* Interface language. English is the default; Português (Brasil) stays available.
 * The source texts are in pt-BR: _t("texto em português", ...values) returns the
 * translation for the chosen language, with {0}, {1}… filled in. Texts that come
 * from the server (errors, step and notification texts) are translated by _tx,
 * which also matches texts with values in them against the {n} patterns. */

const LANGS = [["en", "English"], ["pt-BR", "Português (Brasil)"]];
const LANG = localStorage.getItem("autopilot.lang") === "pt-BR" ? "pt-BR" : "en";
document.documentElement.lang = LANG;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const I18N = (() => {
  const dict = LANG === "en" ? window.I18N_EN || {} : {};
  const exact = new Map(Object.entries(dict));
  // Patterns: "Tarefa {0} concluída" → /^Tarefa (.+?) concluída$/, indexed by the
  // text before the first value so a lookup only tries a few of them.
  const byPrefix = new Map(), loose = [];
  for (const [key, value] of exact) {
    if (!/\{\d+\}/.test(key)) continue;
    const parts = key.split(/\{(\d+)\}/);
    const literal = parts.filter((_p, i) => i % 2 === 0);
    if (literal.join("").trim().length < 3) continue; // "{0} · {1}": nothing to translate
    const order = parts.filter((_p, i) => i % 2 === 1).map(Number);
    const re = new RegExp("^" + literal.map(escapeRe).join("([\\s\\S]+?)") + "$");
    const longest = literal.reduce((a, b) => (b.length > a.length ? b : a), "");
    const entry = { re, order, value, longest };
    const head = literal[0];
    if (head.length >= 3) { const k = head.slice(0, 3); if (!byPrefix.has(k)) byPrefix.set(k, []); byPrefix.get(k).push(entry); }
    else loose.push(entry);
  }
  // The English texts themselves: h() passes every text through _tx, so a text
  // already translated by _t must not be translated again ("Dados" → "Data" → "Date").
  const english = new Set(exact.values());
  return { exact, byPrefix, loose, english };
})();

function i18nFill(text, values) {
  return values.length ? text.replace(/\{(\d+)\}/g, (m, i) => (values[+i] === undefined || values[+i] === null ? "" : String(values[+i]))) : text;
}

/** A text of the interface: its translation, with the values filled in. */
function _t(key, ...values) {
  const v = I18N.exact.get(key);
  return i18nFill(v === undefined ? key : v, values);
}

/** A text that came from the server, already filled in: translated when it is a known text or pattern. */
function _tx(text, depth = 0) {
  if (typeof text !== "string" || !text || LANG !== "en" || I18N.english.has(text)) return text;
  const v = I18N.exact.get(text);
  if (v !== undefined) return v;
  if (text.length > 600 || depth > 2) return text;
  const tryAll = (list) => {
    for (const e of list || []) {
      if (!text.includes(e.longest)) continue;
      const m = e.re.exec(text);
      if (!m) continue;
      const values = [];
      e.order.forEach((n, i) => { values[n] = _tx(m[i + 1], depth + 1); });
      return i18nFill(e.value, values);
    }
    return null;
  };
  return tryAll(I18N.byPrefix.get(text.slice(0, 3))) ?? tryAll(I18N.loose) ?? text;
}

/** A Markdown text from the server: each line translated on its own. */
const _txLines = (text) => (LANG === "en" && typeof text === "string" ? text.split("\n").map((l) => {
  const m = /^(\s*(?:[-*]|\d+\.|#+|>)?\s*(?:\*\*)?)(.*?)((?:\*\*)?[.:]?\s*)$/.exec(l);
  if (!m || !m[2]) return l;
  const whole = _tx(l);
  if (whole !== l) return whole;
  const inner = _tx(m[2]);
  return inner === m[2] ? l : m[1] + inner + m[3];
}).join("\n") : text);

/** Dates and numbers in the chosen language. */
const LOCALE = LANG;
const DECIMAL = LANG === "en" ? "." : ",";

/** The static page (index.html): text and labels, translated once at start. */
function translateStatic(root = document.body) {
  if (LANG !== "en") return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const raw = n.nodeValue, text = raw.trim();
    if (!text) continue;
    const v = I18N.exact.get(text);
    if (v !== undefined) n.nodeValue = raw.replace(text, v);
  }
  for (const el of root.querySelectorAll("[aria-label],[title],[alt],[placeholder]")) {
    for (const a of ["aria-label", "title", "alt", "placeholder"]) {
      const v = el.getAttribute(a);
      if (v && I18N.exact.has(v)) el.setAttribute(a, I18N.exact.get(v));
    }
  }
  const title = I18N.exact.get(document.title);
  if (title) document.title = title;
}

function setLang(lang) {
  if (lang === LANG) return;
  localStorage.setItem("autopilot.lang", lang);
  location.reload();
}
