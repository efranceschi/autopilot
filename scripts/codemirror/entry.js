// What the web app uses from CodeMirror 6. Bundled into apps/server/public/vendor/codemirror/
// by scripts/codemirror/vendor.mjs; the app's own editor code is public/js/editor.js.
export { EditorState, EditorSelection, Compartment, StateField, StateEffect, RangeSetBuilder, Transaction } from "@codemirror/state";
export {
  EditorView, keymap, lineNumbers, gutter, GutterMarker, Decoration, ViewPlugin, WidgetType,
  highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, drawSelection, rectangularSelection,
  crosshairCursor, dropCursor,
} from "@codemirror/view";
export {
  syntaxHighlighting, indentOnInput, bracketMatching, foldGutter, foldKeymap, codeFolding, indentUnit,
  LanguageDescription,
} from "@codemirror/language";
export { tagHighlighter, tags } from "@lezer/highlight";
export { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
export { search, searchKeymap, highlightSelectionMatches, openSearchPanel, gotoLine } from "@codemirror/search";
export { MergeView, unifiedMergeView, goToNextChunk, goToPreviousChunk, getChunks } from "@codemirror/merge";
export { languages } from "@codemirror/language-data";
