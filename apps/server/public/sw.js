"use strict";
/* Auto Pilot's service worker: makes the app installable, shows the notices sent by the server
 * (Web Push) and opens the right screen when one is tapped. Nothing is cached: the app needs the
 * server anyway, so without a connection a page says so instead of showing old data. */

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const pt = () => (self.navigator.language || "").toLowerCase().startsWith("pt");
const OFFLINE = () => `<!doctype html><html lang="${pt() ? "pt-BR" : "en"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#1E2638"><title>Auto Pilot</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px system-ui,sans-serif;background:#F6F7F9;color:#1E2638}
@media (prefers-color-scheme: dark){body{background:#151A26;color:#E6E8EE}}main{text-align:center;padding:24px}
button{margin-top:16px;font:inherit;padding:10px 20px;border-radius:8px;border:0;background:#5B47E0;color:#fff}</style></head>
<body><main><h1>${pt() ? "Sem conexão" : "No connection"}</h1><p>${pt() ? "Não foi possível falar com o servidor do Auto Pilot." : "Auto Pilot's server can't be reached."}</p>
<button onclick="location.reload()">${pt() ? "Tentar de novo" : "Try again"}</button></main></body></html>`;

// Pages only: without a connection, a page that says so (API calls and files go to the network as usual).
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE(), { headers: { "content-type": "text/html; charset=utf-8" } })));
});

self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { title: e.data ? e.data.text() : "" }; }
  const shown = self.registration.showNotification(m.title || "Auto Pilot", {
    body: m.body || "",
    tag: m.tag || undefined,
    renotify: !!m.tag,
    icon: "/brand/icon-192.png",
    badge: "/brand/badge-96.png",
    data: { url: m.url || "/" },
  });
  const badge = self.navigator.setAppBadge && typeof m.count === "number"
    ? (m.count > 0 ? self.navigator.setAppBadge(m.count) : self.navigator.clearAppBadge()).catch(() => {})
    : Promise.resolve();
  e.waitUntil(Promise.all([shown, badge]));
});

// A tap opens the screen of the notice: in an open window of the app, if there is one.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (win) {
      await win.focus();
      if ("navigate" in win) return win.navigate(url).catch(() => win.postMessage({ type: "open", url }));
      return win.postMessage({ type: "open", url });
    }
    return self.clients.openWindow(url);
  })());
});

// The browser renewed the subscription: tell the server the new one (the session cookie goes along).
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    const key = await fetch("/api/push/key", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null);
    if (!key || !key.publicKey) return;
    const sub = e.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key.publicKey });
    if (old) await fetch("/api/push/unsubscribe", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: old.endpoint }) }).catch(() => {});
    await fetch("/api/push/subscribe", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON(), lang: pt() ? "pt-BR" : "en" }) });
  })());
});
