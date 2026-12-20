// ── Installed app ──
// The service worker (installable app, notices), notices on this device (Web Push) and
// signing in with a fingerprint or face (passkeys). Uses the helpers in app.js.

/** Opened from the phone's home screen (installed), not in a browser tab. */
const pwaStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pwaIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const passkeySupported = () => !!window.PublicKeyCredential && !!navigator.credentials;
const pwaMobile = () => pwaIOS() || /Android|Mobi/i.test(navigator.userAgent);

// ── installing the app ──
// Android (Chrome, Edge, Samsung) hands over an install prompt; the iPhone has none, so there
// the card shows the two taps of Safari's Share menu.
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  syncInstallItem();
  if (state.me) setTimeout(pwaOffer, 1200);
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  syncInstallItem();
  toast(_t("App instalado. Abra pelo ícone na tela de início."));
});
const canInstall = () => !pwaStandalone() && (!!installPrompt || pwaIOS());
function syncInstallItem() {
  const b = $("installBtn");
  if (b) b.hidden = !canInstall();
}
/** Installs the app (Android) or shows how (iPhone). */
async function installApp() {
  if (installPrompt) {
    const p = installPrompt;
    installPrompt = null;
    syncInstallItem();
    await p.prompt();
    return;
  }
  if (pwaIOS()) await iosInstallDialog();
}
function iosInstallDialog() {
  const d = h("dialog", { class: "dialog", "aria-labelledby": "installTitle" });
  const ipad = /iPad/.test(navigator.userAgent) || navigator.platform === "MacIntel";
  const step = (ic, text) => h("li", { class: "install-step" }, icon(ic), h("span", { text }));
  const ok = btn(_t("Entendi"), () => d.close(), { variant: "primary" });
  d.append(dialogHead(d, { title: ipad ? _t("Instalar o app no iPad") : _t("Instalar o app no iPhone"), id: "installTitle" }).head,
    h("div", { class: "dialog-body" }, h("ol", { class: "install-steps" },
      step("share", _t("Toque em Compartilhar.")),
      step("plus-square", _t("Na lista, toque em Adicionar à Tela de Início.")),
      step("smartphone", _t("Abra o Auto Pilot pelo ícone na tela de início.")))),
    h("div", { class: "dialog-actions" }, ok));
  document.body.append(d);
  return new Promise((resolve) => {
    d.addEventListener("close", () => { d.remove(); resolve(); }, { once: true });
    d.showModal(); ok.focus();
  });
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  // A tapped notice, when the window could not be sent there by the service worker itself.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "open" && typeof e.data.url === "string" && e.data.url.startsWith(location.origin)) location.href = e.data.url;
  });
}

// ── base64url ⇄ bytes (WebAuthn and push keys travel as base64url) ──
function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function bytesToB64u(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ── notices on this device ──
async function pushSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
/** Whether this device gets notices now. */
async function pushOn() {
  return pushSupported() && Notification.permission === "granted" && !!(await pushSubscription().catch(() => null));
}
async function enablePush() {
  if (!pushSupported()) {
    toast(pwaIOS() && !pwaStandalone() ? _t("No iPhone, instale o app primeiro: Compartilhar › Adicionar à Tela de Início.") : _t("Este navegador não recebe avisos."), "error");
    return false;
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") { toast(_t("O navegador bloqueou os avisos. Libere nas configurações do site."), "error"); return false; }
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await api("GET", "/api/push/key");
    const key = b64uToBytes(publicKey);
    let sub = await reg.pushManager.getSubscription();
    // A subscription made with another server key is replaced.
    if (sub && sub.options && sub.options.applicationServerKey && bytesToB64u(sub.options.applicationServerKey) !== publicKey) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api("POST", "/api/push/subscribe", { subscription: sub.toJSON(), lang: LANG });
    toast(_t("Avisos ligados neste aparelho."));
    return true;
  } catch (e) { fail(e); return false; }
}
async function disablePush() {
  try {
    const sub = await pushSubscription();
    if (sub) { await api("POST", "/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
    toast(_t("Avisos desligados neste aparelho."));
  } catch (e) { fail(e); }
}
async function syncPushItem() {
  const b = $("pushBtn");
  if (!b) return;
  b.hidden = !(pushSupported() || pwaIOS());
  if (b.hidden) return;
  const on = await pushOn();
  b.setAttribute("aria-checked", String(on));
  b.querySelector("use").setAttribute("href", `/icons.svg#i-${on ? "bell" : "bell-off"}`);
}

// ── passkeys ──
function creationOptions(o) {
  if (PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(o);
  return { ...o, challenge: b64uToBytes(o.challenge), user: { ...o.user, id: b64uToBytes(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })) };
}
function requestOptions(o) {
  if (PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(o);
  return { ...o, challenge: b64uToBytes(o.challenge), allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })) };
}
function credentialJSON(c) {
  if (typeof c.toJSON === "function") { try { return c.toJSON(); } catch { /* older browsers: by hand below */ } }
  const r = c.response, out = { id: c.id, rawId: bytesToB64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || undefined,
    clientExtensionResults: c.getClientExtensionResults ? c.getClientExtensionResults() : {}, response: { clientDataJSON: bytesToB64u(r.clientDataJSON) } };
  if (r.attestationObject) Object.assign(out.response, { attestationObject: bytesToB64u(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] });
  else Object.assign(out.response, { authenticatorData: bytesToB64u(r.authenticatorData), signature: bytesToB64u(r.signature), userHandle: r.userHandle ? bytesToB64u(r.userHandle) : undefined });
  return out;
}
/** The person gave up at the device's prompt (or it timed out): nothing to say. */
const passkeyCancelled = (e) => e && (e.name === "NotAllowedError" || e.name === "AbortError");

/** Registers this device's fingerprint (or face, or PIN) for signing in. */
async function addPasskey() {
  try {
    const o = await api("POST", "/api/me/passkeys/options", {});
    const cred = await navigator.credentials.create({ publicKey: creationOptions(o) });
    await api("POST", "/api/me/passkeys", { response: credentialJSON(cred) });
    if (state.me) state.me.passkeys = (state.me.passkeys || 0) + 1;
    toast(_t("Digital cadastrada. No próximo login, toque em Entrar com digital."));
    return true;
  } catch (e) {
    if (passkeyCancelled(e)) return false;
    if (e && e.name === "InvalidStateError") toast(_t("Este aparelho já está cadastrado."), "error");
    else fail(e);
    return false;
  }
}

/** Signs in with a passkey of this device; true when the session started. */
async function passkeyLogin(button) {
  if (button) { button.setAttribute("aria-busy", "true"); button.disabled = true; }
  try {
    const o = await api("POST", "/api/auth/passkey/options", {});
    const cred = await navigator.credentials.get({ publicKey: requestOptions(o) });
    await api("POST", "/api/auth/passkey", { response: credentialJSON(cred) });
    return true;
  } catch (e) {
    if (!passkeyCancelled(e)) fail(e);
    return false;
  } finally { if (button) { button.removeAttribute("aria-busy"); button.disabled = false; } }
}

/** The person's passkeys: one per device, add this one, remove any. */
async function passkeysDialog() {
  let d = $("passkeysDialog");
  if (!d) { d = h("dialog", { class: "dialog", id: "passkeysDialog", "aria-labelledby": "passkeysTitle" }); document.body.append(d); }
  const { head } = dialogHead(d, { title: _t("Login com digital"), id: "passkeysTitle" });
  const list = h("div", { class: "stack-sm" });
  const add = btn(_t("Cadastrar neste aparelho"), async () => { add.disabled = true; if (await addPasskey()) await draw(); add.disabled = false; }, { variant: "primary", ic: "fingerprint" });
  async function draw() {
    let rows;
    try { rows = (await api("GET", "/api/me/passkeys")).passkeys; } catch (e) { fail(e); return; }
    if (state.me) state.me.passkeys = rows.length;
    list.replaceChildren(...(rows.length ? rows.map((p) => h("div", { class: "row passkey-row" }, icon("fingerprint"),
      h("div", { class: "grow" }, h("strong", { text: p.name }),
        h("div", { class: "xs muted", text: p.lastUsedAt ? _t("Usada em {0}", fmtDate(p.lastUsedAt)) : _t("Cadastrada em {0}", fmtDate(p.createdAt)) })),
      btn("", async (e) => {
        const b = e.currentTarget;
        if (await act(b, () => api("DELETE", `/api/me/passkeys/${encodeURIComponent(p.id)}`), _t("Digital removida."))) draw();
      }, { variant: "ghost", ic: "trash", title: _t("Remover"), ariaLabel: _t("Remover {0}", p.name) })))
      : [h("p", { class: "muted", text: _t("Nenhuma digital cadastrada.") })]));
  }
  d.replaceChildren(head, h("div", { class: "dialog-body stack" }, list), h("div", { class: "dialog-actions" }, btn(_t("Fechar"), () => d.close()), add));
  d.showModal();
  await draw();
}

/** A one-question card: "Agora não" or the action. Resolves true when the person accepts. */
function offerDialog({ ic, title, text, ok }) {
  const d = h("dialog", { class: "dialog", "aria-labelledby": "offerTitle" });
  const yes = btn(ok, () => { d.returnValue = "ok"; d.close(); }, { variant: "primary", ic });
  d.append(dialogHead(d, { title, id: "offerTitle" }).head,
    h("div", { class: "dialog-body" }, h("p", { class: "muted", text })),
    h("div", { class: "dialog-actions" }, btn(_t("Agora não"), () => d.close()), yes));
  document.body.append(d);
  return new Promise((resolve) => {
    d.addEventListener("close", () => { resolve(d.returnValue === "ok"); d.remove(); }, { once: true });
    d.showModal(); yes.focus();
  });
}

/**
 * On the phone's browser, the app offers once to be installed. The installed app asks once for
 * what makes it useful on the phone: notices, then the fingerprint.
 * Never on top of another card (welcome, a decision): it waits for the next opening.
 */
let offering = false;
async function pwaOffer() {
  if (offering || !state.me || document.querySelector("dialog[open]")) return;
  offering = true;
  try { await (pwaStandalone() ? installedOffers() : installOffer()); } finally { offering = false; }
}
const asked = (k) => localStorage.getItem(`autopilot.asked.${k}`);
const mark = (k) => { try { localStorage.setItem(`autopilot.asked.${k}`, new Date().toISOString()); } catch {} };
async function installOffer() {
  if (!pwaMobile() || !canInstall() || asked("install")) return;
  mark("install");
  if (installPrompt) {
    if (await offerDialog({ ic: "smartphone", title: _t("Instalar o app neste celular?"), text: _t("Abre direto da tela de início e avisa quando algo precisar de você."), ok: _t("Instalar") })) await installApp();
  } else await iosInstallDialog();
}
async function installedOffers() {
  if (pushSupported() && Notification.permission === "default" && !asked("push")) {
    mark("push");
    if (await offerDialog({ ic: "bell", title: _t("Receber avisos neste celular?"), text: _t("Avisamos quando uma decisão, pergunta ou autorização precisar de você."), ok: _t("Ativar avisos") })) {
      await enablePush(); syncPushItem();
    }
  }
  if (state.me.auth !== "none" && passkeySupported() && !state.me.passkeys && !asked("passkey") && !document.querySelector("dialog[open]")) {
    const can = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
    if (!can) return;
    mark("passkey");
    if (await offerDialog({ ic: "fingerprint", title: _t("Entrar com a digital?"), text: _t("Nas próximas vezes, você entra neste celular só com a digital ou o rosto."), ok: _t("Cadastrar a digital") })) await addPasskey();
  }
}

/** After sign-in: the account menu's items and, in the installed app, the offers. */
function pwaStart() {
  const pk = $("passkeyBtn");
  if (pk) pk.hidden = !passkeySupported() || state.me.auth === "none";
  syncPushItem();
  syncInstallItem();
  setTimeout(pwaOffer, 1200);
}

$("pushBtn").addEventListener("click", async () => {
  closeUserMenu(false);
  if (await pushOn()) await disablePush(); else await enablePush();
  syncPushItem();
});
$("installBtn").addEventListener("click", () => { closeUserMenu(false); installApp(); });
$("passkeyBtn").addEventListener("click", () => { closeUserMenu(false); passkeysDialog(); });
