// Tema claro/oscuro y preferencias visuales compartidas entre mockups (recordadas en localStorage)
(function () {
  const root = document.documentElement;
  const get = k => { try { return localStorage.getItem("chinchero-" + k); } catch (e) { return null; } };
  const set = (k, v) => { try { localStorage.setItem("chinchero-" + k, v); } catch (e) {} };
  const media = window.matchMedia("(prefers-color-scheme: dark)");

  function applyTheme() {
    const pref = get("theme") || "system";
    root.dataset.theme = pref === "system" ? (media.matches ? "dark" : "light") : pref;
  }
  function applyPrefs() {
    const thread = get("thread");
    if (thread) root.style.setProperty("--thread", thread);
    root.dataset.notefont = get("notefont") || "hand";
  }
  applyTheme();
  applyPrefs();
  media.addEventListener("change", applyTheme);

  window.getPref = get;
  window.setPref = function (k, v) {
    set(k, v);
    applyTheme();
    applyPrefs();
  };
  window.toggleTheme = function () {
    setPref("theme", root.dataset.theme === "dark" ? "light" : "dark");
  };
  // Botones de tema (sin onclick en el HTML: la CSP no permite código inline)
  document.addEventListener("click", e => { if (e.target.closest("[data-theme-toggle]")) toggleTheme(); });
})();
