/**
 * The mockup as one page a browser opens. Its screens were written by the model, so the page is
 * sealed: it has no origin of its own (the sandbox), loads nothing from anywhere, and the only
 * script that runs is the one below, which shows the screen named in the address (#id) and tells
 * the page around it which one that is.
 */
import { createHash } from "node:crypto";
import type { MockupPages } from "@auto-pilot/protocol";

const SCRIPT = `
const { screens } = JSON.parse(document.getElementById("mockup").textContent);
const box = document.getElementById("screen");
const show = () => {
  const s = screens.find((x) => x.id === location.hash.slice(1)) || screens[0];
  box.innerHTML = s.html;
  document.title = s.title;
  scrollTo(0, 0);
  if (parent === window) document.getElementById("draft").hidden = false;
  else parent.postMessage({ mockupScreen: s.id }, "*");
};
addEventListener("hashchange", show);
addEventListener("submit", (e) => e.preventDefault(), true);
addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a, area");
  if (!a) return;
  e.preventDefault();
  const to = (a.getAttribute("href") || "").replace(/^#/, "");
  if (screens.some((x) => x.id === to)) location.hash = to;
});
show();
`;

/** Text that sits inside a <script> or <style> element without being able to end it. */
const inElement = (text: string) => text.replace(/<(?=[/!])/g, "\\3c ");

/** On its own, the page says it is a prototype: whoever is handed the phone does not see the page around it. */
export function mockupPage(pages: MockupPages, language = "en") {
  const draft = language.startsWith("pt") ? "Protótipo" : "Prototype";
  const hash = createHash("sha256").update(SCRIPT).digest("base64");
  const data = JSON.stringify({ screens: pages.screens.map((s) => ({ ...s, html: withoutActive(s.html) })) }).replace(/</g, "\\u003c");
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title></title>
<style>body { margin: 0; font-family: system-ui, sans-serif; }
${inElement(pages.styles)}</style>
<style>#draft { all: initial; position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 2147483647; padding: 4px 12px; border-radius: 99px; background: #1f2433; color: #fff; font: 600 13px/1.5 system-ui, sans-serif; opacity: .85; pointer-events: none; } #draft[hidden] { display: none; }</style>
</head>
<body>
<div id="screen"></div>
<div id="draft" hidden>${draft}</div>
<script type="application/json" id="mockup">${data}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
  return {
    html,
    headers: {
      "content-security-policy": `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "private, no-cache",
    },
  };
}

/** The page's policy already stops these from doing anything; without them the screen is only what it shows. */
function withoutActive(html: string) {
  return html.replace(/<(script|iframe|object|embed)\b[\s\S]*?(<\/\1\s*>|$)/gi, "").replace(/<(meta|base|link)\b[^>]*>/gi, "");
}
