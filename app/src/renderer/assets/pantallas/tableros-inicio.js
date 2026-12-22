// Al abrir la app, vuelve al último tablero (una vez por sesión, si está activado en Ajustes).
// Va en el <head>: así salta al editor antes de leer y dibujar el resto de esta pantalla.
if (!location.search && !sessionStorage.getItem("started")) {
  sessionStorage.setItem("started", "1");
  const last = getPref("lastBoardId");
  if (getPref("lastboard") !== "0" && last && Store.board(last)) location.replace("02-tablero.html?board=" + last);
}
