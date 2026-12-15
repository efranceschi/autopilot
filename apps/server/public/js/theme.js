// Applies the theme the person picked before the first paint (no flash). "auto" follows the system.
(function () {
  try {
    var t = localStorage.getItem("autopilot.theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
    if (localStorage.getItem("autopilot.nav") === "collapsed" || localStorage.getItem("autopilot.nav") === "expanded") document.documentElement.dataset.nav = localStorage.getItem("autopilot.nav");
  } catch (e) { /* storage blocked: keep the defaults */ }
})();
