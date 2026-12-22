// Vista según la URL: ?group=<id> o ?view=recent|fav (por defecto, recientes)
const params = new URLSearchParams(location.search);
let view = params.get("view"), groupId = params.get("group");
if (groupId && !Store.group(groupId)) groupId = null;
if (!groupId && !view) view = "recent";

// (la vuelta al último tablero al abrir la app está en tableros-inicio.js, en el <head>)
sessionStorage.setItem("started", "1");
document.getElementById("sidebar").dataset.active = view || "group:" + groupId;
