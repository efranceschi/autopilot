/*
 * The code editor of the interface: CodeMirror 6 (public/vendor/codemirror, rebuilt by
 * scripts/codemirror/vendor.mjs). app.js loads this module the first time code is shown.
 * Colors come from tokens.css (classes .tok-* and .cm-*), so light and dark follow the theme.
 */
import * as CM from "/vendor/codemirror/codemirror.js";

const {
  EditorState, Compartment, StateField, StateEffect, RangeSetBuilder, EditorView, keymap, lineNumbers, gutter, GutterMarker,
  Decoration, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, drawSelection, rectangularSelection,
  syntaxHighlighting, indentOnInput, bracketMatching, foldGutter, foldKeymap, tagHighlighter, tags: t, LanguageDescription,
  defaultKeymap, history, historyKeymap, indentWithTab, search, searchKeymap, highlightSelectionMatches, languages,
} = CM;

export { CM };

/** The editor's own words, in the interface language (CodeMirror's phrases are in English). */
function phrases() {
  return EditorState.phrases.of({
    "Find": _t("Buscar"),
    "Replace": _t("Substituir"),
    "next": _t("próximo"),
    "previous": _t("anterior"),
    "all": _t("todos"),
    "match case": _t("diferenciar maiúsculas"),
    "regexp": _t("expressão regular"),
    "by word": _t("palavra inteira"),
    "replace": _t("substituir"),
    "replace all": _t("substituir todos"),
    "close": _t("fechar"),
    "current match": _t("resultado atual"),
    "on line": _t("na linha"),
    "replaced match on line $": _t("substituído na linha $"),
    "replaced $ matches": _t("$ substituições"),
    "Go to line": _t("Ir para a linha"),
    "go": _t("ir"),
    "Fold line": _t("Recolher"),
    "Unfold line": _t("Expandir"),
    "folded code": _t("código recolhido"),
    "unfold": _t("expandir"),
    "Control character": _t("Caractere de controle"),
    "Selection deleted": _t("Seleção apagada"),
    "$ unchanged lines": _t("$ linhas iguais"),
    "$ more lines": _t("mais $ linhas"),
    "Accept": _t("Aceitar"),
    "Reject": _t("Recusar"),
    "Revert this chunk": _t("Desfazer este trecho"),
    "to": _t("para"),
  });
}

/** Syntax colors: each kind of token gets a .tok-* class, colored in ui.css from the theme. */
const highlighter = tagHighlighter([
  { tag: [t.comment, t.meta], class: "tok-comment" },
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], class: "tok-keyword" },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape, t.character, t.inserted, t.url], class: "tok-string" },
  { tag: [t.number, t.bool, t.atom, t.null, t.unit, t.constant(t.name), t.standard(t.name)], class: "tok-number" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.className, t.typeName, t.namespace, t.macroName, t.heading], class: "tok-function" },
  { tag: [t.propertyName, t.attributeName, t.tagName, t.labelName, t.self, t.special(t.variableName)], class: "tok-property" },
  { tag: [t.deleted, t.invalid], class: "tok-invalid" },
  { tag: [t.punctuation, t.operator, t.bracket, t.separator], class: "tok-punctuation" },
  { tag: t.link, class: "tok-link" },
  { tag: t.strong, class: "tok-strong" },
  { tag: t.emphasis, class: "tok-emphasis" },
  { tag: t.strikethrough, class: "tok-strikethrough" },
]);

/** Layout and colors; everything else is in ui.css. */
const theme = EditorView.theme({
  "&": { color: "var(--text)", backgroundColor: "var(--surface)", fontSize: "var(--text-xs)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "20px" },
  ".cm-content": { padding: "12px 0", caretColor: "var(--text)" },
  ".cm-line": { padding: "0 var(--space-3)" },
  ".cm-gutters": { backgroundColor: "var(--surface-sunken)", color: "var(--text-subtle)", borderRight: "1px solid var(--border)" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 var(--space-2) 0 var(--space-3)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 6%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent) 10%, transparent)", color: "var(--text)" },
  "&.cm-focused": { outline: "none" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent) !important" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--accent) 14%, transparent)" },
  ".cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--success) 24%, transparent)", outline: "none" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 30%, transparent)", outline: "1px solid color-mix(in srgb, var(--warning) 60%, transparent)" },
  ".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--warning) 55%, transparent)" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--bg-hover)", border: "1px solid var(--border)", color: "var(--text-muted)", padding: "0 4px" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", cursor: "pointer" },
  ".cm-panels": { backgroundColor: "var(--surface-sunken)", color: "var(--text)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-tooltip": { backgroundColor: "var(--surface)", border: "1px solid var(--border)", color: "var(--text)" },
});

/** The language of a file by its name, or null. */
export function languageOf(path) {
  const name = (path || "").split("/").pop();
  return LanguageDescription.matchFilename(languages, name) || null;
}

/* Change bars beside the line numbers: new lines, changed lines and places where lines went away. */
class ChangeMarker extends GutterMarker {
  constructor(kind) { super(); this.kind = kind; }
  eq(o) { return o.kind === this.kind; }
  get elementClass() { return `cm-chg cm-chg-${this.kind}`; }
}
const MARKERS = { add: new ChangeMarker("add"), mod: new ChangeMarker("mod"), del: new ChangeMarker("del") };
const setMarks = StateEffect.define();
const marksField = StateField.define({
  create: () => [],
  update: (v, tr) => { for (const e of tr.effects) if (e.is(setMarks)) return e.value; return v; },
});
function changeGutter() {
  return [marksField, gutter({
    class: "cm-chg-gutter",
    markers: (view) => {
      const b = new RangeSetBuilder(), doc = view.state.doc;
      const marks = view.state.field(marksField).slice().sort((x, y) => x.from - y.from);
      for (const m of marks) {
        const to = m.kind === "del" ? m.from : m.to;
        for (let n = Math.max(1, m.from); n <= Math.min(to, doc.lines); n++) b.add(doc.line(n).from, doc.line(n).from, MARKERS[m.kind]);
      }
      return b.finish();
    },
  })];
}

/* The line a link points to, highlighted. */
const markLine = Decoration.line({ class: "cm-mark-line" });
function markedLine(n) {
  return EditorView.decorations.compute([], (state) => (n && n <= state.doc.lines ? Decoration.set([markLine.range(state.doc.line(n).from)]) : Decoration.none));
}

/** Common extensions of every editor (read-only or not). */
export function baseExtensions({ readOnly, wrap, numbers = true } = {}) {
  return [
    phrases(), theme, numbers ? [lineNumbers(), foldGutter()] : [], highlightSpecialChars(), drawSelection(),
    syntaxHighlighting(highlighter), bracketMatching(), highlightSelectionMatches(), search({ top: true }),
    EditorState.readOnly.of(!!readOnly), EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off", ...(readOnly ? { tabindex: "0" } : {}) }),
    readOnly ? [] : [history(), indentOnInput(), rectangularSelection(), highlightActiveLine(), highlightActiveLineGutter()],
    keymap.of([...searchKeymap, ...foldKeymap, ...(readOnly ? [] : [...historyKeymap, indentWithTab]), ...defaultKeymap]),
    wrap ? EditorView.lineWrapping : [],
  ];
}

/** Loads the file's language into a compartment once it arrives (each language is its own file). */
export function loadLanguage(view, compartment, path) {
  const desc = languageOf(path);
  if (!desc) return;
  desc.load().then((support) => { try { view.dispatch({ effects: compartment.reconfigure(support) }); } catch { /* closed meanwhile */ } }, () => {});
}

/**
 * A file shown (or edited) with line numbers, colors, search (Ctrl+F), folding and go to line (Ctrl+Alt+G).
 * `line`: highlighted and scrolled to. `marks`: [{ kind: add|mod|del, from, to }] change bars.
 * `onChange(text)` when edited, `onSave()` on Ctrl+S.
 */
export function codeEditor({ text, path, line, marks, readOnly = true, onChange, onSave, wrap, numbers, label }) {
  const lang = new Compartment();
  const extensions = [
    baseExtensions({ readOnly, wrap, numbers }), lang.of([]), changeGutter(), markedLine(line),
    label ? EditorView.contentAttributes.of({ "aria-label": label }) : [],
    onSave ? keymap.of([{ key: "Mod-s", preventDefault: true, run: () => { onSave(); return true; } }]) : [],
    onChange ? EditorView.updateListener.of((u) => { if (u.docChanged) onChange(u.state.doc.toString()); }) : [],
  ];
  const view = new EditorView({ state: EditorState.create({ doc: text, extensions }) });
  if (marks && marks.length) view.dispatch({ effects: setMarks.of(marks) });
  loadLanguage(view, lang, path);
  return {
    view,
    dom: view.dom,
    getText: () => view.state.doc.toString(),
    setText: (t) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: t } }),
    setMarks: (m) => view.dispatch({ effects: setMarks.of(m || []) }),
    focus: () => view.focus(),
    /** Scrolls to a line and puts the cursor there (call once the editor is on the page). */
    reveal: (n) => {
      if (!n || n > view.state.doc.lines) return;
      const at = view.state.doc.line(n).from;
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    },
    destroy: () => view.destroy(),
  };
}

/** Colors of a comparison: removed in red, added in green, the words that changed a shade stronger. */
const diffTheme = EditorView.theme({
  "&.cm-merge-a .cm-changedLine, .cm-deletedChunk": { backgroundColor: "var(--danger-soft)" },
  "&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine": { backgroundColor: "var(--success-soft)" },
  "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText": { background: "color-mix(in srgb, var(--danger) 30%, transparent)", borderRadius: "2px" },
  "&.cm-merge-b .cm-changedText": { background: "color-mix(in srgb, var(--success) 32%, transparent)", borderRadius: "2px" },
  "&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter": { background: "var(--danger)" },
  "&.cm-merge-b .cm-changedLineGutter, .cm-inlineChangedLineGutter": { background: "var(--success)" },
  ".cm-collapsedLines": { color: "var(--text-muted)", background: "var(--surface-sunken)", fontFamily: "var(--font-sans)", fontSize: "var(--text-xs)", borderBlock: "1px dashed var(--border)" },
  ".cm-collapsedLines:hover": { color: "var(--text)", background: "var(--bg-hover)" },
  ".cm-deletedChunk": { paddingLeft: "var(--space-3)" },
});

/**
 * Two versions of a file compared: side by side (`a` before, `b` after) or, with `unified`, one
 * column with the removed lines above the new ones. Unchanged stretches are folded.
 * Read-only. Returns { dom, destroy, next(), previous() }.
 */
export function diffEditor({ a, b, path, unified }) {
  const collapseUnchanged = { margin: 3, minSize: 6 };
  const side = (lang) => [baseExtensions({ readOnly: true }), lang.of([]), diffTheme];
  if (unified) {
    const lang = new Compartment();
    const view = new EditorView({ state: EditorState.create({ doc: b, extensions: [side(lang), CM.unifiedMergeView({ original: a, mergeControls: false, collapseUnchanged, gutter: true })] }) });
    loadLanguage(view, lang, path);
    return { dom: view.dom, destroy: () => view.destroy(), next: () => CM.goToNextChunk(view), previous: () => CM.goToPreviousChunk(view) };
  }
  const la = new Compartment(), lb = new Compartment();
  const mv = new CM.MergeView({ a: { doc: a, extensions: side(la) }, b: { doc: b, extensions: side(lb) }, collapseUnchanged, gutter: true, highlightChanges: true });
  loadLanguage(mv.a, la, path);
  loadLanguage(mv.b, lb, path);
  return { dom: mv.dom, destroy: () => mv.destroy(), next: () => CM.goToNextChunk(mv.b), previous: () => CM.goToPreviousChunk(mv.b) };
}
