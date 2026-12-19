"use strict";
/* Reading git's unified diffs in the browser (loaded before app.js; tests load it too). */

/** A diff's files, each with its lines: hunk headers, kept (ctx), removed (del) and added (add) lines. */
function parseDiff(text) {
  const files = []; let f = null, o = 0, n = 0, cut = "";
  const all = (text || "").split("\n");
  if (all[all.length - 1] === "") all.pop(); // the newline that ends the text, not a line
  for (const line of all) {
    if (line.startsWith("[… diff cortado")) { cut = line.slice(1, -1); continue; }
    if (line.startsWith("diff --git ")) { const m = line.match(/ b\/(.*)$/); f = { name: m ? m[1] : line.slice(11), lines: [], add: 0, del: 0 }; files.push(f); continue; }
    if (!f) continue;
    if (line.startsWith("deleted file")) { f.deleted = true; continue; }
    if (line.startsWith("new file")) { f.added = true; continue; }
    if (line.startsWith("rename from ")) { f.from = line.slice(12); continue; }
    if (/^(index |similarity|old mode|new mode|--- |\+\+\+ )/.test(line)) continue;
    if (line.startsWith("rename to ")) { f.name = line.slice(10); continue; }
    if (line.startsWith("Binary files")) { f.binary = true; continue; }
    if (line.startsWith("@@")) { const m = line.match(/-(\d+)(?:,\d+)? \+(\d+)/); o = m ? +m[1] : 0; n = m ? +m[2] : 0; f.lines.push({ t: "hunk", n, text: line.replace(/^@@[^@]*@@\s?/, "") }); continue; }
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) { f.lines.push({ t: "add", n: n++, text: line.slice(1) }); f.add++; }
    else if (line.startsWith("-")) { f.lines.push({ t: "del", n: o++, text: line.slice(1) }); f.del++; }
    else if (f.lines.length) { f.lines.push({ t: "ctx", n: n++, text: line.slice(1) }); o++; }
  }
  return { files, cut };
}

/**
 * The file before its changes, from the file now and its diff (git's unified diff of that one file):
 * the diff's removed lines go back in and its added lines come out. Null when they don't match.
 */
function textBeforePatch(now, patch) {
  const f = parseDiff(patch).files[0];
  if (!f || f.binary) return null;
  if (f.deleted) return f.lines.filter((x) => x.t === "del").map((x) => x.text).join("\n") + "\n";
  if (f.added) return "";
  const end = now.endsWith("\n");
  const lines = now.split("\n");
  if (end) lines.pop();
  const out = [];
  let pos = 1;
  const upTo = (n) => { while (pos < n && pos <= lines.length) out.push(lines[pos++ - 1]); };
  for (const x of f.lines) {
    if (x.t === "hunk") { upTo(x.n); continue; }
    if (x.t === "del") { out.push(x.text); continue; }
    upTo(x.n);
    if (lines[x.n - 1] !== x.text) return null; // the file moved on since the diff was read
    if (x.t === "ctx") out.push(x.text);
    pos = x.n + 1;
  }
  upTo(lines.length + 1);
  return out.join("\n") + (end ? "\n" : "");
}
