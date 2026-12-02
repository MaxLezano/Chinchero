// Prueba de punta a punta de la app Electron real: primer inicio, crear tablero, guardar en disco, reabrir.
// Perfil y datos aislados en tests/out. Uso: node tests/e2e-app.js
const { spawnSync } = require("child_process");
const puppeteer = require("puppeteer-core");
const fs = require("fs");
const path = require("path");
const { unzipSync, zipSync, strToU8 } = require("fflate");

const APP = path.join(__dirname, "..");
const TMP = path.join(__dirname, "out", "app-profile");
const SHOTS = path.join(__dirname, "out", "app");
fs.rmSync(TMP, { recursive: true, force: true });
fs.rmSync(SHOTS, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });
const DATA = path.join(TMP, "data");
const EXPORT = path.join(TMP, "export");
const RESTORE = path.join(TMP, "restaurar.zip");
const IMPORT = path.join(TMP, "importar.chinchero");
fs.mkdirSync(EXPORT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = [];
const ok = (n, c, x = "") => log.push(`${c ? "PASS" : "FAIL"} ${n}${x ? " — " + x : ""}`);

// CHINCHERO_EXE prueba la app empaquetada (dist/win-unpacked/Chinchero.exe), con los fuses activados
const ELECTRON = process.env.CHINCHERO_EXE || path.join(APP, "node_modules/electron/dist/electron.exe");
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ELECTRON_RUN_AS_NODE")), CHINCHERO_USER_DATA: path.join(TMP, "user"), CHINCHERO_DATA_DIR: DATA, CHINCHERO_EXPORT_DIR: EXPORT, CHINCHERO_RESTORE_FILE: RESTORE, CHINCHERO_IMPORT_FILE: IMPORT, LOCALAPPDATA: path.join(TMP, "localappdata"),
  // Quitar Ollama borra sus modelos (~/.ollama) y el acceso del inicio de Windows: en las pruebas, carpetas propias
  USERPROFILE: path.join(TMP, "home"), APPDATA: path.join(TMP, "appdata") };

// Electron lanzado por las pruebas: se cierra al salir, aunque una prueba falle con una excepción
const { lanzar, cerrar } = require("./procesos");
// Las pruebas copian claves falsas al portapapeles del sistema: al salir se deja como estaba (o vacío si no era texto),
// si no, Chinchero de verdad ofrecería después «usar» la clave de prueba
const ps = (cmd, input) => spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8; " + cmd], { input, encoding: "utf8" });
const clipAntes = ps("Get-Clipboard -Raw").stdout?.replace(/\r?\n$/, "") || "";
process.on("exit", () => ps(clipAntes ? "[Console]::In.ReadToEnd() | Set-Clipboard" : "Add-Type -A System.Windows.Forms; [Windows.Forms.Clipboard]::Clear()", clipAntes));

async function launch() {
  const proc = lanzar(ELECTRON, [APP, "--remote-debugging-port=9333"], { env: ENV, stdio: "ignore" });
  let browser;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    try { browser = await puppeteer.connect({ browserURL: "http://127.0.0.1:9333", defaultViewport: null }); } catch (e) {}
  }
  let page;
  for (let i = 0; i < 20 && !page; i++) { page = (await browser.pages()).find(p => p.url().startsWith("chinchero:")); if (!page) await sleep(300); }
  page.on("pageerror", e => log.push("PAGEERROR " + e.message));
  page.on("console", m => { if (m.type() === "error") log.push("console.error " + m.text()); });
  return { proc, browser, page };
}

// Proveedor de IA simulado: imita las API de Ollama y de Gemini y guarda los pedidos para revisarlos
// La clave falsa se arma por partes para que los escáneres de secretos no la tomen por una real
const AI_KEY = ["AIza", "Prueba_0123456789abcdefghijklmnopqr"].join("");
const aiReqs = [], aiFake = { ollamaDown: false, zipSha: "" };
// Ollama falso para instalar: un .zip con un ollama.exe sin firma (la app debe negarse a usarlo)
const FAKE_ZIP = Buffer.from(require("fflate").zipSync({ "ollama.exe": new Uint8Array(300000).fill(77), "lib/ollama/ggml.dll": new Uint8Array(10) }));
const FAKE_ZIP_SHA = require("crypto").createHash("sha256").update(FAKE_ZIP).digest("hex");
function fakeAI() {
  const http = require("http");
  const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => {
      const r = { method: req.method, url: req.url, key: req.headers["x-goog-api-key"], body: body ? JSON.parse(body) : null };
      aiReqs.push(r);
      if (req.url.startsWith("/api/") && aiFake.ollamaDown) { res.destroy(); return; }
      if (req.url === "/api/tags") return send(res, 200, { models: [{ name: "llama-prueba" }] });
      // Descarga de un modelo: progreso por líneas JSON, como Ollama
      if (req.url === "/api/pull") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const total = 4000;
        [{ status: "pulling manifest" }, { status: "pulling abc", total, completed: 1000 }, { status: "pulling abc", total, completed: 4000 }, { status: "success" }]
          .forEach((m, i) => setTimeout(() => { res.write(JSON.stringify(m) + "\n"); if (i === 3) res.end(); }, 150 * i));
        return;
      }
      // Última versión de Ollama, como la API de GitHub, y su .zip
      if (req.url === "/ollama-release") return send(res, 200, { assets: [{ name: `ollama-windows-${process.arch === "arm64" ? "arm64" : "amd64"}.zip`,
        browser_download_url: `http://127.0.0.1:${srv.address().port}/ollama.zip`, size: FAKE_ZIP.length, digest: "sha256:" + aiFake.zipSha }] });
      if (req.url === "/ollama.zip") { res.writeHead(200, { "content-length": FAKE_ZIP.length }); return res.end(FAKE_ZIP); }
      if (req.url === "/api/chat") {
        // Respuesta envuelta en ```json como hacen algunos modelos pequeños, con una acción sobre un id que no existe
        const acciones = [
          { op: "crear", ref: "n1", tipo: "nota", texto: "Idea <b>uno</b>", color: "verde" },
          { op: "crear", ref: "l1", tipo: "lista", titulo: "Tareas IA", tareas: ["Primera", "Segunda"], cerca: "n1" },
          { op: "unir", a: "n1", b: "l1", etiqueta: "relación" },
          { op: "borrar", id: "no-existe" },
        ];
        return send(res, 200, { message: { role: "assistant", content: "```json\n" + JSON.stringify({ respuesta: "Creé una idea y una lista.", acciones }) + "\n```" } });
      }
      if (r.key !== AI_KEY) return send(res, 403, { error: { message: "API key not valid" } });
      if (req.url.startsWith("/v1beta/models?")) return send(res, 200, { models: [
        { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-prueba-pro", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
      ] });
      if (/^\/v1beta\/models\/[\w.-]+:generateContent$/.test(req.url)) {
        // El primero del modo automático está saturado: la app debe pasar sola al siguiente
        if (req.url.includes("flash-lite") || req.url.includes("saturado")) return send(res, 503, { error: { message: "high demand" } });
        if (r.body.contents.at(-1).parts[0].text.includes("Pedido: cupo")) return send(res, 429, { error: { message: "quota" } });
        return send(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify({ respuesta: "Hola desde Gemini", acciones: [] }) }] } }] });
      }
      send(res, 404, {});
    });
  });
  return new Promise(r => srv.listen(0, "127.0.0.1", () => r(srv)));
}

delete process.env.ELECTRON_RUN_AS_NODE;
(async () => {
  const aiSrv = await fakeAI();
  ENV.CHINCHERO_OLLAMA_URL = ENV.CHINCHERO_GEMINI_URL = `http://127.0.0.1:${aiSrv.address().port}`;
  ENV.CHINCHERO_OLLAMA_RELEASE_URL = ENV.CHINCHERO_OLLAMA_URL + "/ollama-release";
  // 1) Primer inicio → Bienvenida
  let { proc, browser, page } = await launch();
  // Espera (hasta 4 s) un toast con ese texto: leerlo una sola vez fallaba a veces si tardaba un poco más
  const toast = text => page.waitForFunction(t => [...document.querySelectorAll(".toast")].some(e => e.textContent.includes(t)), { timeout: 4000 }, text).then(() => true, () => false);
  await sleep(1200);
  ok("primer inicio abre la bienvenida", page.url().includes("00-bienvenida"), page.url());
  ok("API nativa disponible", await page.evaluate(() => !!window.chinchero && Store.native));
  await page.screenshot({ path: `${SHOTS}/a0-welcome.png` });
  for (let i = 0; i < 3; i++) { await page.click("#next"); await sleep(250); }
  await page.evaluate(() => { document.getElementById("wantTours").checked = false; });
  await Promise.all([page.waitForNavigation(), page.click("#next")]);
  await sleep(1500);
  ok("crea el tablero y abre el editor", page.url().includes("02-tablero.html?board="), page.url());

  // 2) Crear una nota y escribir → se guarda en disco
  await page.keyboard.press("n"); await page.mouse.click(700, 400); await sleep(300);
  await page.keyboard.type("Nota guardada en disco"); await page.mouse.click(1100, 650); await sleep(1000);
  const boardId = new URL(page.url()).searchParams.get("board");
  const file = path.join(DATA, "boards", boardId + ".json");
  const saved = fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("Nota guardada en disco");
  ok("la nota se guarda en boards/<id>.json", saved, file);
  const lib = JSON.parse(fs.readFileSync(path.join(DATA, "library.json"), "utf8"));
  ok("library.json tiene el tablero y el de ejemplo", lib.boards.length === 2, lib.boards.map(b => b.name).join(", "));

  // 3) Pegar una imagen del portapapeles → se copia a media/
  await page.evaluate(async () => {
    const c = document.createElement("canvas"); c.width = 120; c.height = 80;
    const g = c.getContext("2d"); g.fillStyle = "#e8590c"; g.fillRect(0, 0, 120, 80);
    const blob = await new Promise(r => c.toBlob(r, "image/png"));
    const dt = new DataTransfer(); dt.items.add(new File([blob], "captura.png", { type: "image/png" }));
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  });
  await sleep(1500);
  const media = fs.existsSync(path.join(DATA, "media")) ? fs.readdirSync(path.join(DATA, "media")) : [];
  ok("imagen pegada se copia a media/", media.length === 1, media.join(","));
  const src = await page.evaluate(() => document.querySelector(".t-photo img")?.getAttribute("src"));
  ok("la foto usa la copia persistente", /^chinchero-media:/.test(src || ""), src);
  ok("la imagen persistente carga", await page.evaluate(() => { const i = document.querySelector(".t-photo img"); return i && i.complete && i.naturalWidth === 120; }));
  await page.screenshot({ path: `${SHOTS}/a1-editor.png` });

  // 3a) Copiar la foto deja en el portapapeles de Windows la imagen (y no el código de Chinchero), para pegarla en otras apps
  const clipFmt = () => ps("Add-Type -A System.Windows.Forms; '' + [Windows.Forms.Clipboard]::ContainsImage() + ' ' + [Windows.Forms.Clipboard]::ContainsText()").stdout.trim();
  await page.bringToFront();
  const fotoBox = await page.evaluate(() => { const r = document.querySelector(".t-photo").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.click(fotoBox.x, fotoBox.y); await sleep(200);
  await page.keyboard.down("Control"); await page.keyboard.press("c"); await page.keyboard.up("Control");
  await sleep(800);
  ok("copiar una foto deja solo la imagen en el portapapeles", clipFmt() === "True False", clipFmt());
  await page.evaluate(() => Store.desktop("copyPng", new Uint8Array(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==").split("").map(c => c.charCodeAt(0)))));
  await sleep(300);
  ok("copiar el tablero como imagen llega al portapapeles", clipFmt().startsWith("True"), clipFmt());
  await page.keyboard.press("Escape");

  // 3b) Exportar la hoja entera en alta resolución, aunque no entre en pantalla
  for (let i = 0; i < 6; i++) await page.click("#zoomOut");
  for (const [x, y, t] of [[260, 200, "Arriba a la izquierda"], [1000, 560, "Abajo a la derecha"]]) {
    await page.keyboard.press("n"); await page.mouse.click(x, y); await sleep(250);
    await page.keyboard.type(t); await page.keyboard.press("Escape"); await sleep(200);
  }
  await page.click("#zoomLabel"); await sleep(300);
  const menuItem = async label => {
    await page.click("#exportBtn"); await sleep(200);
    await page.evaluate(l => [...document.querySelectorAll(".menu button")].find(b => b.textContent.includes(l)).click(), label);
  };
  const waitFile = async ext => { for (let i = 0; i < 60; i++) { const f = fs.readdirSync(EXPORT).find(n => n.endsWith(ext)); if (f) { await sleep(300); return path.join(EXPORT, f); } await sleep(250); } };
  await menuItem("Exportar hoja como imagen PNG");
  const pngFile = await waitFile(".png");
  const ihdr = pngFile && fs.readFileSync(pngFile);
  const pw = ihdr ? ihdr.readUInt32BE(16) : 0, ph = ihdr ? ihdr.readUInt32BE(20) : 0;
  const vw = await page.evaluate(() => document.getElementById("viewport").clientWidth * devicePixelRatio);
  ok("PNG de la hoja entera a 2x (más grande que la pantalla)", pw > vw * 2, `${pw}×${ph}, lienzo ${vw}px`);
  // Cada mosaico se captura con su parte de la hoja aunque la ventana que tapa el lienzo esté encima:
  // la nota de arriba a la izquierda y la de abajo a la derecha salen en su cuarto del PNG
  const notas = ihdr ? await page.evaluate(async b64 => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: "image/png" }));
    const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext("2d");
    g.drawImage(bmp, 0, 0);
    const amarillo = (x, y, w, h) => { const d = g.getImageData(x, y, w, h).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 230 && d[i + 1] > 200 && d[i + 2] < 140) n++; return n; };
    const W = bmp.width, H = bmp.height;
    return [amarillo(0, 0, W / 2, H / 2), amarillo(W / 2, H / 2, W / 2, H / 2)];
  }, ihdr.toString("base64")) : [0, 0];
  ok("el PNG tiene la nota de cada esquina (los mosaicos no se repiten)", notas[0] > 5000 && notas[1] > 5000, notas.join(" / "));
  ok("la interfaz vuelve a la normalidad tras exportar", await page.evaluate(() => !document.body.classList.contains("exporting")));
  await page.click("#addSheet"); await sleep(400);
  await page.keyboard.press("Enter"); await sleep(200); // la hoja nueva empieza renombrándose
  await page.keyboard.press("n"); await page.mouse.click(700, 400); await sleep(250);
  await page.keyboard.type("Segunda hoja"); await page.keyboard.press("Escape"); await sleep(200);
  await menuItem("Exportar todas las hojas como PDF");
  const pdfFile = await waitFile(".pdf");
  const pdf = pdfFile ? fs.readFileSync(pdfFile, "latin1") : "";
  const boxes = [...pdf.matchAll(/\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)/g)].map(m => `${Math.round(m[1])}×${Math.round(m[2])}`);
  ok("PDF con una página por hoja, cada una de su tamaño", boxes.length === 2 && boxes[0] !== boxes[1], boxes.join(", "));
  ok("vuelve a la hoja en la que estaba", await page.evaluate(() => document.querySelector(".sheet.active")?.textContent.includes("Hoja 2")));
  await page.click('.sheet[data-i="0"]'); await sleep(800);

  // 4) Volver a Tableros: tarjetas reales con miniatura
  await Promise.all([page.waitForNavigation(), page.click(".back")]);
  await sleep(800);
  const nCards = await page.$$eval("#grid > a.card", c => c.length); ok("la pantalla de tableros lista 2 tarjetas", nCards === 2, "tarjetas=" + nCards);
  await page.screenshot({ path: `${SHOTS}/a2-boards.png` });

  // 5) Cerrar y reabrir: vuelve al último tablero con el contenido
  await browser.disconnect(); await cerrar(proc);
  ({ proc, browser, page } = await launch());
  await sleep(1800);
  const beforeFetch = log.length; // los 404 de esta prueba son esperados
  ok("chinchero://app solo sirve archivos de las pantallas", await page.evaluate(async () => {
    const st = async u => { try { return (await fetch(u)).status; } catch { return 0; } };
    return [await st("chinchero://app/assets/theme.css"), await st("chinchero://app/%2e%2e/main/main.js"), await st("chinchero://app/..%2fmain%2fmain.js")];
  }).then(r => r[0] === 200 && r[1] === 404 && r[2] === 404));
  for (let i = log.length - 1; i >= beforeFetch; i--) if (log[i].includes("404 (Not Found)")) log.splice(i, 1);
  ok("al reabrir vuelve al último tablero", page.url().includes("02-tablero.html?board=" + boardId), page.url());
  ok("el contenido persiste tras reiniciar", await page.evaluate(() => document.body.innerText.includes("Nota guardada en disco")));
  await page.screenshot({ path: `${SHOTS}/a3-reopen.png` });

  // 6) Papelera: eliminar el tablero de ejemplo y restaurarlo
  await page.goto(page.url().replace(/02-tablero\.html.*/, "01-tableros.html?view=recent"));
  await sleep(800);
  await page.evaluate(() => { const ex = Store.library().boards.find(b => b.name.startsWith("Ejemplo")); Store.trashBoard(ex.id); });
  await page.goto(page.url().replace(/01-tableros\.html.*/, "04-papelera.html")); await sleep(700);
  ok("la papelera muestra el tablero eliminado", (await page.$$eval("#list .row", r => r.length)) === 1);
  await page.screenshot({ path: `${SHOTS}/a4-trash.png` });

  // 7) Copias de seguridad: automática al abrir, recuperación de un archivo dañado, copia .zip y restaurar
  const autos = fs.readdirSync(path.join(DATA, "backups")).filter(n => /^auto-.*\.zip$/.test(n));
  const autoZip = autos[0] ? Object.keys(unzipSync(fs.readFileSync(path.join(DATA, "backups", autos[0])))) : [];
  ok("al abrir se guarda una copia automática solo con los JSON", autos.length === 1 && autoZip.includes("library.json") && autoZip.includes(`boards/${boardId}.json`) && !autoZip.some(n => n.startsWith("media/")), autos.join(",") + " → " + autoZip.join(","));

  fs.writeFileSync(file, "{ esto no es JSON");
  // Se anotan los avisos desde que abre la página: el de recuperación dura 4 s y con la PC cargada podía irse antes de mirarlo
  await page.evaluateOnNewDocument(() => { window.__toasts = []; new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => n.classList?.contains("toast") && window.__toasts.push(n.textContent)))).observe(document, { childList: true, subtree: true }); });
  await page.goto(page.url().replace(/04-papelera\.html.*/, "02-tablero.html?board=" + boardId)); await sleep(1200);
  ok("un tablero dañado se recupera de la copia automática", await page.evaluate(() => document.body.innerText.includes("Nota guardada en disco")));
  ok("avisa que lo recuperó", await page.waitForFunction(() => window.__toasts.some(t => t.includes("lo recuperamos")), { timeout: 4000 }).then(() => true, () => false), await page.evaluate(() => window.__toasts.join(" | ")));
  ok("el archivo dañado queda apartado", fs.readdirSync(path.join(DATA, "boards")).some(n => n.includes(".corrupto-")));

  // Liberar espacio: un archivo sin usar y su miniatura se borran; lo que usa un tablero o una copia de backups/ se conserva
  const MEDIA = path.join(DATA, "media"), inUse = fs.readdirSync(MEDIA).filter(n => n !== "thumbs");
  fs.mkdirSync(path.join(MEDIA, "thumbs"), { recursive: true });
  fs.writeFileSync(path.join(MEDIA, "sinusar0001.png"), Buffer.alloc(300 * 1024, 1));
  fs.writeFileSync(path.join(MEDIA, "thumbs", "sinusar0001.jpg"), Buffer.alloc(1024, 1));
  fs.writeFileSync(path.join(MEDIA, "encopia0001.pdf"), Buffer.alloc(1024, 1));
  fs.writeFileSync(path.join(DATA, "backups", "prueba-copia.zip"), zipSync({ "boards/viejo.json": strToU8(JSON.stringify({ sheets: [{ items: [{ type: "file", src: "chinchero-media://media/encopia0001.pdf" }] }] })) }));
  await page.goto(page.url().replace(/02-tablero\.html.*/, "03-ajustes.html")); await sleep(800);
  await page.evaluate(() => document.getElementById("datos").scrollIntoView());
  await page.screenshot({ path: `${SHOTS}/a5-datos.png` });
  ok("«Liberar espacio» cuenta solo lo que no se usa", await page.evaluate(() => /^1 imagen o archivo que ningún tablero usa \(301 KB\)/.test(document.getElementById("unused").textContent) && !document.getElementById("cleanBtn").disabled),
    await page.evaluate(() => document.getElementById("unused").textContent));
  page.once("dialog", d => d.accept());
  await page.evaluate(() => document.getElementById("cleanBtn").click()); await sleep(800);
  const left = fs.readdirSync(MEDIA);
  ok("«Liberar espacio» borra el archivo sin usar y su miniatura", !left.includes("sinusar0001.png") && !fs.existsSync(path.join(MEDIA, "thumbs", "sinusar0001.jpg")) && await toast("Espacio liberado: 301 KB"), left.join(","));
  ok("«Liberar espacio» conserva lo que usan los tableros y las copias", inUse.length > 0 && inUse.every(n => left.includes(n)) && left.includes("encopia0001.pdf") && await page.evaluate(() => document.getElementById("cleanBtn").disabled && document.getElementById("unused").textContent.startsWith("No hay nada que borrar")));
  fs.rmSync(path.join(DATA, "backups", "prueba-copia.zip"));
  await page.evaluate(() => document.getElementById("backupBtn").click());
  const zipFile = await waitFile(".zip");
  const zipped = zipFile ? Object.keys(unzipSync(fs.readFileSync(zipFile))) : [];
  ok("«Hacer copia» guarda un solo .zip con tableros e imágenes", zipped.includes("library.json") && zipped.includes(`boards/${boardId}.json`) && zipped.some(n => n.startsWith("media/")) && !zipped.some(n => n.startsWith("backups/")), zipped.join(","));

  fs.copyFileSync(zipFile, RESTORE);
  await page.evaluate(() => { Store.library().boards.slice().forEach(b => Store.trashBoard(b.id)); });
  page.once("dialog", d => d.accept());
  await Promise.all([page.waitForNavigation(), page.evaluate(() => document.getElementById("restoreBtn").click())]);
  await sleep(900);
  ok("restaurar vuelve a los tableros de la copia", (await page.$$eval("#grid > a.card", c => c.length)) === 1);
  ok("avisa que restauró", await toast("Copia restaurada"));
  ok("antes de restaurar guarda el estado actual", fs.readdirSync(path.join(DATA, "backups")).some(n => n.startsWith("antes-de-restaurar-")));
  await page.screenshot({ path: `${SHOTS}/a5-restored.png` });

  fs.writeFileSync(RESTORE, "no es un zip");
  await page.goto(page.url().replace(/01-tableros\.html.*/, "03-ajustes.html")); await sleep(800);
  page.once("dialog", d => d.accept());
  await page.evaluate(() => document.getElementById("restoreBtn").click()); await sleep(600);
  ok("un archivo que no es copia se rechaza sin tocar nada", await toast("No se pudo restaurar") && fs.existsSync(file));

  // 8) Compartir un tablero: exportar a .chinchero e importarlo (botón, archivo dañado, contenido peligroso, doble clic)
  await page.goto(page.url().replace(/03-ajustes\.html.*/, "01-tableros.html?view=recent")); await sleep(800);
  await page.click(`#grid > a.card[data-id="${boardId}"]`, { button: "right" }); await sleep(200);
  await page.evaluate(() => [...document.querySelectorAll(".menu button")].find(b => b.textContent.includes("Exportar tablero")).click());
  const shareFile = await waitFile(".chinchero");
  const shared = shareFile ? unzipSync(fs.readFileSync(shareFile)) : {};
  const sharedPkg = shared["tablero.json"] ? JSON.parse(Buffer.from(shared["tablero.json"]).toString("utf8")) : {};
  const sharedMedia = Object.keys(shared).filter(n => n.startsWith("media/"));
  ok("«Exportar tablero…» guarda un .chinchero con el tablero y sus imágenes", sharedPkg.formato === "chinchero-tablero" && sharedMedia.length > 0 && !shared["library.json"], Object.keys(shared).join(","));

  fs.rmSync(path.join(DATA, "media"), { recursive: true, force: true });
  fs.copyFileSync(shareFile, IMPORT);
  await page.click("#importBtn"); await sleep(1000);
  const libImp = JSON.parse(fs.readFileSync(path.join(DATA, "library.json"), "utf8"));
  const imported = libImp.boards.find(b => b.id !== boardId);
  ok("«Importar tablero» crea un tablero nuevo con otro id", libImp.boards.length === 2 && imported?.name === sharedPkg.board.name && fs.existsSync(path.join(DATA, "boards", imported.id + ".json")), libImp.boards.map(b => b.id).join(","));
  ok("avisa que lo importó y ofrece abrirlo", await toast("importadoAbrir"));
  ok("las imágenes del tablero importado se copian a media/", fs.existsSync(path.join(DATA, "media")) && fs.readdirSync(path.join(DATA, "media")).length === sharedMedia.length);
  await page.screenshot({ path: `${SHOTS}/a6-imported.png` });
  await Promise.all([page.waitForNavigation(), page.evaluate(() => document.querySelector(".toast button").click())]);
  await sleep(1200);
  ok("el tablero importado abre con su contenido e imagen", await page.evaluate(() => document.body.innerText.includes("Nota guardada en disco") && [...document.querySelectorAll(".t-photo img")].some(i => i.complete && i.naturalWidth === 120)));

  fs.writeFileSync(IMPORT, "no es un tablero");
  await page.goto(page.url().replace(/02-tablero\.html.*/, "01-tableros.html?view=recent")); await sleep(800);
  await page.click("#importBtn"); await sleep(600);
  ok("un archivo que no es un tablero se rechaza", await toast("No se pudo importar") && JSON.parse(fs.readFileSync(path.join(DATA, "library.json"), "utf8")).boards.length === 2);

  const evil = '<img src=x onerror="window.__xss=1">';
  const evilDoc = { name: "Ajeno", active: 0, sheets: [{ name: `Hoja${evil}`, color: "yellow", threads: [], items: [
    { id: `n1${evil}`, type: "note", x: 100, y: 100, w: 180, h: 170, rot: 0, z: 1, color: "yellow", fs: "m", fix: "pin", pin: { x: .5, y: .04, color: `red">${evil}` }, text: `<b onclick="x()">Hola</b>${evil}<script>window.__xss=1</script>` },
    { id: "s1", type: "stamp", x: 400, y: 100, rot: 0, z: 2, s: 1, text: "SELLO", color: `red">${evil}` },
  ] }] };
  fs.writeFileSync(IMPORT, zipSync({ "tablero.json": strToU8(JSON.stringify({ formato: "chinchero-tablero", version: 1, board: { name: `Ajeno${evil}` }, doc: evilDoc })) }));
  // Los atributos on… se renombran antes de analizar el texto con formato: Chromium ni siquiera avisa de la CSP
  const beforeEvil = log.length;
  await page.click("#importBtn"); await sleep(800);
  ok("importar un tablero con atributos on… no da avisos de CSP", !log.slice(beforeEvil).some(l => l.includes("Content Security Policy")));
  const evilId = JSON.parse(fs.readFileSync(path.join(DATA, "library.json"), "utf8")).boards.find(b => b.name.startsWith("Ajeno"))?.id;
  await page.goto(page.url().replace(/01-tableros\.html.*/, "02-tablero.html?board=" + evilId)); await sleep(1200);
  ok("un tablero importado no puede ejecutar código", await page.evaluate(() => !window.__xss && document.querySelector(".t-note .txt")?.innerHTML === "<b>Hola</b>" && !document.querySelector("#items img")),
    await page.evaluate(() => document.querySelector(".t-note .txt")?.innerHTML));

  // El proceso principal rechaza argumentos que no son del tipo esperado
  const ipc = await page.evaluate(async () => {
    const rejects = async p => { try { await p; return false; } catch { return true; } };
    const c = window.chinchero;
    return {
      load: c.loadBoard("../library") === null,
      save: await rejects(c.saveBoard("../../fuera", { sheets: [] })),
      saveDoc: await rejects(c.saveBoard("bueno", "no es un documento")),
      lib: await rejects(c.saveLibrary(null)),
      del: await rejects(c.deleteBoard({ id: "x" })),
      choose: await rejects(c.chooseDataDir("C:\\")),
      ext: await rejects(c.openExternal(["https://x.com"])),
      media: await rejects(c.openMedia("file:///C:/Windows/notepad.exe")),
      rect: await rejects(c.capture({ x: 0, y: 0, width: -5, height: "a" })),
      cover: await rejects(c.coverWindow("sí")),
      png: await rejects(c.exportPng("no son bytes", "x")),
      pdf: await rejects(c.exportPdf([{ png: new Uint8Array(1), w: 1 }], "x")),
      imp: await rejects(c.importBoard("C:\\Windows\\win.ini")),
      aiProv: await rejects(c.ai.config({ provider: "otro" })),
      aiOn: await rejects(c.ai.config({ enabled: "sí" })),
      aiExtra: await rejects(c.ai.config({ url: "http://evil" })),
      aiKey: await rejects(c.ai.setKey(123)),
      aiModels: await rejects(c.ai.models("otro")),
      aiEmpty: await rejects(c.ai.chat({ messages: [], board: "{}" })),
      aiRole: await rejects(c.ai.chat({ messages: [{ role: "system", text: "x" }], board: "{}" })),
      lang: await rejects(c.setLang("fr")),
      langObj: await rejects(c.setLang({ lang: "en" })),
    };
  });
  ok("IPC: argumentos no válidos se rechazan", Object.values(ipc).every(Boolean), JSON.stringify(ipc));
  ok("IPC: el tablero sigue intacto tras los rechazos", fs.existsSync(path.join(DATA, "library.json")) && !fs.existsSync(path.join(TMP, "fuera.json")));

  // Idioma: al elegir inglés, el proceso principal lo guarda y sus mensajes (diálogos, errores) salen en inglés
  {
    const bad = path.join(TMP, "roto.chinchero");
    fs.writeFileSync(bad, "no es un zip");
    const errorIn = l => page.evaluate(async (l, f) => { I18n.set(l); await new Promise(r => setTimeout(r, 300)); return (await window.chinchero.importBoard(f)).error; }, l, bad);
    const en = await errorIn("en");
    const cfgLang = JSON.parse(fs.readFileSync(path.join(TMP, "user", "config.json"), "utf8")).lang;
    const es = await errorIn("es");
    ok("idioma: el proceso principal usa el idioma elegido y lo guarda", en === "the file isn't a Chinchero board" && cfgLang === "en" && es === "el archivo no es un tablero de Chinchero", JSON.stringify({ en, es, cfgLang }));
  }

  // 9) Asistente con IA (proveedor simulado): desactivado de fábrica, Ollama, Gemini con la clave del portapapeles
  await page.goto(page.url().replace(/02-tablero\.html.*/, "03-ajustes.html")); await sleep(800);
  ok("IA: desactivada de fábrica", await page.evaluate(() => !document.getElementById("aiOn").checked && !window.chinchero.ai.status().enabled && document.querySelector("#asistente [data-ai]").hidden));
  // Al activarla se elige Gemini (recomendado) y se abre la guía; al copiar la clave se guarda sola y se prueba
  // Sin foco, execCommand("copy") falla y queda la clave falsa de la corrida anterior: la guía la tomaría al abrirse
  const copy = async k => {
    for (let i = 0; i < 5; i++) {
      await page.bringToFront();
      if (await page.evaluate(k => { window.focus(); const t = document.createElement("textarea"); t.value = k; document.body.append(t); t.select(); const r = document.execCommand("copy"); t.remove(); return r; }, k)) return true;
      await sleep(200);
    }
    return false;
  };
  const copied = await copy("nada");
  await page.click("#aiOn + span");
  await page.waitForFunction(() => document.querySelectorAll(".gg-step").length === 5, { timeout: 4000 }).catch(() => {});
  const guide = await page.evaluate(() => ({ provider: window.chinchero.ai.status().provider, modal: !!document.querySelector(".gg-modal"), steps: document.querySelectorAll(".gg-step").length, done: document.querySelectorAll(".gg-step.done").length }));
  ok("IA: al activarla recomienda Gemini y abre la guía paso a paso", guide.provider === "gemini" && guide.modal && guide.steps === 5 && !guide.done, JSON.stringify({ copied, ...guide }));
  await page.screenshot({ path: `${SHOTS}/a8-guia-gemini.png` });
  await copy(AI_KEY);
  await page.waitForFunction(() => document.getElementById("ggStatus")?.textContent.includes("funciona"), { timeout: 8000 }).catch(() => {});
  ok("IA: la guía detecta la clave copiada, la guarda y la prueba", await page.evaluate(() => window.chinchero.ai.status().hasKey
    && document.querySelectorAll(".gg-step.done").length === 5 && document.getElementById("ggStatus").textContent.includes("Listo")), await page.evaluate(() => document.getElementById("ggStatus")?.textContent));
  ok("IA: la prueba llamó a Gemini con la clave", aiReqs.some(r => r.url.includes(":generateContent") && r.key === AI_KEY));
  await page.screenshot({ path: `${SHOTS}/a8-guia-lista.png` });
  await page.click(".gg-status [data-close]"); await sleep(300);
  ok("IA: la guía se cierra", await page.evaluate(() => !document.querySelector(".gg-modal")));

  // Ollama: modelos instalados, prueba, descarga de un modelo con progreso e instalador que no es el oficial
  await page.click('#aiProvider [data-v="ollama"]'); await sleep(1000);
  ok("IA: con Ollama encuentra sus modelos", await page.evaluate(() => document.getElementById("aiOllama").textContent.includes("1 modelo")
    && [...document.querySelectorAll("#aiModel option")].some(o => o.value === "llama-prueba")), await page.evaluate(() => document.getElementById("aiOllama").textContent));
  await page.click("#aiTest");
  await page.waitForFunction(() => document.getElementById("aiTestTxt").textContent.includes("funciona"), { timeout: 8000 }).catch(() => {});
  ok("IA: «Probar» confirma que Ollama responde", await page.evaluate(() => document.getElementById("aiTestTxt").textContent.includes("funciona")));
  await page.screenshot({ path: `${SHOTS}/a8-ajustes-ia.png` });
  await page.evaluate(() => { window.__prog = []; window.chinchero.ai.onProgress(p => window.__prog.push(p)); });
  const pulled = await page.evaluate(() => window.chinchero.ai.ollamaPull("llama-prueba"));
  const prog = await page.evaluate(() => window.__prog);
  ok("IA: descarga un modelo de Ollama con progreso", pulled.ok && prog.some(p => p.step === "pull" && p.done === 4000 && p.total === 4000)
    && aiReqs.some(r => r.url === "/api/pull" && r.body.model === "llama-prueba" && r.body.stream), JSON.stringify({ pulled, prog }));
  aiFake.ollamaDown = true;
  await page.reload(); await sleep(1500);
  ok("IA: sin Ollama ofrece instalarlo", await page.evaluate(() => { const b = document.getElementById("aiOllamaAct"); return !b.hidden && b.textContent.includes("Instalar") && !document.getElementById("aiOllamaGet").hidden; }));
  ok("IA: antes de instalar se elige el modelo (Qwen 3 recomendado) y no se ofrece quitar Ollama", await page.evaluate(() => {
    const pick = document.getElementById("aiOllamaPick"), on = pick.querySelector("input:checked");
    return !pick.hidden && on?.value === "qwen3:4b" && pick.querySelectorAll("label:not([hidden])").length === 2 && document.getElementById("aiOllamaDel").hidden;
  }));
  // Quitar Ollama: con una instalación simulada (sin desinstalador) borra su carpeta, sus modelos y el acceso del inicio
  const fakeOllama = [path.join(TMP, "localappdata", "Programs", "Ollama"), path.join(TMP, "home", ".ollama", "models"), path.join(TMP, "appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")];
  fakeOllama.forEach(d => fs.mkdirSync(d, { recursive: true }));
  fs.writeFileSync(path.join(fakeOllama[0], "ollama.exe"), ""); fs.writeFileSync(path.join(fakeOllama[2], "Ollama.lnk"), "");
  const removed = await page.evaluate(() => window.chinchero.ai.ollamaRemove());
  ok("IA: «Quitar Ollama» borra el programa, sus modelos y el acceso del inicio", removed.ok && !fs.existsSync(fakeOllama[0]) && !fs.existsSync(path.join(TMP, "home", ".ollama"))
    && !fs.existsSync(path.join(fakeOllama[2], "Ollama.lnk")), JSON.stringify(removed));
  ok("IA: la app deja la carpeta de datos para el desinstalador", fs.readFileSync(path.join(TMP, "user", "carpeta-de-datos.txt")).toString("utf16le") === DATA);
  // Instalar Ollama: primero con un .zip que no coincide con el SHA-256 publicado, después con uno que coincide
  // pero cuyo ollama.exe no tiene la firma de Ollama. En los dos casos no debe quedar nada.
  const tryInstall = async () => {
    await page.evaluate(() => { document.querySelectorAll(".toast").forEach(t => t.remove()); window.__prog = []; window.chinchero.ai.onProgress(p => window.__prog.push(p)); });
    await page.click("#aiOllamaAct");
    const toast = await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some(e => e.textContent.includes("versión oficial")), { timeout: 60000 }).then(() => true, () => false);
    await sleep(500);
    const prog = await page.evaluate(() => window.__prog);
    const clean = !fs.existsSync(path.join(require("os").tmpdir(), "Chinchero-Ollama.zip")) && !fs.existsSync(path.join(TMP, "localappdata", "Programs", "Ollama"))
      && !fs.existsSync(path.join(TMP, "localappdata", "Programs", "Ollama-nuevo"));
    await page.reload(); await sleep(1500);
    return { toast, prog, clean };
  };
  aiFake.zipSha = "0".repeat(64);
  const bad = await tryInstall();
  ok("IA: baja Ollama con progreso y no usa un .zip que no coincide con el oficial", bad.toast && bad.clean && bad.prog.some(p => p.step === "download" && p.total === FAKE_ZIP.length)
    && bad.prog.some(p => p.step === "verify") && !bad.prog.some(p => p.step === "install"), JSON.stringify(bad));
  aiFake.zipSha = FAKE_ZIP_SHA;
  const unsigned = await tryInstall();
  ok("IA: descomprime aparte y no instala un ollama.exe sin la firma de Ollama", unsigned.toast && unsigned.clean && unsigned.prog.some(p => p.step === "install"), JSON.stringify(unsigned));
  aiFake.ollamaDown = false;
  await page.goto(page.url().replace(/03-ajustes\.html.*/, "02-tablero.html?board=" + boardId)); await sleep(1200);
  const count = () => page.evaluate(() => ({ items: document.querySelectorAll("#items .item").length, threads: document.querySelectorAll("#threadLayer .th").length }));
  const before = await count();
  await page.click("#aiBtn"); await sleep(300);
  await page.type("#aiInput", "Dame ideas"); await page.keyboard.press("Enter");
  await page.waitForSelector(".ai-msg.assistant", { timeout: 8000 }).catch(() => {});
  await sleep(500);
  const after = await count();
  const chatReq = aiReqs.filter(r => r.url === "/api/chat").at(-1);
  ok("IA: Ollama recibe la hoja y el pedido", !!chatReq && chatReq.body.model === "llama-prueba" && chatReq.body.format?.required?.includes("acciones") && chatReq.body.messages[0].role === "system"
    && chatReq.body.messages.at(-1).content.includes("Pedido: Dame ideas") && chatReq.body.messages.at(-1).content.includes("Nota guardada en disco"));
  ok("IA: aplica las acciones (nota, lista e hilo) y avisa", after.items === before.items + 2 && after.threads === before.threads + 1
    && await page.evaluate(() => document.querySelector(".ai-msg.assistant").textContent.includes("3 cambios")), JSON.stringify({ before, after }));
  ok("IA: el texto del modelo no se interpreta como HTML", await page.evaluate(() => [...document.querySelectorAll(".t-note .txt")].some(e => e.innerHTML.includes("&lt;b&gt;uno"))));
  await page.screenshot({ path: `${SHOTS}/a9-asistente.png` });
  await (await page.$(".ai-input")).screenshot({ path: `${SHOTS}/a9-asistente-enviar.png` });
  ok("IA: el botón de enviar es redondo, está centrado en el campo y separado del texto", await page.evaluate(() => {
    const b = document.getElementById("aiSend"), s = getComputedStyle(b), r = b.getBoundingClientRect();
    const box = b.parentElement.getBoundingClientRect(), t = document.getElementById("aiInput").getBoundingClientRect();
    return s.borderRadius === "50%" && Math.abs((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2) < 1.5 && r.left - t.right >= 12;
  }));
  await page.click(".ai-did button"); await sleep(400);
  ok("IA: «Deshacer» quita todo lo que hizo de una vez", JSON.stringify(await count()) === JSON.stringify(before));

  // Gemini: la clave copiada se detecta, se guarda cifrada y nunca llega a la pantalla ni a la carpeta de datos
  await page.evaluate(() => { window.chinchero.ai.config({ provider: "gemini" }); return window.chinchero.ai.setKey(null); });
  await page.goto(page.url().replace(/02-tablero\.html.*/, "03-ajustes.html")); await sleep(1000);
  // Se copia desde la página (sin lanzar otros programas) y se vuelve a enfocar la ventana, como al volver del navegador
  await page.evaluate(k => { const t = document.createElement("textarea"); t.value = k; document.body.append(t); t.select(); document.execCommand("copy"); t.remove(); window.dispatchEvent(new Event("focus")); }, AI_KEY);
  await sleep(600);
  ok("IA: detecta la clave de Gemini copiada", await page.evaluate(k => !document.getElementById("aiFound").hidden && document.getElementById("aiFoundTxt").textContent.includes(k.slice(-4)), AI_KEY));
  await page.evaluate(() => document.getElementById("aiUseClip").click()); await sleep(1000);
  const aiSt = await page.evaluate(() => window.chinchero.ai.status());
  const cfgTxt = fs.readFileSync(path.join(TMP, "user", "config.json"), "utf8");
  const files = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(path.join(d, f.name)) : [path.join(d, f.name)]);
  const leaks = files(DATA).filter(f => fs.readFileSync(f).includes(AI_KEY));
  ok("IA: la clave se guarda cifrada y fuera de los tableros", aiSt.hasKey && aiSt.keyHint === "…" + AI_KEY.slice(-4) && !JSON.stringify(aiSt).includes(AI_KEY) && cfgTxt.includes("aiKey") && !cfgTxt.includes(AI_KEY) && !leaks.length, leaks.join(","));
  ok("IA: con clave guardada, «Obtener clave» y «Quitar» quedan apilados y centrados, cada uno del ancho de su texto", await page.evaluate(() => {
    const box = document.getElementById("aiKeyBtns"), [a, b] = [...box.querySelectorAll("button:not([hidden])")].map(e => e.getBoundingClientRect());
    const t = document.getElementById("aiDelKey"), r = document.createRange(); r.selectNodeContents(t); const tx = r.getBoundingClientRect(), bx = t.getBoundingClientRect();
    return box.classList.contains("stack") && b.top >= a.bottom && b.width < a.width && Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2) < 1.5
      && Math.abs((tx.left + tx.right) / 2 - (bx.left + bx.right) / 2) < 1.5;
  }));
  await (await page.$(".ai-keyrow")).screenshot({ path: `${SHOTS}/a10-clave-botones.png` });
  ok("IA: lista los modelos de Gemini que sirven para chatear", await page.evaluate(() => { const o = [...document.querySelectorAll("#aiModel option")].map(o => o.value); return o.includes("gemini-prueba-pro") && !o.includes("text-embedding-004"); }));
  // Otra clave copiada que el usuario no quiere: «Ahora no» y no se vuelve a ofrecer
  await copy("AQ.Otra_clave_0123456789-abcdefghijklmnopqrstuvwxyz");
  await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await sleep(600);
  const ofrecida = await page.evaluate(() => !document.getElementById("aiFound").hidden);
  await page.click("#aiSkipClip"); await sleep(300);
  await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await sleep(600);
  ok("IA: «Ahora no» descarta la clave copiada y no la vuelve a ofrecer", ofrecida && await page.evaluate(() => document.getElementById("aiFound").hidden));
  await page.goto(page.url().replace(/03-ajustes\.html.*/, "02-tablero.html?board=" + boardId)); await sleep(1200);
  await page.click("#aiBtn"); await sleep(300);
  ok("IA: con Gemini se avisa que el texto sale del equipo", await page.evaluate(() => document.getElementById("aiPrivacy").textContent.includes("Google")));
  await page.type("#aiInput", "Hola"); await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".ai-msg.assistant")].some(e => e.textContent.includes("Gemini")), { timeout: 8000 }).catch(() => {});
  const gReq = aiReqs.find(r => r.url.includes("gemini-flash-latest:generateContent"));
  ok("IA: Gemini responde con la clave guardada (y si un modelo está saturado prueba el siguiente)", !!gReq && aiReqs.some(r => r.url.includes("flash-lite-latest:generateContent")) && gReq.key === AI_KEY && gReq.body.generationConfig.responseMimeType === "application/json"
    && await page.evaluate(() => [...document.querySelectorAll(".ai-msg.assistant")].some(e => e.textContent.includes("Hola desde Gemini"))));
  await page.type("#aiInput", "cupo"); await page.keyboard.press("Enter");
  await page.waitForSelector(".ai-msg.error", { timeout: 8000 }).catch(() => {});
  ok("IA: sin cupo gratis se explica qué pasa", await page.evaluate(() => document.querySelector(".ai-msg.error")?.textContent.includes("cupo")));
  ok("IA: tras el primer mensaje se ocultan los pedidos rápidos y la bombilla los vuelve a mostrar", await page.evaluate(async () => {
    const c = document.getElementById("aiChips"), hid = c.hidden;
    document.getElementById("aiTips").click(); const vis = !c.hidden;
    document.getElementById("aiTips").click();
    return hid && vis && c.hidden;
  }));
  await page.evaluate(() => window.chinchero.ai.config({ model: "gemini-saturado" }));
  await page.reload(); await sleep(1200);
  await page.click("#aiBtn"); await sleep(800);
  ok("IA: la conversación se recuerda al volver a abrir el tablero", await page.evaluate(() => [...document.querySelectorAll(".ai-msg.user")].some(e => e.textContent === "Hola")
    && [...document.querySelectorAll(".ai-msg.assistant")].some(e => e.textContent.includes("Hola desde Gemini")) && document.getElementById("aiChips").hidden));
  ok("IA: el panel muestra el modelo elegido y la lista de modelos", await page.evaluate(() => { const p = document.getElementById("aiModelPick"); return p.value === "gemini-saturado" && [...p.options].some(o => o.value === "gemini-prueba-pro" && o.textContent.includes("sin cupo")); }));
  await page.screenshot({ path: `${SHOTS}/a9-asistente-historial.png` });
  await page.type("#aiInput", "Otra"); await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".ai-msg.assistant:last-child .ai-note"), { timeout: 8000 }).catch(() => {});
  ok("IA: si el modelo elegido está saturado contesta otro de respaldo y lo avisa", aiReqs.some(r => r.url.includes("gemini-saturado:generateContent"))
    && await page.evaluate(() => document.querySelector(".ai-msg.assistant:last-child .ai-note")?.textContent.includes("gemini-saturado")));
  await page.click("#aiNew"); await sleep(300);
  ok("IA: «Nueva conversación» borra la charla y vuelve a mostrar los pedidos rápidos", await page.evaluate(id => !document.querySelector(".ai-msg.user") && !document.getElementById("aiChips").hidden
    && !localStorage.getItem("chinchero-chat-" + id), boardId));
  await page.evaluate(() => window.chinchero.ai.config({ model: "" }));
  ok("IA: una clave con otro formato no se acepta", await page.evaluate(() => window.chinchero.ai.setKey("no-es-una-clave")) === false);
  ok("IA: acepta el formato nuevo de clave de AI Studio («AQ.…»)", await page.evaluate(() => window.chinchero.ai.setKey("AQ.Prueba_0123456789-abcdefghijklmnopqrstuvwxyz")) === true);
  aiSrv.close();

  fs.copyFileSync(shareFile, path.join(TMP, "doble-clic.chinchero"));
  lanzar(ELECTRON, [APP, path.join(TMP, "doble-clic.chinchero")], { env: ENV, stdio: "ignore" });
  let opened = null;
  for (let i = 0; i < 30 && !opened; i++) {
    await sleep(300);
    const id = new URL(page.url()).searchParams.get("board");
    if (id && ![boardId, imported?.id, evilId].includes(id)) opened = id;
  }
  await sleep(800);
  ok("abrir un .chinchero con doble clic (app abierta) lo importa y lo abre", !!opened && await page.evaluate(() => document.body.innerText.includes("Nota guardada en disco")), page.url());
  await page.screenshot({ path: `${SHOTS}/a7-doble-clic.png` });

  await browser.disconnect(); await cerrar(proc);
  fs.writeFileSync(path.join(SHOTS, "log.txt"), log.join("\n"));
  if (log.some(l => /^FAIL|PAGEERROR|Content Security Policy/.test(l))) process.exitCode = 1;
  console.log(log.join("\n"));
})().catch(e => { console.error(e); process.exit(1); });
