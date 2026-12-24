// Videoteca — frontend sin frameworks
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// localStorage puede fallar (modo privado, bloqueado): todo va en try/catch
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento */ } },
};

// ----------------------------------------------------------------- idioma ---
// Los textos vienen del servidor (app/i18n.py) ya en el idioma de quien abre la página.
const I18N = window.I18N || { lang: "en", locale: "en-US", s: {}, phrases: [] };
const LANG = I18N.lang, LOCALE = I18N.locale;
// tr("watch.in", { folder }) · con { n } elige singular o plural
function tr(key, vars = {}) {
  let s = I18N.s[key];
  if (s == null) return key;
  if (Array.isArray(s)) s = s[vars.n === 1 ? 0 : 1];
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}
const tn = (key, n) => tr(key, { n });
const PHRASES = I18N.phrases.length ? I18N.phrases : [""];
function setLang(l) {
  document.cookie = `vt_lang=${l}; path=/; max-age=31536000; samesite=lax`;
  location.reload();
}

const view = $("#view");
const modal = $("#modal");
const NAME = window.LIBRARY_NAME || "videoteca";
let cleanup = null;      // se ejecuta al salir de la vista actual
let refreshView = null;  // recarga la vista actual sin perder el reproductor
let token = 0;           // descarta respuestas de vistas que ya se cerraron
let current = null;      // reproductor activo: { id, pos() }

// Pantalla completa: se le pide a la página entera (no al reproductor) y el reproductor la
// llena con CSS (html.pfs). Así sobrevive al cambio de video: el reproductor se rehace al pasar
// al siguiente, y el navegador solo deja volver a entrar tras un clic o una tecla, no al
// terminar un video. Al salir a otra página (o si el video no carga) se quita.
const fsRoot = document.documentElement;
const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
const syncPfs = () => fsRoot.classList.toggle("pfs", fsEl() === fsRoot);
document.addEventListener("fullscreenchange", syncPfs);
document.addEventListener("webkitfullscreenchange", syncPfs);
const leaveFs = () => { if (fsEl() === fsRoot) (document.exitFullscreen || document.webkitExitFullscreen).call(document); };

// ---------------------------------------------------------------- formato ---
function fmtBytes(n) {
  if (n == null) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
function fmtDur(s) {
  if (s == null || !isFinite(s)) return "";
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function fmtClock(s) {
  const whole = Math.floor(s);
  return `${fmtDur(whole)}.${String(Math.floor((s - whole) * 100)).padStart(2, "0")}`;
}
const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: "auto" });
function ago(ts) {
  if (!ts) return "";
  const s = ts - Date.now() / 1000;
  for (const [u, sec] of [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (Math.abs(s) >= sec) return rtf.format(Math.round(s / sec), u);
  }
  return tr("just_now");
}
const fmtDate = (ts) => ts ? new Date(ts * 1000).toLocaleString(LOCALE, { dateStyle: "long", timeStyle: "short" }) : "";
function resLabel(w, h) {
  if (!w || !h) return "";
  const m = Math.min(w, h);
  for (const [th, l] of [[4320, "8K"], [2160, "4K"], [1440, "1440p"], [1080, "1080p"], [720, "720p"], [480, "480p"], [360, "360p"], [240, "240p"]]) {
    if (m >= th * 0.9) return l;
  }
  return `${m}p`;
}
const CODEC = { h264: "H.264", hevc: "H.265", vp9: "VP9", vp8: "VP8", av1: "AV1", mpeg4: "MPEG-4", msmpeg4v3: "DivX",
  mpeg2video: "MPEG-2", mpeg1video: "MPEG-1", wmv3: "WMV", flv1: "FLV", theora: "Theora", aac: "AAC", opus: "Opus",
  mp3: "MP3", vorbis: "Vorbis", flac: "FLAC", ac3: "AC-3", eac3: "E-AC-3", dts: "DTS", wmav2: "WMA" };
const codec = (c) => CODEC[c] || (c || "").toUpperCase();
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const folderHref = (p) => (p ? `#/f/${encPath(p)}` : "#/");
const thumbUrl = (v) => `thumb/${v.id}.jpg?v=${v.tv}`;

function toast(title, sub = "", bad = false, icon = null) {
  const el = document.createElement("div");
  el.className = "toast-msg" + (bad ? " bad" : "");
  el.innerHTML = `<i class="bi ${icon || (bad ? "bi-exclamation-circle" : "bi-check2-circle")}"></i>
    <div><b>${esc(title)}</b><small>${esc(sub)}</small></div>`;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 5500);
}

// X-Videoteca: el servidor rechaza cambios que no lo traigan (otro sitio no puede ponerlo)
async function api(url, opts = {}) {
  const r = await fetch(url, { cache: "no-store", ...opts, headers: { "X-Videoteca": "1", ...(opts.headers || {}) } });
  let data = null;
  try { data = await r.json(); } catch { /* sin cuerpo JSON */ }
  if (!r.ok) throw new Error(data?.error || `Error ${r.status}`);
  return data;
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* http sin contexto seguro */ }
  const ta = Object.assign(document.createElement("textarea"), { value: text });
  ta.style.cssText = "position:fixed;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { /* nada */ }
  ta.remove();
  return ok;
}

// Las miniaturas aparecen suaves cuando terminan de cargar
document.addEventListener("load", (e) => { if (e.target.tagName === "IMG") e.target.classList.add("ok"); }, true);

// Miniaturas con pocas conexiones a la vez. El navegador solo abre ~6 por servidor: si
// todas se iban en miniaturas que ffmpeg seguía generando, el video se quedaba esperando
// su turno para pedir el siguiente pedazo (eso era lo que lo trababa al saltar o reanudar).
const thumbQ = [];
let thumbBusy = 0;
const thumbLimit = () => { const v = $("#player"); return v && !v.paused ? 1 : 3; };
const thumbIO = "IntersectionObserver" in window ? new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { thumbIO.unobserve(e.target); thumbQ.push(e.target); }
  pumpThumbs();
}, { rootMargin: "300px 0px" }) : null;
function pumpThumbs() {
  while (thumbBusy < thumbLimit() && thumbQ.length) {
    const img = thumbQ.shift();
    if (!img.isConnected || img.getAttribute("src")) continue;
    thumbBusy++;
    let done = false;
    const finish = () => { if (done) return; done = true; thumbBusy--; pumpThumbs(); };
    img.addEventListener("load", finish, { once: true });
    img.addEventListener("error", () => { finish(); thumbLater(img); }, { once: true });
    setTimeout(finish, 30000);
    img.src = img.dataset.src;
  }
}
// Mientras ves un video el servidor no genera las miniaturas que faltan (contesta 503):
// se vuelven a pedir cuando pausas o termina.
const thumbWait = [];
let thumbWaitT = null;
function thumbLater(img) {
  const n = +(img.dataset.tries || 0) + 1;
  if (n > 40 || !img.isConnected) return;
  img.dataset.tries = n;
  img.removeAttribute("src");
  thumbWait.push(img);
  clearTimeout(thumbWaitT);
  thumbWaitT = setTimeout(flushThumbs, 13000);
}
function flushThumbs() {
  clearTimeout(thumbWaitT);
  const v = $("#player");
  if (v && !v.paused && !v.ended) { thumbWaitT = setTimeout(flushThumbs, 13000); return; }
  thumbQ.push(...thumbWait.splice(0).filter((img) => img.isConnected));
  pumpThumbs();
}
function watchThumbs() {
  $$("img[data-src]:not([src]):not([data-q])").forEach((img) => {
    img.dataset.q = "1";
    thumbIO ? thumbIO.observe(img) : (img.src = img.dataset.src);
  });
}
new MutationObserver(watchThumbs).observe(document.body, { childList: true, subtree: true });

// ------------------------------------------------------- avance visto ---
const progress = store.get("vt.progress", {});
function saveProgress(id, t, d) {
  if (!id || !d) return;
  // menos de 10 s no cuenta como "lo dejaste a medias": así no se llena de barritas
  if (t < 10 && t < d - 5) {
    if (progress[id]) { delete progress[id]; store.set("vt.progress", progress); }
    return;
  }
  progress[id] = [Math.round(t), Math.round(d), Date.now()];
  const keys = Object.keys(progress);
  if (keys.length > 800) keys.sort((a, b) => progress[a][2] - progress[b][2]).slice(0, keys.length - 800).forEach((k) => delete progress[k]);
  store.set("vt.progress", progress);
}
const progressCount = () => Object.keys(progress).length;
function clearProgress() {
  const n = progressCount();
  if (!n) return false;
  if (!confirm(tr("progress.confirm", { videos: tn("n_videos", n) }))) return false;
  for (const k of Object.keys(progress)) delete progress[k];
  store.set("vt.progress", progress);
  $$(".watched").forEach((el) => el.remove());
  $$("[data-clear-progress]").forEach((el) => el.remove());
  resumeHtml = "";
  $("#resume")?.replaceChildren();
  toast(tr("progress.cleared"), tr("progress.cleared_sub", { videos: tn("n_videos", n) }), false, "bi-eraser");
  return true;
}
function watchedPct(v) {
  const p = progress[v.id];
  if (!p || !v.duration) return 0;
  return p[0] >= v.duration - 5 ? 100 : Math.min(100, (p[0] / v.duration) * 100);
}

// ------------------------------------------------------------- frases ---
// Poseer tus archivos vs. rentarlos (textos en i18n.py): cambia en cada visita, clic para otra.
function pickPhrase() {
  const last = store.get("vt.phrase", -1);
  let i = 0;
  if (last >= 0) {
    do { i = Math.floor(Math.random() * PHRASES.length); } while (i === last && PHRASES.length > 1);
  }
  store.set("vt.phrase", i);
  return PHRASES[i];
}

// ------------------------------------------------------------ ordenar ---
const collator = new Intl.Collator(LANG, { numeric: true, sensitivity: "base" });
const SORTS = {
  name: [tr("sort.name"), (a, b) => collator.compare(a.title, b.title)],
  recent: [tr("sort.recent"), (a, b) => (b.added || 0) - (a.added || 0)],
  old: [tr("sort.old"), (a, b) => (a.added || 0) - (b.added || 0)],
  long: [tr("sort.long"), (a, b) => (b.duration || 0) - (a.duration || 0)],
  big: [tr("sort.big"), (a, b) => (b.size || 0) - (a.size || 0)],
};
function sortVideos(list, key) {
  const fn = (SORTS[key] || SORTS.name)[1];
  return [...list].sort((a, b) => (!a.id - !b.id) || fn(a, b) || collator.compare(a.name, b.name));
}

// ------------------------------------------------------------ tarjetas ---
const SL = '<span class="sl">/</span>';

function videoCard(v, showFolder = false) {
  if (!v.id) {
    return `<div class="vcard pending"><div class="thumb"><div class="ph"><i class="bi bi-hourglass-split"></i></div></div>
      <div class="info"><div class="title">${esc(v.title)}</div><div class="meta">${tr("card.analyzing")}</div></div></div>`;
  }
  const pct = watchedPct(v);
  let flag = "";
  if (!v.readable) flag = `<span class="flag bad">${tr("card.unreadable")}</span>`;
  else if (!v.has_video) flag = `<span class="flag">${tr("card.audio")}</span>`;
  const meta = [resLabel(v.width, v.height), fmtBytes(v.size).toLowerCase()].filter(Boolean).join(SL) +
    (showFolder ? `${SL}${esc(v.folder || tr("home"))}` : v.added ? `<span class="hide-sm">${SL}${esc(ago(v.added))}</span>` : "");
  return `<a class="vcard" href="#/v/${v.id}" title="${esc(v.title)}">
    <div class="thumb">
      <div class="ph"><i class="bi ${v.has_video ? "bi-film" : "bi-music-note-beamed"}"></i></div>
      <img data-src="${thumbUrl(v)}" data-id="${v.id}" decoding="async" alt="">
      ${flag}
      ${v.duration ? `<span class="dur">${fmtDur(v.duration)}</span>` : ""}
      ${pct ? `<div class="watched"><i style="width:${pct.toFixed(1)}%"></i></div>` : ""}
      <button type="button" class="quick" data-edit="${v.id}" title="${tr("card.edit")}"><i class="bi bi-pencil"></i></button>
    </div>
    <div class="info">
      <div class="title" data-title-id="${v.id}">${esc(v.title)}</div>
      <div class="meta">${meta}</div>
    </div>
  </a>`;
}

// Carpeta: sus miniaturas apiladas como fotos
function folderCard(f) {
  const pics = f.thumbs.slice(0, 3);
  const layers = pics.length
    ? pics.map((t, k) => `<div class="layer l${k + 1}" style="z-index:${3 - k}"><img data-src="thumb/${t.id}.jpg?v=${t.tv}" data-id="${t.id}" decoding="async" alt=""></div>`).reverse().join("")
    : `<div class="layer l1"><div class="ph"><i class="bi bi-folder2"></i></div></div>`;
  const meta = [fmtBytes(f.size).toLowerCase(), f.subfolders ? tn("n_subfolders", f.subfolders) : ""].filter(Boolean).join(SL);
  return `<a class="vcard fcard" href="${folderHref(f.path)}" title="${esc(f.name)}">
    <div class="stack">${layers}<span class="count"><i class="bi bi-collection-play"></i> ${f.count}</span></div>
    <div class="info"><div class="title">${esc(f.name)}</div><div class="meta">${tn("n_videos", f.count)}${meta ? SL + meta : ""}</div></div>
  </a>`;
}

function eyebrow(path, tail = "") {
  const parts = path ? path.split("/") : [];
  let acc = "";
  // cada carpeta de arriba es un enlace para regresar a ella; la actual va resaltada
  const items = [parts.length || tail ? `<a href="#/">${tr("home")}</a>` : `<span class="here">${tr("home")}</span>`];
  parts.forEach((p, i) => {
    acc = acc ? `${acc}/${p}` : p;
    items.push(i === parts.length - 1 && !tail ? `<span class="here">${esc(p)}</span>` : `<a href="${folderHref(acc)}">${esc(p)}</a>`);
  });
  if (tail) items.push(`<span class="here">${esc(tail)}</span>`);
  return `<p class="eyebrow">${items.join('<span class="sl">/</span>')}</p>`;
}

const section = (title, n) => `<div class="sec"><h3>${title}</h3><span class="n">${String(n).padStart(2, "0")}</span></div>`;
const loading = () => `<p class="empty"><i class="bi bi-arrow-repeat spin"></i> ${tr("loading")}</p>`;
const footer = () => `<footer class="foot">
    <span><b>videoteca</b> &nbsp;<em>· ${tr("footer")}</em></span>
    <span class="jp">映像保管</span>
  </footer>`;

// ------------------------------------------------------------ carpetas ---
function setupNeeded(msg) {
  return `<section class="hero">${eyebrow("")}
      <h1 class="display">${tr("hero.title")}</h1>
      <p class="tagline">${esc(PHRASES[0])}</p>
      <ul class="copy"><li>${esc(msg)}</li><li>${tr("setup.hint")}</li></ul>
      <div class="chips"><button type="button" class="chip on" data-settings>${tr("setup.choose")}</button></div>
    </section>` + footer();
}

// ------------------------------------------------------- seguir viendo ---
// En la página principal, el último video que dejaste a medias para seguirlo sin buscarlo. Si
// lo terminaste, el que sigue en su carpeta (el siguiente capítulo). El avance vive en este
// navegador, igual que la barrita roja de las miniaturas.
let resumeHtml = "";
async function findResume() {
  const recent = Object.entries(progress).sort((a, b) => b[1][2] - a[1][2]).slice(0, 6);
  for (const [id, p] of recent) {
    let data;
    try { data = await api(`api/videos/${id}`); } catch { continue; }      // ya no está
    const v = data.video;
    if (!v.readable) continue;
    if (watchedPct(v) < 100) return { v, at: p[0], when: p[2] };
    const sibs = sortVideos(data.siblings, store.get("vt.sort", "name"));
    const next = sibs.slice(sibs.findIndex((s) => s.id === v.id) + 1).find((s) => s.readable && watchedPct(s) < 100);
    if (next) return { v: next, after: v, at: progress[next.id]?.[0] || 0, when: p[2] };
    // era el último de su carpeta: se busca en lo que viste antes
  }
  return null;
}
function resumeCard(r) {
  const v = r.v, pct = v.duration && r.at ? Math.min(100, (r.at / v.duration) * 100) : 0;
  // la carpeta (y las de arriba) se abren desde aquí, por si quieres ver otro de ahí
  let acc = "";
  const where = (v.folder ? v.folder.split("/") : [])
    .map((part) => { acc = acc ? `${acc}/${part}` : part; return `<a href="${folderHref(acc)}" title="${tr("resume.open_folder")}">${esc(part)}</a>`; })
    .join(SL) || tr("home");
  const when = ago(r.when / 1000);
  const line = r.after ? tr("resume.next", { title: r.after.title, when })
    : tr("resume.left", { t: fmtDur(r.at), d: fmtDur(v.duration), when });
  return `${section(tr(r.after ? "resume.title_next" : "resume.title"), 1).replace(/<span class="n">.*?<\/span>/, "")}
    <div class="resume" data-key="${v.id}:${r.when}">
      <a class="thumb rthumb" href="#/v/${v.id}" title="${esc(v.title)}">
        <div class="ph"><i class="bi ${v.has_video ? "bi-film" : "bi-music-note-beamed"}"></i></div>
        <img data-src="${thumbUrl(v)}" data-id="${v.id}" decoding="async" alt="">
        ${v.duration ? `<span class="dur">${fmtDur(v.duration)}</span>` : ""}
        ${pct ? `<div class="watched"><i style="width:${pct.toFixed(1)}%"></i></div>` : ""}
        <span class="rplay"><i class="bi bi-play-fill"></i></span>
      </a>
      <div class="rinfo">
        <p class="eyebrow rwhere"><i class="bi bi-folder2"></i>${where}</p>
        <a class="rtitle" href="#/v/${v.id}">${esc(v.title)}</a>
        <p class="rline">${esc(line)}</p>
        <div class="chips">
          <a class="chip on" href="#/v/${v.id}">${tr(r.after ? "resume.watch" : "resume.continue")}</a>
          <button type="button" class="chip plain" data-resume-off title="${tr("resume.hide_tip")}">${tr("resume.hide")}</button>
        </div>
      </div>
    </div>`;
}
function bindResume() {
  $("[data-resume-off]")?.addEventListener("click", () => {
    store.set("vt.resume_off", $(".resume").dataset.key);       // vuelve a salir cuando veas otro
    resumeHtml = "";
    $("#resume")?.replaceChildren();
  });
}

function showBrowse(path, tok) {
  view.innerHTML = loading();
  let last = "", timer = null;
  const phrase = path ? "" : pickPhrase();
  const sort = () => store.get("vt.sort", "name");
  const rec = () => store.get("vt.rec", false);

  async function load() {
    clearTimeout(timer);
    let data;
    try {
      data = await api(`api/browse?path=${encodeURIComponent(path)}${rec() ? "&recursive=1" : ""}`);
    } catch (err) {
      if (tok !== token) return;
      view.innerHTML = path
        ? `<section class="hero">${eyebrow(path)}<p class="empty">${esc(err.message)}</p></section>`
        : setupNeeded(err.message);
      return;
    }
    if (tok !== token) return;
    const sig = JSON.stringify(data) + sort() + rec();
    if (sig !== last) { last = sig; render(data); }
    if (data.pending > 0 || !data.ready) timer = setTimeout(load, 2000);
  }

  function render(data) {
    const videos = sortVideos(data.videos, sort());
    const total = data.videos.reduce((s, v) => s + (v.size || 0), 0);
    const name = path ? path.split("/").pop() : "";
    const copy = [
      [data.folders.length ? tn("n_folders", data.folders.length) : "",
        rec() && data.folders.length ? tr("browse.incl_sub", { videos: tn("n_videos", data.videos.length) }) : tn("n_videos", data.videos.length)]
        .filter(Boolean).join(". ") + ".",
      total ? tr("browse.stored", { size: fmtBytes(total).toLowerCase() }) : "",
    ].filter(Boolean).map((l) => `<li>${esc(l)}</li>`).join("");
    const chips = Object.entries(SORTS).map(([k, [l]]) =>
      `<button type="button" class="chip${k === sort() ? " on" : ""}" data-sort="${k}">${esc(l)}</button>`).join("");
    let html = `<section class="hero">
        ${eyebrow(path)}
        <h1 class="display${name.length > 14 ? " long" : ""}">${path ? esc(name) : tr("hero.title")}</h1>
        ${path ? "" : `<p class="tagline" id="phrase" title="${tr("browse.phrase")}">${esc(phrase)}</p>`}
        <ul class="copy">${copy}</ul>
        <div class="chips"><span class="lbl">${tr("browse.sort")}</span>${chips}
          ${data.folders.length ? `<button type="button" class="chip${rec() ? " on" : ""}" id="rec" title="${tr("browse.rec_tip")}">${tr("browse.rec")}</button>` : ""}
          ${progressCount() ? `<button type="button" class="chip plain" data-clear-progress title="${tr("browse.clear_tip")}"><i class="bi bi-eraser"></i> ${tr("browse.clear")}</button>` : ""}
        </div>
      </section>`;
    if (!path) html += `<div id="resume">${resumeHtml}</div>`;
    if (data.folders.length) {
      html += section(tr("browse.folders"), data.folders.length) + `<div class="grid">${data.folders.map(folderCard).join("")}</div>`;
    }
    if (videos.length) {
      html += section(tr("browse.videos"), videos.length) + `<div class="grid">${videos.map((v) => videoCard(v, rec())).join("")}</div>`;
    } else if (!data.folders.length) {
      html += `<p class="empty">${data.ready ? tr("browse.empty") : tr("browse.looking")}</p>`;
    }
    view.innerHTML = html + footer();
    $$("[data-sort]").forEach((b) => b.addEventListener("click", () => { store.set("vt.sort", b.dataset.sort); last = ""; render(data); }));
    $("#rec")?.addEventListener("click", () => { store.set("vt.rec", !rec()); last = ""; load(); });
    bindResume();
    $("#phrase")?.addEventListener("click", (e) => {
      const el = e.currentTarget;
      el.classList.add("swap");
      setTimeout(() => { el.textContent = pickPhrase(); el.classList.remove("swap"); }, 220);
    });
  }

  refreshView = () => { last = ""; load(); };
  cleanup = () => clearTimeout(timer);
  document.title = path ? `${path.split("/").pop()} · ${NAME}` : NAME;
  load();
  if (!path) {
    resumeHtml = "";
    if (progressCount()) {
      findResume().then((r) => {
        if (tok !== token || !r || store.get("vt.resume_off", "") === `${r.v.id}:${r.when}`) return;
        resumeHtml = resumeCard(r);
        const el = $("#resume");
        if (el) { el.innerHTML = resumeHtml; bindResume(); }
      }).catch(() => {});
    }
  }
}

// ------------------------------------------------------------ búsqueda ---
async function showSearch(q, tok) {
  $("#q").value = q;
  view.innerHTML = loading();
  document.title = `${q} · ${NAME}`;
  const load = async () => {
    let data;
    try { data = await api(`api/search?q=${encodeURIComponent(q)}`); } catch (err) { data = { videos: [] }; toast(tr("search.failed"), err.message, true); }
    if (tok !== token) return;
    const vids = sortVideos(data.videos, store.get("vt.sort", "name"));
    view.innerHTML = `<section class="hero">${eyebrow("", tr("search.crumb"))}
        <h1 class="display${q.length > 14 ? " long" : ""}">“${esc(q)}”</h1>
        <ul class="copy"><li>${tr("search.count", { results: tn("n_results", vids.length) })}</li></ul></section>` +
      (vids.length ? section(tr("search.results"), vids.length) + `<div class="grid">${vids.map((v) => videoCard(v, true)).join("")}</div>`
        : `<p class="empty">${tr("search.empty")}</p>`) + footer();
  };
  refreshView = load;
  load();
}

// --------------------------------------------------------- reproducción ---
async function showWatch(id, tok) {
  view.innerHTML = loading();
  let data;
  try { data = await api(`api/videos/${id}`); } catch (err) {
    if (tok !== token) return;
    leaveFs();
    view.innerHTML = `<p class="empty">${esc(err.message)} <a class="serif" href="#/">${tr("watch.back")}</a></p>`;
    return;
  }
  if (tok !== token) return;
  const v = data.video;
  const sibs = sortVideos(data.siblings, store.get("vt.sort", "name"));
  const idx = sibs.findIndex((s) => s.id === v.id);
  const next = sibs.slice(idx + 1).find((s) => s.readable) || null;
  document.title = `${v.title} · ${NAME}`;

  const ytQuery = v.original.replace(/_+/g, " ").trim();
  const specs = [
    [resLabel(v.width, v.height), v.fps ? tr("watch.fps", { n: Math.round(v.fps) }) : ""].filter(Boolean).join(" ") || "",
    [v.vcodec ? tr("watch.vcodec", { c: codec(v.vcodec) }) : "", v.acodec ? tr("watch.acodec", { c: codec(v.acodec) }) : ""].filter(Boolean).join(", "),
    tr("watch.size", { size: fmtBytes(v.size).toLowerCase(), ext: esc(v.ext) }),
    v.duration ? tr("watch.dur", { d: fmtDur(v.duration) }) : "",
  ].filter(Boolean).map((l) => `<li>${l}.</li>`).join("");

  view.innerHTML = `<div class="watch${store.get("vt.cine", false) ? " cine" : ""}" id="watch">
    <div class="stage">
      <div class="player ui paused" id="pbox">${v.readable ? playerHtml(v, next)
        : `<div class="broken">${tr("watch.broken1")}<br>${tr("watch.broken2")}</div>`}</div>
    </div>
    <section class="winfo">
      <h1 class="wtitle" data-title-id="${v.id}">${esc(v.title)}</h1>
      <div class="wbar">
        <div class="chips">
          <button type="button" class="chip on" data-edit="${v.id}" title="${tr("watch.edit_tip")}">${tr("watch.edit")}</button>
          ${v.readable ? `<button type="button" class="chip cine-chip" data-cine title="${tr("watch.cine_tip")}">${tr("watch.cine")}</button>` : ""}
          <a class="chip" href="https://www.youtube.com/results?search_query=${encodeURIComponent(ytQuery)}" target="_blank" rel="noopener noreferrer"
             title="${tr("watch.yt_tip")}">${tr("watch.yt")}</a>
          ${v.readable ? `<button type="button" class="chip" id="w-compat" title="${tr("watch.compat_tip")}">${tr("watch.compat")}</button>` : ""}
          <button type="button" class="chip plain" id="w-copy" title="${tr("watch.copy_tip")}"><i class="bi bi-clipboard"></i></button>
          <a class="chip plain" href="download/${v.id}" title="${tr("watch.download_tip")}"><i class="bi bi-download"></i></a>
        </div>
      </div>
      ${v.readable ? chaptersHtml() : ""}

      <div class="specs">
        <ul>${specs}</ul>
        <ul>
          <li>${tr("watch.in", { folder: `<a href="${folderHref(v.folder)}"><b>${esc(v.folder || tr("home"))}</b></a>` })}</li>
          <li>${tr("watch.modified", { date: esc(fmtDate(v.mtime).toLowerCase().replace(/\.?$/, ".")) })}</li>
          <li class="file">${tr("watch.file")} <code>${esc(v.name)}</code></li>
        </ul>
      </div>
    </section>
    <aside class="side">
      <div class="side-head">
        <h3>${tr("watch.side")}<span class="n">${String(sibs.length).padStart(2, "0")}</span></h3>
        <button type="button" class="chip${store.get("vt.autonext", true) ? " on" : ""}" id="autonext" title="${tr("watch.next_tip")}">${tr("watch.next")}</button>
      </div>
      <div class="side-list">${sibs.map((s) => miniCard(s, s.id === v.id)).join("")}</div>
    </aside>
  </div>`;

  syncCine();
  $("#autonext").addEventListener("click", (e) => {
    const on = !store.get("vt.autonext", true);
    store.set("vt.autonext", on);
    e.currentTarget.classList.toggle("on", on);
  });
  $("#w-copy").addEventListener("click", async () => {
    toast(await copyText(v.name) ? tr("watch.copied") : tr("watch.copy_fail"), v.name, false, "bi-clipboard-check");
  });
  // centra el video actual dentro de la lista lateral, sin mover la página
  const list = $(".side-list"), now = $(".mini.now");
  if (list && now && list.scrollHeight > list.clientHeight) list.scrollTop = now.offsetTop - list.offsetTop - 60;

  refreshView = async () => {
    const d = await api(`api/videos/${id}`).catch(() => null);
    if (!d || tok !== token) return;
    patchVideo(d.video);
  };
  if (v.readable) {
    const chap = chapterStore(v, tok);
    setupChapterPanel(chap);
    setupPlayer(v, next, tok, chap);
    chap.load();
  }
}

// ------------------------------------------------------------------ capítulos
// Marcas con nombre dentro de un video para saltar rápido, como los capítulos de YouTube pero
// sin escribirlos a mano en una descripción: b marca el momento y pide el nombre ahí mismo.
// Se guardan en el servidor por huella del video, así que siguen al archivo aunque lo muevas.
const chapIndex = (list, t) => {             // el capítulo en el que cae t (-1 antes del primero)
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].t <= t + 0.05) lo = m + 1; else hi = m; }
  return lo - 1;
};
const chapName = (list, i) => list[i]?.title || tr("ch.unnamed", { n: i + 1 });
function normChapters(list) {                // ordenados, a una décima, sin dos en el mismo punto
  const by = new Map();
  for (const c of list) by.set(Math.round(Math.max(0, +c.t || 0) * 10) / 10, String(c.title || "").trim());
  return [...by].sort((a, b) => a[0] - b[0]).map(([t, title]) => ({ t, title }));
}
// Capítulos copiados de YouTube. Sirven los dos formatos en que se copian de ahí:
// - de la descripción, tiempo y nombre en el mismo renglón: "0:00 Intro", "1:02:03 - Final",
//   "(12:05) Créditos", "Créditos 12:05", "00:00 - 01:23 Intro" (un rango toma el inicio)
// - de la lista de capítulos de al lado del video, nombre y tiempo en renglones separados:
//   "Intro" / "0:00" / "La pelea" / "1:23" (o al revés: el tiempo primero y luego el nombre)
const CH_TIME = /(?:^|[^\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/;
const CH_SEP = /^[\s\-–—•*·|:.,)\]([]+|[\s\-–—•*·|:.,([)\]]+$/g;
const chapTitle = (s) => s.replace(CH_SEP, "").replace(/^((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/, "")
  .replace(CH_SEP, "").replace(/\s+/g, " ").trim();
function parseChapters(text) {
  const out = [];
  let loose = "", waiting = null;   // texto sin tiempo que puede ser el nombre del siguiente / capítulo sin nombre
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(CH_TIME);
    const parts = m ? m[1].split(":").map(Number) : [];
    if (!m || parts.slice(1).some((x) => x > 59)) {
      if (waiting) { waiting.title = chapTitle(line); waiting = null; } else loose = chapTitle(line);
      continue;
    }
    const at = m.index + m[0].length - m[1].length;
    const c = { t: parts.reduce((a, x) => a * 60 + x, 0), title: chapTitle(`${line.slice(0, at)} ${line.slice(at + m[1].length)}`) };
    if (c.title) waiting = null;
    else if (loose) c.title = loose;
    else waiting = c;
    loose = "";
    out.push(c);
  }
  return out;
}

// Lo comparten el reproductor (marcas, b, Ctrl+← →) y el panel de abajo (la lista).
function chapterStore(v, tok) {
  const s = { list: [], source: null, file: 0, cur: -1 };
  const subs = [], curSubs = [];
  let saveT = null;
  const emit = (why) => subs.forEach((f) => f(why));
  const apply = (d) => {
    s.list = normChapters(d.chapters || []);
    s.source = d.source;
    s.file = d.file || 0;
    emit("load");
  };
  s.on = (f) => subs.push(f);
  s.onCur = (f) => curSubs.push(f);
  s.at = (t) => chapIndex(s.list, t);
  s.name = (i) => chapName(s.list, i);
  s.setCur = (i) => { if (i !== s.cur) { s.cur = i; curSubs.forEach((f) => f(i)); } };
  s.load = async () => {
    const d = await api(`api/videos/${v.id}/chapters`).catch(() => null);
    if (d && tok === token) apply(d);
  };
  // why = "title" cuando solo cambió un nombre: el panel no se redibuja (perdería el foco)
  s.set = (list, why = "edit") => {
    s.list = normChapters(list);
    s.source = "custom";
    emit(why);
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      api(`api/videos/${v.id}/chapters`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chapters: s.list }),
      }).then((d) => { if (tok === token) s.file = d.file || 0; })
        .catch((e) => toast(tr("ch.save_fail"), e.message, true));
    }, 400);
  };
  s.reset = async () => {
    try {
      const d = await api(`api/videos/${v.id}/chapters`, { method: "DELETE" });
      if (tok === token) apply(d);
    } catch (e) { toast(tr("ch.save_fail"), e.message, true); }
  };
  return s;
}

function chaptersHtml() {
  return `<section class="chaps" id="chaps">
      <div class="chaps-head">
        <h3>${tr("ch.title")}<span class="n" id="ch-n">00</span><span class="src" id="ch-src"></span></h3>
        <div class="chips">
          <button type="button" class="chip on" id="ch-add" title="${tr("ch.add_tip")}">${tr("ch.add")}</button>
          <button type="button" class="chip" id="ch-paste" title="${tr("ch.paste_tip")}">${tr("ch.paste")}</button>
          <button type="button" class="chip plain" id="ch-copy" title="${tr("ch.copy_tip")}" hidden><i class="bi bi-clipboard"></i></button>
        </div>
      </div>
      <div class="ch-pastebox" id="ch-pastebox" hidden>
        <textarea id="ch-text" rows="5" spellcheck="false" placeholder="${esc(tr("ch.paste_ph"))}"></textarea>
        <div class="ch-pasteact">
          <small>${tr("ch.paste_hint")}</small>
          <label class="ch-repl" id="ch-repl" hidden><input type="checkbox" id="ch-replace"> <span></span></label>
          <button type="button" class="chip plain" id="ch-cancel">${tr("ch.cancel")}</button>
          <button type="button" class="chip on" id="ch-import" disabled>${tr("ch.import")}</button>
        </div>
      </div>
      <ol class="ch-list" id="ch-list"></ol>
      <p class="ch-empty" id="ch-empty" hidden>${tr("ch.empty")}</p>
      <button type="button" class="ch-reset" id="ch-reset" hidden></button>
    </section>`;
}

function setupChapterPanel(s) {
  const list = $("#ch-list"), box = $("#ch-pastebox"), text = $("#ch-text");
  const head = () => {
    const L = s.list;
    $("#ch-n").textContent = String(L.length).padStart(2, "0");
    $("#ch-src").textContent = s.source === "file" && L.length ? tr("ch.from_file") : "";
    $("#ch-copy").hidden = !L.length;
    $("#ch-empty").hidden = !!L.length;
    const reset = $("#ch-reset");
    reset.hidden = !(s.source === "custom" && s.file > 0);
    reset.textContent = tr("ch.use_file", { n: s.file });
  };
  const render = () => {
    const L = s.list;
    head();
    list.innerHTML = L.map((c, i) => `<li class="ch${i === s.cur ? " now" : ""}" data-i="${i}">
        <button type="button" class="ch-t" title="${tr("ch.go", { t: fmtDur(c.t) })}">${fmtDur(c.t)}</button>
        <input class="ch-name" value="${esc(c.title)}" placeholder="${esc(chapName(L, i))}" maxlength="200" aria-label="${tr("ch.name_aria", { t: fmtDur(c.t) })}">
        <button type="button" class="ch-b" data-act="now" title="${tr("ch.now")}"><i class="bi bi-crosshair"></i></button>
        <button type="button" class="ch-b" data-act="del" title="${tr("ch.del")}"><i class="bi bi-x-lg"></i></button>
      </li>`).join("");
  };
  const flash = (t) => {
    const i = s.list.findIndex((c) => c.t === t);
    const li = list.children[i];
    if (li) { li.classList.remove("flash"); void li.offsetWidth; li.classList.add("flash"); }
  };
  s.on((why) => (why === "title" ? head() : render()));
  s.onCur((i) => [...list.children].forEach((li, j) => li.classList.toggle("now", j === i)));
  render();

  list.addEventListener("click", (e) => {
    const li = e.target.closest(".ch");
    if (!li) return;
    const i = +li.dataset.i, c = s.list[i];
    if (e.target.closest(".ch-t")) {
      current?.seekTo(c.t);
      const r = $("#pbox").getBoundingClientRect();     // si el video quedó fuera de vista, se regresa a él
      if (r.bottom < 90 || r.top > innerHeight - 90) $("#pbox").scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    const act = e.target.closest(".ch-b")?.dataset.act;
    if (act === "del") s.set(s.list.filter((_, j) => j !== i));
    if (act === "now" && current) {
      const t = Math.round(current.pos() * 10) / 10;
      s.set(s.list.map((x, j) => (j === i ? { t, title: x.title } : x)));
      flash(t);
    }
  });
  list.addEventListener("change", (e) => {
    if (!e.target.classList.contains("ch-name")) return;
    const i = +e.target.closest(".ch").dataset.i;
    s.set(s.list.map((x, j) => (j === i ? { t: x.t, title: e.target.value } : x)), "title");
  });
  list.addEventListener("keydown", (e) => {
    if (!e.target.classList.contains("ch-name")) return;
    if (e.key === "Enter") e.target.blur();
    if (e.key === "Escape") { e.target.value = s.list[+e.target.closest(".ch").dataset.i]?.title || ""; e.target.blur(); }
  });

  $("#ch-add").addEventListener("click", () => current?.mark());
  // Mientras pegas o escribes, el botón dice cuántos capítulos encontró.
  const preview = () => {
    const n = parseChapters(text.value).length;
    const imp = $("#ch-import");
    imp.textContent = n ? tn("ch.import_n", n) : tr("ch.import");
    imp.disabled = !n && !text.value.trim();
    const repl = $("#ch-repl");
    repl.hidden = !s.list.length;
    repl.querySelector("span").textContent = tn("ch.replace", s.list.length);
  };
  const togglePaste = (on) => {
    box.hidden = !on;
    $("#ch-paste").classList.toggle("open", on);
    preview();
    if (on) text.focus({ preventScroll: true });
  };
  text.addEventListener("input", preview);
  $("#ch-paste").addEventListener("click", () => togglePaste(box.hidden));
  $("#ch-cancel").addEventListener("click", () => togglePaste(false));
  $("#ch-import").addEventListener("click", () => {
    const found = parseChapters(text.value);
    if (!found.length) { toast(tr("ch.none_found"), tr("ch.none_found_sub"), true); return; }
    s.set($("#ch-replace").checked ? found : [...s.list, ...found]);
    toast(tn("ch.imported", found.length), "", false, "bi-bookmark-check");
    text.value = "";
    $("#ch-replace").checked = false;
    togglePaste(false);
  });
  // Ctrl+V en cualquier parte de la página del video (sin estar escribiendo en otro lado): si
  // lo copiado trae tiempos, se abre el cuadro con eso para revisarlo antes de agregarlo.
  const onPaste = (e) => {
    if (!box.isConnected) { document.removeEventListener("paste", onPaste); return; }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
    const got = e.clipboardData?.getData("text") || "";
    if (!parseChapters(got).length) return;
    e.preventDefault();
    text.value = got;
    togglePaste(true);
    if (document.fullscreenElement) toast(tn("ch.pasted", parseChapters(got).length), tr("ch.pasted_sub"), false, "bi-clipboard-check");
    else box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  document.addEventListener("paste", onPaste);
  $("#ch-copy").addEventListener("click", async () => {
    const lines = s.list.map((c, i) => `${fmtDur(c.t)} ${chapName(s.list, i)}`).join("\n");
    toast(await copyText(lines) ? tr("ch.copied") : tr("watch.copy_fail"), tn("ch.copied_sub", s.list.length), false, "bi-clipboard-check");
  });
  $("#ch-reset").addEventListener("click", () => s.reset());
}

// Modo cine (como en YouTube): el reproductor ocupa todo el ancho y la lista baja junto a la info.
function syncCine() {
  const w = $("#watch");
  if (!w) return;
  const on = w.classList.contains("cine");
  $$("[data-cine]").forEach((b) => {
    b.classList.toggle("on", on);
    b.title = on ? tr("watch.cine_off") : b.classList.contains("cine-btn") ? tr("watch.cine_btn") : tr("watch.cine_tip");
  });
}
function toggleCine() {
  const w = $("#watch");
  if (!w || !$("#player")) return;
  const on = !w.classList.contains("cine");
  w.classList.toggle("cine", on);
  store.set("vt.cine", on);
  syncCine();
  if (on) window.scrollTo({ top: 0, behavior: "smooth" });
}
const setScrollbar = () => document.documentElement.style.setProperty("--sbw", `${innerWidth - document.documentElement.clientWidth}px`);
addEventListener("resize", setScrollbar);
setScrollbar();

function miniCard(s, now) {
  if (!s.id) return "";
  const pct = watchedPct(s);
  return `<a class="mini${now ? " now" : ""}" href="#/v/${s.id}">
    <div class="thumb"><img data-src="${thumbUrl(s)}" data-id="${s.id}" alt="">
      ${s.duration ? `<span class="dur">${fmtDur(s.duration)}</span>` : ""}
      ${pct ? `<div class="watched"><i style="width:${pct.toFixed(1)}%"></i></div>` : ""}</div>
    <div class="txt"><div class="title" data-title-id="${s.id}">${esc(s.title)}</div>
      <div class="meta">${[resLabel(s.width, s.height), fmtBytes(s.size).toLowerCase()].filter(Boolean).join(SL)}</div></div>
  </a>`;
}

// ------------------------------------------------------ reproductor ---
// Controles propios (como YouTube) en vez de los del navegador: así subtítulos, velocidad,
// modo cine y pantalla completa siempre están a la vista, iguales en Chrome, Edge y Firefox.
const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const CC_SIZES = [0.75, 1, 1.25, 1.5, 2];     // tamaño de los subtítulos (se recuerda en el navegador)
let rateNow = 1;            // la velocidad se conserva de un video al siguiente (hasta recargar)

function playerHtml(v, next) {
  const b = (k, icon, extra = "") => `<button type="button" class="pc-b" data-pc="${k}"${extra}><i class="bi bi-${icon}"></i></button>`;
  return `<video id="player" playsinline preload="metadata" poster="${thumbUrl(v)}"></video>
    <div class="psubs" id="psubs"></div>
    <div class="psubs top" id="psubs-top"></div>
    <div class="pstats" id="pstats" hidden></div>
    <form class="pmark" id="pmark" hidden autocomplete="off">
      <i class="bi bi-bookmark-fill"></i><span class="pmark-t" id="pmark-t"></span>
      <input id="pmark-in" maxlength="200" aria-label="${tr("ch.name_ph")}">
      <small>${tr("ch.mark_hint")}</small>
    </form>
    <div class="pspin"><i class="bi bi-arrow-repeat spin"></i></div>
    <div class="pc" id="pc">
      <div class="pc-seek" id="pc-seek" aria-label="${tr("watch.position")}">
        <div class="pc-rail"><i class="pc-buf" id="pc-buf"></i><i class="pc-done" id="pc-done"></i><span class="pc-marks" id="pc-marks"></span></div>
        <i class="pc-knob" id="pc-knob"></i><span class="pc-prev" id="pc-prev"></span><span class="pc-tip" id="pc-tip"></span>
      </div>
      <div class="pc-row">
        ${b("play", "play-fill", ` title="${tr("pc.play")}"`)}
        ${next ? `<a class="pc-b pc-next" href="#/v/${next.id}" title="${esc(tr("pc.next", { title: next.title }))}"><i class="bi bi-skip-end-fill"></i></a>` : ""}
        <div class="pc-vol">${b("mute", "volume-up-fill")}
          <input type="range" class="pc-vr" id="pc-vr" min="0" max="1" step="0.05" aria-label="${tr("pc.volume")}"></div>
        <span class="pc-time" id="pc-time">0:00 / ${fmtDur(v.duration)}</span>
        <span class="pc-chap" id="pc-chap"></span>
        <span class="pc-sp"></span>
        ${b("loop", "repeat", ` title="${tr("pc.loop")}" aria-pressed="false"`)}
        ${b("audio", "translate", ` title="${tr("pc.audio_tip")}" hidden`)}
        ${b("cc", "badge-cc", ` title="${tr("pc.cc")}"`)}
        <button type="button" class="pc-b pc-rate" data-pc="speed" title="${tr("pc.speed")}">1x</button>
        ${document.pictureInPictureEnabled ? b("pip", "pip", ` title="${tr("pc.pip")}"`) : ""}
        <button type="button" class="pc-b cine-btn" data-cine title="${tr("watch.cine_btn")}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect class="wide" x="2.5" y="6" width="19" height="12" rx="2"/><rect class="narrow" x="5.5" y="7.5" width="13" height="9" rx="1.5"/></svg></button>
        ${b("fs", "fullscreen", ` title="${tr("pc.fs")}"`)}
      </div>
      <div class="pc-menu" id="pc-menu" hidden></div>
    </div>`;
}

// "spa" → "Español", "en-US" → "Inglés (Estados Unidos)"; con el idioma de la interfaz
function langName(code) {
  if (!code || /^(und|zxx|mis|mul)$/i.test(code)) return "";
  try {
    const n = new Intl.DisplayNames([LANG], { type: "language" }).of(code.replace(/_/g, "-"));
    return n.charAt(0).toUpperCase() + n.slice(1);
  } catch { return code; }
}
// "Español · Latino", y abajo "AAC · 5.1"
const audioLabel = (t) => [langName(t.lang) || tr("pc.audio_track", { n: t.n + 1 }), t.title].filter(Boolean).join(" · ");
const audioDetail = (t) => [codec(t.codec), { 1: tr("pc.mono"), 2: tr("pc.stereo"), 6: "5.1", 8: "7.1" }[t.channels] || (t.channels ? `${t.channels} ch` : "")]
  .filter(Boolean).join(" · ");
const trackLabel = (t, i) => (t.title || langName(t.lang) || tr("pc.cc_track", { n: i + 1 })) + (t.forced ? ` ${tr("pc.cc_forced")}` : "");

function setupPlayer(v, next, tok, chap) {
  const vid = $("#player"), box = $("#pbox"), pc = $("#pc"), menu = $("#pc-menu"), btn = $("#w-compat");
  const seekEl = $("#pc-seek"), tip = $("#pc-tip"), vr = $("#pc-vr"), subsBox = $("#psubs"), subsTop = $("#psubs-top");
  const statsEl = $("#pstats");
  const chapEl = $("#pc-chap"), marksEl = $("#pc-marks"), markForm = $("#pmark"), markIn = $("#pmark-in");
  const doneEl = $("#pc-done"), knobEl = $("#pc-knob"), timeEl = $("#pc-time"), bufEl = $("#pc-buf");
  const pcb = (k) => $(`[data-pc="${k}"]`, pc);
  const dur = v.duration || 0;
  let compat = false, offset = 0, lastSave = 0, scrub = null, lastPointer = "mouse", alive = true;
  // Pistas de audio: el navegador solo toca la primera; para otra se usa el modo compatible con
  // esa pista (?a=n). stayCompat: en compatible por otra razón (formato, error, a mano).
  let audios = [], audioSel = null, stayCompat = !v.native;
  const audioQ = () => (audioSel != null ? `&a=${audioSel}` : "");
  let pendingAt = null;     // a dónde va mientras el video recargado todavía no llega ahí
  const pos = () => pendingAt ?? (compat ? offset : 0) + (vid.currentTime || 0);

  // ------------------------------------------------ controles visibles / ocultos
  // Visibles en pausa o al mover el mouse; reproduciendo se van a los 2.5 s (y el cursor también).
  let uiTimer;
  const keepUi = () => vid.paused || !menu.hidden || scrub != null || pc.matches(":hover");
  const hideLater = () => {
    clearTimeout(uiTimer);
    uiTimer = setTimeout(() => { if (keepUi()) hideLater(); else box.classList.remove("ui"); }, 2500);
  };
  const showUi = () => { box.classList.add("ui"); hideLater(); };
  box.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") showUi(); });
  box.addEventListener("pointerdown", (e) => { lastPointer = e.pointerType; }, true);
  // (tras un toque, el navegador manda un mouseleave de mentira: ese no cuenta)
  box.addEventListener("mouseleave", () => {
    if (lastPointer === "mouse" && !keepUi()) { clearTimeout(uiTimer); box.classList.remove("ui"); }
  });

  // ------------------------------------------------------------- reproducir
  const togglePlay = () => { if (vid.paused || vid.ended) vid.play().catch(() => {}); else vid.pause(); };
  const syncPlay = () => {
    const b = pcb("play");
    b.innerHTML = `<i class="bi bi-${vid.paused ? "play" : "pause"}-fill"></i>`;
    b.title = tr(vid.paused ? "pc.play" : "pc.pause");
    box.classList.toggle("paused", vid.paused);
  };
  vid.addEventListener("play", () => { syncPlay(); hideLater(); });
  vid.addEventListener("pause", () => { syncPlay(); clearTimeout(uiTimer); box.classList.add("ui"); });
  vid.addEventListener("click", () => {
    if (!menu.hidden) { closeMenu(); return; }
    // en pantallas táctiles el primer toque solo muestra los controles
    if (lastPointer !== "mouse" && !box.classList.contains("ui")) { showUi(); return; }
    togglePlay(); showUi();
  });
  vid.addEventListener("dblclick", () => toggleFs());

  // ----------------------------------------------------- barra de avance y tiempo
  const paint = () => {
    if (tok !== token) return;
    const t = scrub ?? pos();
    const f = dur ? Math.min(1, Math.max(0, t / dur)) : 0;
    doneEl.style.width = `${f * 100}%`;
    knobEl.style.left = `${f * 100}%`;
    timeEl.textContent = `${fmtDur(t)} / ${fmtDur(dur)}`;
    const ci = chap.at(t);
    chap.setCur(ci);
    const cname = ci >= 0 ? chap.name(ci) : "";
    if (chapEl.textContent !== cname) chapEl.textContent = cname;
    let end = 0;
    const br = vid.buffered;
    for (let i = 0; i < br.length; i++) if (br.start(i) <= vid.currentTime + 1) end = Math.max(end, br.end(i));
    bufEl.style.width = `${dur ? Math.min(100, ((compat ? offset : 0) + end) / dur * 100) : 0}%`;
  };
  let raf = 0;
  const loop = () => {
    if (box.classList.contains("ui")) paint();
    renderCues();
    raf = vid.paused ? 0 : requestAnimationFrame(loop);
  };
  vid.addEventListener("play", () => { if (!raf) raf = requestAnimationFrame(loop); });
  ["timeupdate", "progress", "seeked", "loadedmetadata", "pause"].forEach((ev) => vid.addEventListener(ev, paint));

  const seekTo = (t) => {
    t = Math.max(0, dur ? Math.min(dur - 0.3, t) : t);
    if (compat) startCompat(t, !vid.paused, pos());
    else if (pendingAt != null) pendingAt = t;            // todavía recargando: que llegue aquí
    else { try { vid.currentTime = t; } catch { /* todavía sin metadatos */ } }
    paint(); showUi();
  };
  const tAt = (x) => { const r = seekEl.getBoundingClientRect(); return dur * Math.min(1, Math.max(0, (x - r.left) / r.width)); };

  // Vista previa al pasar por la barra, como en YouTube: una sola imagen con cuadros chiquitos
  // del video. El servidor la arma la primera vez que abres el video y la guarda; mientras no
  // esté, la barra solo muestra el tiempo y se vuelve a preguntar cada tanto.
  const prevEl = $("#pc-prev");
  let board = null, boardT = null, boardWait = 3000;
  const loadBoard = async () => {
    const d = await api(`api/videos/${v.id}/board`).catch(() => null);
    if (tok !== token || d?.none) return;
    if (!d?.ready) {                  // la de este video se está haciendo: se pregunta seguido al principio
      boardT = setTimeout(loadBoard, boardWait);
      boardWait = Math.min(10000, boardWait * 1.3);
      return;
    }
    const img = new Image();
    img.onload = () => {
      if (tok !== token) return;
      board = d;
      prevEl.style.backgroundImage = `url("${d.src}")`;
      box.classList.add("board");
    };
    img.src = d.src;
  };
  if (v.has_video && dur) loadBoard();
  const showPrev = (t, x, r) => {
    if (!board) return;
    // más grande en pantalla completa, sin pasarse de lo que da la imagen
    const s = Math.min(1.5, Math.max(0.9, (box.clientWidth * 0.2) / Math.max(board.w, board.h)));
    const w = Math.round(board.w * s), h = Math.round(board.h * s);
    const i = Math.min(board.count - 1, Math.floor(t / board.every));
    Object.assign(prevEl.style, {
      width: `${w}px`, height: `${h}px`,
      backgroundSize: `${board.cols * w}px ${board.rows * h}px`,
      backgroundPosition: `${-(i % board.cols) * w}px ${-Math.floor(i / board.cols) * h}px`,
      left: `${Math.min(r.width - w / 2 - 2, Math.max(w / 2 + 2, x))}px`,     // + el borde
    });
  };
  seekEl.addEventListener("pointermove", (e) => {
    if (!dur) return;
    const r = seekEl.getBoundingClientRect(), t = tAt(e.clientX);
    const ci = chap.at(t);
    tip.textContent = ci >= 0 ? `${chap.name(ci)} · ${fmtDur(t)}` : fmtDur(t);
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.min(r.width - half, Math.max(half, e.clientX - r.left))}px`;
    showPrev(t, e.clientX - r.left, r);
    if (scrub != null) { scrub = t; paint(); }
  });
  seekEl.addEventListener("pointerdown", (e) => {
    if (!dur || e.button !== 0) return;
    seekEl.setPointerCapture(e.pointerId);
    scrub = tAt(e.clientX);
    seekEl.classList.add("drag");
    paint();
  });
  seekEl.addEventListener("pointerup", () => {
    if (scrub == null) return;
    const t = scrub;
    scrub = null;
    seekEl.classList.remove("drag");
    seekTo(t);
  });
  seekEl.addEventListener("pointercancel", () => { scrub = null; seekEl.classList.remove("drag"); paint(); });

  // ------------------------------------------------------------------ volumen
  vid.volume = Math.min(1, Math.max(0, +store.get("vt.vol", 1) || 0));
  vid.muted = !!store.get("vt.muted", false);
  const syncVol = () => {
    const m = vid.muted || vid.volume === 0, b = pcb("mute");
    b.innerHTML = `<i class="bi bi-volume-${m ? "mute" : vid.volume < 0.5 ? "down" : "up"}-fill"></i>`;
    b.title = tr(m ? "pc.unmute" : "pc.mute");
    vr.value = m ? 0 : vid.volume;
    vr.style.setProperty("--v", `${(m ? 0 : vid.volume) * 100}%`);
  };
  const toggleMute = () => { vid.muted = !vid.muted; if (!vid.muted && vid.volume === 0) vid.volume = 0.5; };
  vid.addEventListener("volumechange", () => { syncVol(); store.set("vt.vol", vid.volume); store.set("vt.muted", vid.muted); });
  vr.addEventListener("input", () => { vid.volume = +vr.value; vid.muted = +vr.value === 0; });
  syncVol();

  // ---------------------------------------------------------------- velocidad
  const setRate = (r) => { rateNow = r; vid.defaultPlaybackRate = r; vid.playbackRate = r; };
  vid.addEventListener("ratechange", () => { pcb("speed").textContent = `${vid.playbackRate}x`; });
  setRate(rateNow);
  pcb("speed").textContent = `${rateNow}x`;
  const stepRate = (d) => setRate(RATES[Math.min(RATES.length - 1, Math.max(0, RATES.indexOf(rateNow) + d))] ?? 1);

  // ------------------------------------------------------------------- menús
  let menuKind = null;
  const closeMenu = () => { menu.hidden = true; menuKind = null; $$(".pc-b.open", pc).forEach((b) => b.classList.remove("open")); };
  const openMenu = (kind, html) => {
    if (menuKind === kind) { closeMenu(); return; }
    closeMenu();
    menu.innerHTML = html;
    menu.style.maxHeight = `${Math.max(110, box.clientHeight - parseFloat(getComputedStyle(menu).bottom) - 10)}px`;   // que quepa en reproductores chicos
    menu.hidden = false;
    menuKind = kind;
    pcb(kind)?.classList.add("open");
    showUi();
  };
  const item = (attr, label, on) => `<button type="button" class="pc-item${on ? " on" : ""}" ${attr}><i class="bi bi-check2"></i>${esc(label)}</button>`;
  const speedMenu = () => `<div class="pc-mh">${tr("pc.speed")}</div>` +
    RATES.map((r) => item(`data-rate="${r}"`, r === 1 ? tr("pc.normal") : `${r}x`, r === vid.playbackRate)).join("") +
    `<div class="pc-sep"></div>` + item(`data-stats="1"`, tr("pc.stats"), !statsEl.hidden);
  const audioMenu = () => `<div class="pc-mh">${tr("pc.audio")}</div>` + audios.map((t) =>
    `<button type="button" class="pc-item${t.n === (audioSel ?? 0) ? " on" : ""}" data-audio="${t.n}"><i class="bi bi-check2"></i>`
    + `<span>${esc(audioLabel(t))}<small>${esc(audioDetail(t))}</small></span></button>`).join("");
  const ccMenu = () => `<div class="pc-mh">${tr("pc.cc").replace(/\s*\(.\)$/, "")}</div>` + (tracks.length
    ? item(`data-track="-1"`, tr("pc.cc_off"), !active) + tracks.map((t, i) => item(`data-track="${i}"`, trackLabel(t.info, i), active === t)).join("")
    : `<p class="pc-note"><b>${tr("pc.cc_none")}</b>${tr("pc.cc_hint")}</p>`)
    + (tracks.length ? `<div class="pc-mh">${tr("pc.cc_size")}</div><div class="pc-sizes">${CC_SIZES.map((z) =>
      `<button type="button" class="pc-size${z === ccSize ? " on" : ""}" data-size="${z}">${Math.round(z * 100)}%</button>`).join("")}</div>` : "");
  menu.addEventListener("click", (e) => {
    const sz = e.target.closest(".pc-size");
    if (sz) { setCcSize(+sz.dataset.size); return; }      // el menú se queda abierto para ir viendo el cambio
    const it = e.target.closest(".pc-item");
    if (!it) return;
    if (it.dataset.rate) setRate(+it.dataset.rate);
    if (it.dataset.track) chooseTrack(tracks[+it.dataset.track] || null);
    if (it.dataset.stats) toggleStats();
    if (it.dataset.audio) chooseAudio(+it.dataset.audio);
    closeMenu();
  });

  // --------------------------------------------------------------- subtítulos
  // El navegador solo carga el archivo; cuáles se ven en cada momento lo decide esto, con la
  // posición real del video (en el modo compatible el video empieza en otro punto: pos() lo
  // corrige). Así también suben cuando aparecen los controles.
  let tracks = [], active = null, cueList = [], maxDur = 0, shown = null, sampleUntil = 0, sampleT;
  let ccSize = CC_SIZES.includes(+store.get("vt.ccsize", 1)) ? +store.get("vt.ccsize", 1) : 1;
  box.style.setProperty("--cc", ccSize);
  // Al cambiar el tamaño se muestra un ejemplo un momento, si en ese instante no hay subtítulo.
  const setCcSize = (z) => {
    ccSize = z;
    store.set("vt.ccsize", z);
    box.style.setProperty("--cc", z);
    $$(".pc-size", menu).forEach((b) => b.classList.toggle("on", +b.dataset.size === z));
    if (subsBox.querySelector("span:not(.sample):not(.wait)")) return;
    subsBox.innerHTML = `<span class="sample">${tr("pc.cc_sample", { n: Math.round(z * 100) })}</span>`;
    shown = "sample";
    sampleUntil = Date.now() + 1600;
    clearTimeout(sampleT);
    sampleT = setTimeout(() => { shown = null; renderCues(); }, 1650);
  };
  const stepCcSize = (d) => setCcSize(CC_SIZES[Math.min(CC_SIZES.length - 1, Math.max(0, CC_SIZES.indexOf(ccSize) + d))]);
  // Los saltos de línea del archivo se juntan para que el texto corra a lo ancho y no quede
  // "en sándwich"; solo se respetan los que empiezan un diálogo con guion (- Hola. / - Adiós.).
  const flow = (node) => {
    const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) n.data = n.data.replace(/[ \t]*\n(?![ \t]*[-–—])[ \t]*/g, " ");
    return node;
  };
  // Los que traen "line:0" (letreros de los .ass de anime, \an8) van arriba.
  const isTop = (c) => typeof c.line === "number" && (c.snapToLines ? c.line >= 0 : c.line < 50);
  const loadCues = () => {
    const cl = active?.el.track.cues;
    cueList = cl ? Array.from(cl, (c) => ({ s: c.startTime, e: c.endTime, c, k: (isTop(c) ? "^" : "_") + c.text }))
      .sort((a, b) => a.s - b.s) : [];
    maxDur = cueList.reduce((m, x) => Math.max(m, x.e - x.s), 0);
    shown = null;
    renderCues();
  };
  const renderCues = () => {
    let key = "", act = [];
    if (active && active.el.readyState < 2) key = "wait";
    else if (active) {
      const t = pos();
      let lo = 0, hi = cueList.length;           // primer subtítulo que empieza después de t
      while (lo < hi) { const m = (lo + hi) >> 1; if (cueList[m].s <= t) lo = m + 1; else hi = m; }
      for (let i = lo - 1; i >= 0 && cueList[i].s >= t - maxDur; i--) if (cueList[i].e > t) act.unshift(cueList[i]);
      // el mismo texto dos veces a la vez (capas de un letrero) se muestra una sola vez, y la
      // llave es el texto: si el siguiente subtítulo dice lo mismo, la página no se toca
      if (act.length > 1) act = act.filter((x, i) => act.findIndex((y) => y.k === x.k) === i);
      key = act.map((x) => x.k).join("\u0001");
    }
    if (key === shown) return;
    if (!act.length && key !== "wait" && Date.now() < sampleUntil) return;   // dejar ver el ejemplo
    const before = shown;
    shown = key;
    if (key === "wait") { subsTop.textContent = ""; subsBox.innerHTML = `<span class="wait">${tr("pc.cc_loading")}</span>`; return; }
    // cada caja se rehace solo si lo suyo cambió (un letrero de arriba no se redibuja con cada diálogo)
    const part = (k, top) => (k || "").split("\u0001").filter((x) => x && (x[0] === "^") === top).join("\u0001");
    for (const [box, top] of [[subsTop, true], [subsBox, false]]) {
      if (before != null && before !== "wait" && before !== "sample" && part(before, top) === part(key, top)) continue;
      box.textContent = "";
      for (const x of act) {
        if ((x.k[0] === "^") !== top) continue;
        const line = document.createElement("span");
        try { line.append(x.c.getCueAsHTML()); } catch { line.textContent = x.c.text; }
        box.append(flow(line));
      }
    }
  };
  ["timeupdate", "seeked", "loadedmetadata"].forEach((ev) => vid.addEventListener(ev, renderCues));
  const syncCc = () => {
    const b = pcb("cc");
    b.innerHTML = `<i class="bi bi-badge-cc${active ? "-fill" : ""}"></i>`;
    b.classList.toggle("dim", !tracks.length);
    b.classList.toggle("on", !!active);
    b.title = tracks.length ? tr("pc.cc") : tr("pc.cc_none");
  };
  const chooseTrack = (t) => {
    for (const x of tracks) x.el.track.mode = "disabled";
    active = t;
    if (t) {
      t.el.track.mode = "hidden";          // el navegador la carga, pero no la dibuja
      store.set("vt.cc", t.info.lang || "on");
    } else {
      store.set("vt.cc", "");
    }
    loadCues();
    syncCc();
  };
  const toggleCc = () => {
    if (active) { chooseTrack(null); return; }
    if (!tracks.length) { openMenu("cc", ccMenu()); return; }
    const want = String(store.get("vt.cc", "") || LANG);
    chooseTrack(tracks.find((t) => t.info.lang === want) || tracks.find((t) => t.info.lang.slice(0, 2) === want.slice(0, 2)) || tracks[0]);
  };
  syncCc();
  api(`api/videos/${v.id}/subs`).then((d) => {
    if (tok !== token) return;
    tracks = (d.subs || []).map((info, i) => {
      const el = document.createElement("track");
      el.kind = "subtitles";
      el.label = trackLabel(info, i);
      if (/^[a-z]{2,3}(-|$)/i.test(info.lang)) el.srclang = info.lang;
      el.src = `subs/${v.id}/${info.key}.vtt`;
      vid.append(el);
      el.track.mode = "disabled";
      const t = { info, el };
      el.addEventListener("load", () => { if (active === t) loadCues(); });
      el.addEventListener("error", () => { if (active === t) { chooseTrack(null); toast(tr("pc.cc_error"), info.lang || "", true); } });
      return t;
    });
    // si la última vez los dejaste prendidos, se prenden solos en el mismo idioma
    const pref = String(store.get("vt.cc", "") || "");
    if (pref && tracks.length) {
      chooseTrack(tracks.find((t) => t.info.lang === pref) || tracks.find((t) => t.info.lang.slice(0, 2) === pref.slice(0, 2))
        || (pref === "on" ? tracks[0] : null));
    }
    syncCc();
  }).catch(() => {});
  // pistas que el navegador saque por su cuenta del archivo: apagadas, para no verlas dos veces
  vid.addEventListener("loadedmetadata", () => {
    for (const tt of vid.textTracks) if (!tracks.some((t) => t.el.track === tt)) tt.mode = "disabled";
  });

  // ------------------------------------------------- pantalla completa e imagen en imagen
  const toggleFs = () => {
    if (fsEl()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else if (fsRoot.requestFullscreen) fsRoot.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    else if (fsRoot.webkitRequestFullscreen) fsRoot.webkitRequestFullscreen();
    else if (vid.webkitEnterFullscreen) vid.webkitEnterFullscreen();     // iPhone: el reproductor del sistema
  };
  // los avisos viven fuera del reproductor: en pantalla completa se meten en él para que se vean
  const toastHost = $("#toasts");
  const onFs = () => {
    const on = fsEl() === fsRoot, b = pcb("fs");
    box.classList.toggle("fs", on);
    (on ? box : document.body).appendChild(toastHost);
    b.innerHTML = `<i class="bi bi-fullscreen${on ? "-exit" : ""}"></i>`;
    b.title = tr(on ? "pc.fs_exit" : "pc.fs");
  };
  document.addEventListener("fullscreenchange", onFs);
  document.addEventListener("webkitfullscreenchange", onFs);
  onFs();         // si vienes del video anterior en pantalla completa, este ya arranca así
  const togglePip = () => {
    (document.pictureInPictureElement ? document.exitPictureInPicture() : vid.requestPictureInPicture()).catch(() => {});
  };

  pc.addEventListener("click", (e) => {
    // tras un clic con el mouse el botón suelta el foco, para que la barra espaciadora pause
    if (e.detail) e.target.closest("button")?.blur();
    const b = e.target.closest("[data-pc]");
    if (!e.target.closest(".pc-menu") && !(b && ["speed", "cc", "audio"].includes(b.dataset.pc))) closeMenu();
    if (!b) return;
    const k = b.dataset.pc;
    if (k === "play") togglePlay();
    else if (k === "mute") toggleMute();
    else if (k === "speed") openMenu("speed", speedMenu());
    else if (k === "cc") openMenu("cc", ccMenu());      // idioma y tamaño; la tecla c los prende y apaga directo
    else if (k === "audio") openMenu("audio", audioMenu());
    else if (k === "pip") togglePip();
    else if (k === "fs") toggleFs();
    else if (k === "loop") toggleLoop();
  });

  // ------------------------------------------------------------ cargando…
  let spinT;
  vid.addEventListener("waiting", () => { clearTimeout(spinT); spinT = setTimeout(() => box.classList.add("wait"), 350); });
  ["playing", "canplay", "seeked", "pause", "error", "emptied"].forEach((ev) =>
    vid.addEventListener(ev, () => { clearTimeout(spinT); box.classList.remove("wait"); }));

  // ------------------------------------------------ nativo / modo compatible
  // ------------------------------------------------------------- bucle (r)
  // Se queda prendido para los siguientes videos, como la reproducción automática (que no
  // avanza mientras el bucle esté prendido). En modo nativo lo hace el navegador, sin corte;
  // en modo compatible el video no se puede rebobinar, así que al terminar se pide desde 0.
  let looping = store.get("vt.loop", false);
  const syncLoop = () => {
    const lb = pcb("loop");
    vid.loop = looping && !compat;
    lb.classList.toggle("on", looping);
    lb.setAttribute("aria-pressed", String(looping));
    lb.title = tr(looping ? "pc.loop_off" : "pc.loop");
  };
  const toggleLoop = () => {
    looping = !looping;
    store.set("vt.loop", looping);
    syncLoop();
  };

  const markCompat = () => { btn.classList.toggle("on", compat); box.classList.toggle("compat", compat); syncLoop(); };

  // Cada arranque invalida a los anteriores: una respuesta lenta de un arranque viejo ya no
  // pisa a uno nuevo (antes podía dejar el video de un punto con el contador de otro).
  let gen = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function startCompat(t, play = true, from = null) {
    const my = ++gen;
    pendingAt = t;            // mientras el servidor contesta, varios saltos seguidos se suman
    compat = true;
    markCompat();
    // Copiando el video, el stream arranca en un keyframe antes de t (hasta varios segundos) y
    // el servidor dice en cuál: se le pide exactamente el mismo t que al stream. Sin ese dato
    // el contador y los subtítulos se desfasarían, así que se reintenta en vez de suponer t.
    // Al adelantar se manda también de dónde vienes: si el keyframe quedara antes, el servidor
    // se va al siguiente y contesta con el nuevo t.
    let at = t.toFixed(3), start = null;
    const after = from != null && t > from ? `&after=${from.toFixed(3)}` : "";
    for (let i = 0; start == null && i < 6; i++) {
      if (i) { box.classList.add("wait"); await sleep(Math.min(5000, 1000 * i)); }
      if (my !== gen || tok !== token) return;
      try {
        const d = await api(`api/videos/${v.id}/seekpoint?t=${at}${after}${audioQ()}`);
        start = d.start;
        if (d.t != null) at = d.t.toFixed(3);
      } catch { /* reintenta */ }
      if (my !== gen || tok !== token) return;
    }
    if (start == null) { start = t; toast(tr("play.offset"), tr("play.offset_sub"), true); }
    offset = start;
    pendingAt = null;
    vid.src = `media/${v.id}/compat?t=${at}${audioQ()}`;
    paint();
    renderCues();
    if (play) vid.play().catch(() => {});
  }
  let reloads = 0;
  function startNative(t, play = true) {
    const my = ++gen;
    compat = false;
    offset = 0;
    markCompat();
    pendingAt = t > 0 ? t : null;
    vid.src = `media/${v.id}${reloads ? `?r=${reloads}` : ""}`;
    if (t > 0) vid.addEventListener("loadedmetadata", () => {
      if (my !== gen) return;
      try { vid.currentTime = pendingAt ?? t; } catch { /* nada */ }
      pendingAt = null;
    }, { once: true });
    if (play) vid.play().catch(() => {});
  }

  vid.addEventListener("error", () => {
    if (tok !== token || !vid.getAttribute("src")) return;
    if (!compat) {
      toast(tr("play.format"), tr("play.format_sub"), false, "bi-magic");
      stayCompat = true;
      startCompat(resumeAt);
    } else {
      toast(tr("play.fail"), tr("play.fail_sub"), true);
    }
  });
  vid.addEventListener("timeupdate", () => {
    if (alive && Date.now() - lastSave > 4000) { lastSave = Date.now(); saveProgress(v.id, pos(), dur); }
  });
  // al salir del video se vacía el reproductor: lo que llegue después ya no cuenta como avance
  vid.addEventListener("pause", () => { if (alive) saveProgress(v.id, pos(), dur); });
  vid.addEventListener("ended", () => {
    saveProgress(v.id, dur, dur);
    if (looping) {            // en nativo el navegador ya da la vuelta solo; esto es para el modo compatible
      if (compat) startCompat(0);
      else { vid.currentTime = 0; vid.play().catch(() => {}); }
      return;
    }
    if (next && store.get("vt.autonext", true)) location.hash = `#/v/${next.id}`;
  });
  btn.addEventListener("click", () => {
    const t = pos();
    stayCompat = !compat;
    if (compat) audioSel = null;          // en nativo solo suena la primera pista
    compat ? startNative(t, !vid.paused) : startCompat(t, !vid.paused);
  });

  // Cambiar de pista sigue desde donde ibas (copiando el video, desde el keyframe anterior: se
  // repiten unos segundos). El idioma elegido se recuerda para los siguientes videos.
  const chooseAudio = (n) => {
    const t = audios[n];
    if (!t) return;
    store.set("vt.audiolang", t.lang || "");
    if (n === (audioSel ?? 0)) return;
    const at = pos(), play = !vid.paused;
    audioSel = n || null;
    if (audioSel == null && !stayCompat) startNative(at, play);
    else startCompat(at, play);
  };

  // Vigilante: si la reproducción se congela sin que la hayas pausado, vuelve a pedir el video
  // donde iba. Si siguen llegando datos (disco lento) solo espera: recargar tiraría lo que ya
  // bajó y empezaría de cero, que era lo que hacía el ciclo de "carga, arranca, vuelve a
  // cargar". Cada recarga seguida espera el doble (10 s, 20 s, 40 s…). Al modo compatible
  // solo cambia si dos veces el navegador tiene el video cargado por delante y aun así no
  // avanza (algo del archivo que no sabe leer); si lo que falta son datos, no ayudaría.
  // Además avisa al servidor cada 4 s que el video va corriendo: así el análisis y las
  // miniaturas de fondo esperan y no le quitan disco ni CPU.
  let lastT = -1, movedAt = Date.now(), dataAt = Date.now(), bufEnd = 0, patience = 10000, calmAt = Date.now();
  let beat = 0, jams = 0;
  const bufferedEnd = () => { const b = vid.buffered; return b.length ? b.end(b.length - 1) : 0; };
  const aheadOf = (t) => {               // segundos ya cargados a partir de t
    const b = vid.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.1 && b.end(i) > t) return b.end(i) - t;
    return 0;
  };
  vid.addEventListener("progress", () => { dataAt = Date.now(); });
  vid.addEventListener("seeking", () => { movedAt = Date.now(); });
  const beatNow = () => api("api/playing", { method: "POST" }).catch(() => {});
  vid.addEventListener("playing", beatNow);
  const watchdog = setInterval(() => {
    if (tok !== token || !vid.getAttribute("src")) return;
    const now = Date.now(), t = vid.currentTime, running = !vid.paused && !vid.ended;
    if (running && ++beat % 4 === 0) beatNow();
    if (!running || Math.abs(t - lastT) > 0.05) {
      lastT = t;
      movedAt = now;
      if (running && now - calmAt > 60000) { patience = 10000; jams = 0; }   // un minuto sin problemas
      return;
    }
    const be = bufferedEnd();
    if (Math.abs(be - bufEnd) > 0.05) { bufEnd = be; dataAt = now; }
    const stuck = now - movedAt, quiet = now - dataAt;
    const jammed = !vid.seeking && stuck > 8000 && (vid.readyState >= 3 || aheadOf(t) > 3);   // tiene con qué seguir y no sigue
    if (!jammed && !(stuck > patience && quiet > patience) && stuck < 60000) return;
    const at = pos();
    movedAt = dataAt = calmAt = now;
    patience = Math.min(patience * 2, 60000);
    reloads++;
    if (!compat && jammed && ++jams >= 2) {
      toast(tr("play.stuck_many"), tr("play.stuck_many_sub"), false, "bi-magic");
      stayCompat = true;
      startCompat(at);
    } else {
      toast(tr("play.stuck"), tr("play.stuck_sub", { t: fmtDur(at) }), false, "bi-arrow-repeat");
      compat ? startCompat(at) : startNative(at);
    }
  }, 1000);
  // --------------------------------------------------- estadísticas (tecla i)
  // Para saber de dónde sale un tirón: si el navegador tira cuadros, si el búfer se vacía o si
  // es la pantalla (un video de 23.976 fps en un monitor de 60 Hz nunca avanza del todo parejo).
  let statsT = null, hz = 0, hzRaf = 0;
  const drops = [];
  const COPY_VC = new Set(["h264", "vp9", "av1"]);   // los que el modo compatible copia sin recodificar
  const drawStats = () => {
    if (tok !== token) return;
    let q = null;
    try { q = vid.getVideoPlaybackQuality(); } catch { /* navegador viejo */ }
    const now = Date.now();
    if (q) { drops.push([now, q.droppedVideoFrames]); while (now - drops[0][0] > 10500) drops.shift(); }
    const fps = v.fps || 0;
    const row = (k, val) => val ? `<div><b>${tr(k)}</b><span>${val}</span></div>` : "";
    const mode = !compat ? tr("ps.native")
      : `${tr(COPY_VC.has(v.vcodec) ? "ps.compat_copy" : "ps.compat_enc")} · ${tr("ps.from", { t: fmtDur(offset) })}`;
    const cadence = hz && fps && Math.abs(hz / fps - Math.round(hz / fps)) > 0.04
      ? `<small>${tr("ps.cadence", { fps: +fps.toFixed(3), hz })}</small>` : "";
    const ahead = aheadOf(vid.currentTime);
    const running = !vid.paused && !vid.ended;
    statsEl.innerHTML = `<div class="pst-h">${tr("ps.title")}<button type="button" class="pst-x" title="${tr("ps.close")}"><i class="bi bi-x-lg"></i></button></div>`
      + row("ps.mode", esc(mode))
      + row("ps.video", esc([vid.videoWidth ? `${vid.videoWidth}×${vid.videoHeight}` : "", v.vcodec ? codec(v.vcodec) : "", fps ? `${+fps.toFixed(3)} fps` : ""].filter(Boolean).join(" · ")))
      + row("ps.audio", audios[audioSel ?? 0] ? esc(`${audioLabel(audios[audioSel ?? 0])} · ${audioDetail(audios[audioSel ?? 0])}`) : v.acodec ? esc(codec(v.acodec)) : "")
      + row("ps.screen", hz ? `${hz} Hz${cadence}` : "…")
      + row("ps.frames", q ? tr("ps.frames_v", { d: q.droppedVideoFrames, n: q.totalVideoFrames, l: q.droppedVideoFrames - drops[0][1] }) : "")
      + row("ps.buffer", tr("ps.buffer_v", { s: ahead.toFixed(1) }) + (running && now - dataAt > 3000 && ahead < 2 ? ` · ${tr("ps.nodata")}` : ""))
      + row("ps.reloads", String(reloads))
      + row("ps.subs", active ? esc(tr("ps.subs_v", { name: trackLabel(active.info, tracks.indexOf(active)), n: cueList.length })) : tr("pc.cc_off"));
  };
  const toggleStats = () => {
    const on = statsEl.hidden;
    statsEl.hidden = !on;
    clearInterval(statsT);
    cancelAnimationFrame(hzRaf);
    if (!on) return;
    let n = 0, t0 = performance.now();
    const count = (ts) => {                       // cuántas veces por segundo dibuja la pantalla
      n++;
      if (ts - t0 >= 1000) { hz = Math.round(n * 1000 / (ts - t0)); n = 0; t0 = ts; }
      hzRaf = requestAnimationFrame(count);
    };
    hzRaf = requestAnimationFrame(count);
    drawStats();
    statsT = setInterval(drawStats, 1000);
  };
  statsEl.addEventListener("click", (e) => { if (e.target.closest(".pst-x")) toggleStats(); });

  vid.addEventListener("pause", () => { if (thumbWait.length) { clearTimeout(thumbWaitT); thumbWaitT = setTimeout(flushThumbs, 13000); } pumpThumbs(); });

  // ---------------------------------------------------------------- capítulos
  // Marcas en la barra; b agrega uno donde vas y pide el nombre en el mismo reproductor (también
  // en pantalla completa). El capítulo se guarda de inmediato, aunque no le pongas nombre.
  const drawMarks = () => {
    marksEl.innerHTML = dur ? chap.list.filter((c) => c.t > 0.5 && c.t < dur - 0.5)
      .map((c) => `<i style="left:${(c.t / dur * 100).toFixed(3)}%"></i>`).join("") : "";
  };
  chap.on((why) => { if (why !== "title") drawMarks(); paint(); });
  let marking = null;          // tiempo del capítulo al que se le está poniendo nombre
  function mark() {
    const t = Math.round(pos() * 10) / 10;
    const near = chap.list.find((c) => Math.abs(c.t - t) < 1);     // uno a menos de 1 s: se renombra ese
    if (!near) chap.set([...chap.list, { t, title: "" }]);
    const i = chap.list.findIndex((c) => c.t === (near ? near.t : t));
    marking = chap.list[i].t;
    $("#pmark-t").textContent = fmtDur(marking);
    markIn.value = chap.list[i].title;
    markIn.placeholder = chap.name(i);
    markForm.hidden = false;
    markIn.focus({ preventScroll: true });
    markIn.select();
  }
  const closeMark = (save) => {
    if (marking == null) return;
    const t = marking;
    marking = null;
    markForm.hidden = true;
    if (save && markIn.value.trim() !== (chap.list.find((c) => c.t === t)?.title || "")) {
      chap.set(chap.list.map((c) => (c.t === t ? { t, title: markIn.value } : c)), "title");
      const li = $(`#ch-list .ch[data-i="${chap.list.findIndex((c) => c.t === t)}"] .ch-name`);
      if (li) li.value = markIn.value.trim();
    }
    if (document.activeElement === markIn) markIn.blur();
  };
  markForm.addEventListener("submit", (e) => { e.preventDefault(); closeMark(true); });
  markIn.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closeMark(false); } });
  markIn.addEventListener("blur", () => closeMark(true));
  // Ctrl + ←: al inicio del capítulo (o al anterior si acabas de entrar) · Ctrl + →: al siguiente
  const jumpChap = (dir) => {
    const L = chap.list;
    if (!L.length) return false;
    const t = pos(), i = chap.at(t);
    const to = dir < 0 ? (i >= 0 && t - L[i].t > 2 ? L[i].t : i > 0 ? L[i - 1].t : 0)
      : i + 1 < L.length ? L[i + 1].t : null;
    if (to == null) return false;
    seekTo(to);
    return true;
  };

  // ------------------------------------------------------------------ teclado
  // k / espacio: pausa · f: pantalla completa · m: silencio · c: subtítulos · t: modo cine · i: estadísticas · r: bucle
  // b: marcar un capítulo aquí · Ctrl + ← →: capítulo anterior / siguiente
  // ← →: 5 s · j l: 10 s · < >: velocidad · + -: tamaño de subtítulos · 0–9: saltar a 0 %–90 %
  const keys = (e) => {
    if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      if (!jumpChap(e.key === "ArrowLeft" ? -1 : 1)) return false;
      showUi();
      return true;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === "Escape" && !menu.hidden) closeMenu();
    else if (k === " " || k === "k") togglePlay();
    else if (k === "f") toggleFs();
    else if (k === "m") toggleMute();
    else if (k === "c") toggleCc();
    else if (k === "i") toggleStats();
    else if (k === "r") toggleLoop();
    else if (k === "b") mark();
    else if (k === "+" || k === "=" || k === "-") stepCcSize(k === "-" ? -1 : 1);
    else if (k === "ArrowLeft" || k === "j") seekTo(pos() - (k === "j" ? 10 : 5));
    else if (k === "ArrowRight" || k === "l") seekTo(pos() + (k === "l" ? 10 : 5));
    else if (k === ">" || k === "<") stepRate(k === ">" ? 1 : -1);
    else if (/^[0-9]$/.test(k) && dur) seekTo(dur * +k / 10);
    else return false;
    showUi();
    return true;
  };
  current = { id: v.id, pos, keys, seekTo, mark };

  const p = progress[v.id];
  const resumeAt = p && dur && p[0] > 10 && p[0] < dur - 10 ? p[0] : 0;
  if (resumeAt) toast(tr("play.resume", { t: fmtDur(resumeAt) }), tr("play.resume_sub"), false, "bi-skip-forward");
  syncPlay();
  paint();
  const audioReady = api(`api/videos/${v.id}/audio`).then((d) => d.tracks || []).catch(() => []);
  audioReady.then((list) => {
    if (tok !== token) return;
    audios = list;
    pcb("audio").hidden = audios.length < 2;
  });
  const begin = (n) => {
    audioSel = n || null;
    v.native && audioSel == null ? startNative(resumeAt) : startCompat(resumeAt);
  };
  const prefLang = store.get("vt.audiolang", "");
  if (!prefLang) begin(0);
  else {
    Promise.race([audioReady, sleep(2000).then(() => [])]).then((list) => {
      if (tok !== token) return;
      const hit = list.length > 1 ? list.find((t) => t.lang === prefLang) : null;
      begin(hit ? hit.n : 0);
      if (hit?.n) toast(tr("pc.audio_auto", { name: audioLabel(hit) }), tr("pc.audio_auto_sub"), false, "bi-translate");
    });
  }

  cleanup = () => {
    clearInterval(watchdog);
    clearInterval(statsT);
    clearTimeout(boardT);
    cancelAnimationFrame(hzRaf);
    clearTimeout(uiTimer);
    if (vid.currentTime) saveProgress(v.id, pos(), dur);
    alive = false;
    cancelAnimationFrame(raf);
    document.removeEventListener("fullscreenchange", onFs);
    document.removeEventListener("webkitfullscreenchange", onFs);
    document.body.appendChild(toastHost);     // la pantalla completa se queda: route() decide
    vid.pause();
    vid.removeAttribute("src");
    vid.load();
    current = null;
  };
}

// Actualiza título y miniatura de un video en todo lo que esté en pantalla
function patchVideo(v) {
  $$(`[data-title-id="${v.id}"]`).forEach((el) => { el.textContent = v.title; });
  $$(`img[data-id="${v.id}"]`).forEach((img) => { img.dataset.src = thumbUrl(v); if (img.getAttribute("src")) img.src = thumbUrl(v); });
  const vid = $("#player");
  if (vid && current?.id === v.id) { vid.poster = thumbUrl(v); document.title = `${v.title} · ${NAME}`; }
}

// --------------------------------------------------------------- editor ---
const KW = /\b(official|oficial|video|v[ií]deo|videoclip|lyrics?|letra|audio|hd|hq|uhd|4k|8k|\d{3,4}p|\d{2,3}\s?fps|remaster(?:ed)?|visuali[sz]er|mv|pv|m\/v|explicit|clean|uncensored|subtitulad[oa]|subs?)\b/i;
function suggestTitle(s) {
  let t = s.replace(/_+/g, " ");
  t = t.replace(/\s*[([【「]([^)\]】」]*)[)\]】」]/g, (m, inner) => (KW.test(inner) ? " " : m));
  t = t.replace(/\s*[|｜]\s*[^|｜]*$/, (m) => (KW.test(m) ? "" : m));
  t = t.replace(/\s+(official\s+(music\s+)?video|music\s+video|video\s+oficial|lyric\s+video|official\s+audio)\s*$/i, "");
  t = t.replace(/\s{2,}/g, " ").replace(/^[\s\-–—.]+|[\s\-–—.]+$/g, "");
  return t || s;
}

function closeModal() {
  modal.classList.add("d-none");
  modal.innerHTML = "";
  document.body.classList.remove("locked");
}

async function openEditor(id) {
  let v;
  try { v = (await api(`api/videos/${id}`)).video; } catch (err) { toast(tr("ed.open_fail"), err.message, true); return; }
  const live = current && current.id === id ? current : null;
  const dur = v.duration || 0, fps = v.fps || 30, step = 1 / fps;
  let mode = v.thumb_mode;
  let t = v.thumb_time ?? (live ? live.pos() : dur * 0.2);
  let hasUpload = v.thumb_mode === "custom", uploadVer = 0, stripDone = false;
  const can = { auto: v.has_video, time: v.has_video, cover: v.cover, custom: true };
  if (!can[mode]) mode = v.cover ? "cover" : "custom";

  const chip = (k, label) => `<input type="radio" name="tmode" id="tm-${k}" value="${k}" ${mode === k ? "checked" : ""} ${can[k] ? "" : "disabled"}>
    <label class="chip" for="tm-${k}">${label}</label>`;

  modal.innerHTML = `<form class="editor" id="editor" autocomplete="off">
    <div class="ed-head">
      <div><h3>${tr("ed.title")}</h3><p>${esc(v.name)}</p></div>
      <button type="button" class="icon-btn" data-close title="${tr("close")}"><i class="bi bi-x-lg"></i></button>
    </div>

    <label class="lab" for="ed-title">${tr("ed.label_title")}</label>
    <div class="line-input">
      <input id="ed-title" maxlength="300" value="${esc(v.title)}" placeholder="${esc(v.original)}">
      <button type="button" class="txt-btn" id="ed-clean" title="${tr("ed.clean_tip")}">${tr("ed.clean")}</button>
      <button type="button" class="txt-btn" id="ed-orig" title="${tr("ed.orig_tip")}">${tr("ed.orig")}</button>
    </div>

    <span class="lab">${tr("ed.label_thumb")}</span>
    <div class="chips">
      ${chip("auto", tr("ed.auto"))}
      ${chip("time", tr("ed.time"))}
      ${chip("cover", tr("ed.cover"))}
      ${chip("custom", tr("ed.custom"))}
    </div>

    <div class="ed-grid">
      <div class="ed-preview" id="ed-box"><img id="ed-img" alt=""><div class="spinner"></div>
        ${dur ? `<span class="dur">${fmtDur(dur)}</span>` : ""}</div>
      <div class="ed-side">
        <div data-pane="auto"><p class="ed-note">${tr("ed.auto_note")}</p></div>
        <div data-pane="cover"><p class="ed-note">${tr("ed.cover_note")}</p></div>
        <div data-pane="custom">
          <label class="drop" id="ed-drop"><i class="bi bi-image"></i>
            <b>${tr("ed.drop")}</b><small>${tr("ed.drop_sub")}</small>
            <input type="file" id="ed-file" accept="image/*"></label>
        </div>
        <div data-pane="time">
          <div class="ed-time"><output id="ed-t">${fmtClock(t)}</output><small>${tr("ed.of", { d: fmtDur(dur) })}</small></div>
          <input type="range" id="ed-range" min="0" max="${dur}" step="${step.toFixed(4)}" value="${t}" aria-label="${tr("ed.range")}" style="width:100%">
          <div class="steps">
            <button type="button" class="chip plain" data-step="-1">« 1 s</button>
            <button type="button" class="chip plain" data-step="${-step}" title="${tr("ed.frame_prev_tip")}">${tr("ed.frame_prev")}</button>
            <button type="button" class="chip plain" data-step="${step}" title="${tr("ed.frame_next_tip")}">${tr("ed.frame_next")}</button>
            <button type="button" class="chip plain" data-step="1">1 s »</button>
          </div>
          ${live ? `<button type="button" class="chip" id="ed-live">${tr("ed.live")}</button>` : ""}
        </div>
      </div>
    </div>
    <div data-pane="time"><div class="strip" id="ed-strip"></div></div>

    <div class="actions">
      <button type="button" class="txt-btn left" id="ed-reset" title="${tr("ed.reset_tip")}">${tr("ed.reset")}</button>
      <button type="button" class="txt-btn" data-close>${tr("ed.cancel")}</button>
      <button type="submit" class="btn" id="ed-save">${tr("ed.save")}</button>
    </div>
  </form>`;
  modal.classList.remove("d-none");
  document.body.classList.add("locked");

  const box = $("#ed-box"), img = $("#ed-img"), range = $("#ed-range"), title = $("#ed-title");

  const previewUrl = () => {
    if (mode === "time") return `api/videos/${id}/frame?t=${t.toFixed(3)}&w=640`;
    if (mode === "custom") return hasUpload ? `api/videos/${id}/thumbnail?mode=custom&u=${uploadVer}` : null;
    return `api/videos/${id}/thumbnail?mode=${mode}`;
  };
  let pTimer = null;
  function preview(now = false) {
    clearTimeout(pTimer);
    pTimer = setTimeout(() => {
      const url = previewUrl() || thumbUrl(v);
      if (img.dataset.url === url) return;
      img.dataset.url = url;
      box.classList.add("loading");
      const pre = new Image();
      pre.onload = () => { if (img.dataset.url === url) { img.src = url; box.classList.remove("loading"); } };
      pre.onerror = () => box.classList.remove("loading");
      pre.src = url;
    }, now ? 0 : 160);
  }
  function setT(val, now = false) {
    t = Math.max(0, Math.min(dur || val, val));
    range.value = t;
    $("#ed-t").textContent = fmtClock(t);
    $$("#ed-strip button").forEach((b) => b.classList.toggle("sel", Math.abs(+b.dataset.t - t) < 0.05));
    preview(now);
  }
  function buildStrip() {
    if (stripDone || !dur) return;
    stripDone = true;
    const n = 12;
    $("#ed-strip").innerHTML = Array.from({ length: n }, (_, i) => {
      const tt = Math.round(((i + 0.5) * dur / n) * 1000) / 1000;
      return `<button type="button" data-t="${tt}" title="${fmtDur(tt)}"><img data-src="api/videos/${id}/frame?t=${tt.toFixed(3)}&w=256" alt=""><span>${fmtDur(tt)}</span></button>`;
    }).join("");
  }
  function setMode(m) {
    mode = m;
    $$("[data-pane]", modal).forEach((p) => { p.style.display = p.dataset.pane === m ? "" : "none"; });
    if (m === "time") buildStrip();
    preview(true);
  }
  async function upload(file) {
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast(tr("ed.not_image"), file.name, true); return; }
    const fd = new FormData();
    fd.append("image", file);
    box.classList.add("loading");
    try {
      await api(`api/videos/${id}/upload`, { method: "POST", body: fd });
      hasUpload = true;
      uploadVer++;
      $("#tm-custom").checked = true;
      setMode("custom");
    } catch (err) {
      box.classList.remove("loading");
      toast(tr("ed.upload_fail"), err.message, true);
    }
  }

  $$("input[name=tmode]", modal).forEach((r) => r.addEventListener("change", () => setMode(r.value)));
  range.addEventListener("input", () => setT(+range.value));
  $$("[data-step]", modal).forEach((b) => b.addEventListener("click", () => setT(t + +b.dataset.step)));
  $("#ed-strip").addEventListener("click", (e) => { const b = e.target.closest("button[data-t]"); if (b) setT(+b.dataset.t, true); });
  $("#ed-live")?.addEventListener("click", () => setT(live.pos(), true));
  $("#ed-clean").addEventListener("click", () => { title.value = suggestTitle(title.value || v.original); title.focus(); });
  $("#ed-orig").addEventListener("click", () => { title.value = v.original; title.focus(); });
  $("#ed-file").addEventListener("change", (e) => upload(e.target.files[0]));
  const drop = $("#ed-drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); upload(e.dataTransfer.files[0]); });

  async function save(body) {
    const btn = $("#ed-save");
    btn.disabled = true;
    try {
      const r = await api(`api/videos/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      closeModal();
      patchVideo(r.video);
      toast(tr("ed.saved"), r.video.title);
      if (!current) refreshView?.();
    } catch (err) {
      btn.disabled = false;
      toast(tr("ed.save_fail"), err.message, true);
    }
  }
  $("#editor").addEventListener("submit", (e) => {
    e.preventDefault();
    if (mode === "custom" && !hasUpload) { toast(tr("ed.missing"), tr("ed.missing_sub"), true); return; }
    const tv = title.value.trim();
    const body = { title: tv === v.original ? "" : tv, thumb_mode: mode };
    if (mode === "time") body.thumb_time = t;
    save(body);
  });
  $("#ed-reset").addEventListener("click", () => {
    if (confirm(tr("ed.reset_confirm"))) {
      save({ title: "", thumb_mode: v.cover ? "cover" : "auto" });
    }
  });

  setT(t);
  setMode(mode);
  title.focus();
  title.select();
}

modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-close]")) closeModal(); });

// -------------------------------------------------------------- ajustes ---
// Cambia la imagen de fondo de la página al momento, sin recargar.
function applyFondo(url) {
  const art = $(".bgart");
  art.style.backgroundImage = url ? `url("${url}")` : "";
  document.body.classList.toggle("has-bg", !!url);
}

async function openSettings() {
  let st, fd;
  try { [st, fd] = await Promise.all([api("api/settings"), api("api/fondo")]); }
  catch (err) { toast(tr("st.open_fail"), err.message, true); return; }
  let cur = "", shown = "";
  modal.innerHTML = `<form class="editor settings" id="st-form" autocomplete="off">
    <div class="ed-head">
      <div><h3>${tr("st.title")}</h3><p>${tr("st.sub")}</p></div>
      <button type="button" class="icon-btn" data-close title="${tr("close")}"><i class="bi bi-x-lg"></i></button>
    </div>

    <label class="lab" for="st-path">${tr("st.folder")}</label>
    <p class="ed-note" id="st-now"></p>
    <div class="line-input">
      <input id="st-path" placeholder="${esc(tr("st.path_ph"))}" spellcheck="false">
      <button type="submit" class="txt-btn" title="${tr("st.go_tip")}">${tr("st.go")}</button>
    </div>
    <div class="picker" id="st-list"></div>
    <div class="actions">
      <span class="left st-info" id="st-info"></span>
      <button type="button" class="btn" id="st-use">${tr("st.use")}</button>
    </div>

    <span class="lab">${tr("bg.label")}</span>
    <div class="bg-row">
      <div class="bg-prev" id="bg-prev"><span class="bg-tag" id="bg-tag"></span></div>
      <div class="bg-side">
        <label class="drop" id="bg-drop"><i class="bi bi-image"></i>
          <b>${tr("bg.drop")}</b><small>${tr("bg.drop_sub", { mb: fd.max_mb })}</small>
          <input type="file" id="bg-file" accept="image/jpeg,image/png,image/webp,image/gif,image/bmp"></label>
        <div class="chips bg-chips">
          <button type="button" class="chip" id="bg-flat" title="${tr("bg.flat_tip")}">${tr("bg.flat")}</button>
          <button type="button" class="chip plain" id="bg-reset" title="${tr("bg.reset_tip")}"><i class="bi bi-x-circle"></i> ${tr("bg.reset")}</button>
        </div>
      </div>
    </div>
    <p class="ed-note bg-msg" id="bg-msg"></p>

    <span class="lab">${tr("st.progress")}</span>
    <div class="st-row">
      <p class="ed-note" id="st-prog"></p>
      <button type="button" class="chip" id="st-clear"><i class="bi bi-eraser"></i> ${tr("st.progress_clear")}</button>
    </div>

    <span class="lab">${tr("st.boards")}</span>
    <div class="st-row">
      <p class="ed-note" id="st-boards"><i class="bi bi-arrow-repeat spin"></i></p>
      <button type="button" class="chip" id="st-boards-clear" disabled><i class="bi bi-trash3"></i> ${tr("st.boards_clear")}</button>
    </div>
  </form>`;
  modal.classList.remove("d-none");
  document.body.classList.add("locked");

  const list = $("#st-list"), input = $("#st-path"), use = $("#st-use");
  $("#st-now").innerHTML = st.library
    ? `${tr("st.now")} <b>${esc(st.library)}</b>${st.ok ? "" : ` · <em>${tr("st.missing")}</em>`}`
    : tr("st.none");
  const progText = () => {
    const n = progressCount();
    $("#st-prog").textContent = n ? tn("st.progress_n", n) : tr("st.progress_none");
    $("#st-clear").disabled = !n;
  };
  progText();

  async function go(path) {
    list.classList.add("loading");
    let d;
    try { d = await api(`api/fs?path=${encodeURIComponent(path)}`); } catch (err) {
      list.classList.remove("loading");
      toast(tr("st.dir_fail"), err.message, true);
      return;
    }
    list.classList.remove("loading");
    cur = d.path;
    shown = d.display;
    input.value = d.display;
    const rows = [];
    if (d.parent !== null) rows.push(`<button type="button" class="pick up" data-path="${esc(d.parent)}"><i class="bi bi-arrow-90deg-up"></i> ${tr("st.up")}</button>`);
    rows.push(...d.dirs.map((x) => `<button type="button" class="pick" data-path="${esc(x.path)}">
      <i class="bi ${d.root ? "bi-device-hdd" : "bi-folder2"}"></i><span>${esc(x.name)}</span></button>`));
    if (!d.dirs.length) rows.push(`<p class="ed-note">${tr("st.no_dirs")}</p>`);
    list.innerHTML = rows.join("");
    list.scrollTop = 0;
    $("#st-info").textContent = d.root ? tr("st.pick_drive") : d.current ? tr("st.is_current")
      : d.videos ? tr("st.here", { videos: tn("n_videos", d.videos) }) : tr("st.none_here");
    use.disabled = d.root;
  }

  list.addEventListener("click", (e) => { const b = e.target.closest("[data-path]"); if (b) go(b.dataset.path); });
  $("#st-form").addEventListener("submit", (e) => { e.preventDefault(); if (input.value.trim()) go(input.value.trim()); });
  use.addEventListener("click", async () => {
    const typed = input.value.trim();
    use.disabled = true;
    try {
      const r = await api("api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ library: typed && typed !== shown ? typed : cur }) });
      closeModal();
      toast(tr("st.ready"), tr("st.ready_sub", { path: r.library }), false, "bi-folder-check");
      stats();
      location.hash === "#/" || location.hash === "" ? route() : (location.hash = "#/");
    } catch (err) {
      use.disabled = false;
      toast(tr("st.use_fail"), err.message, true);
    }
  });
  $("#st-clear").addEventListener("click", () => { if (clearProgress()) progText(); });

  // ------------------------------------------------- vistas previas que sobran
  // Las de videos que ya borraste se quedan (a propósito: un disco desconectado no las borra);
  // aquí se limpian a mano. El servidor se niega si no puede ver la carpeta de videos.
  let boards = null;
  const mb = (b) => fmtBytes(b).toLowerCase();
  const boardsText = (d) => {
    boards = d;
    const note = $("#st-boards"), clear = $("#st-boards-clear");
    let txt;
    if (!d.enabled) txt = d.unused ? tr("st.boards_off_n", { n: d.unused, size: mb(d.unused_bytes) }) : tr("st.boards_off");
    else if (!d.stored && !d.unused) txt = tr("st.boards_none");
    else {
      txt = tr("st.boards_n", { n: d.stored, size: mb(d.stored_bytes) }) + " "
        + (d.unused ? tr("st.boards_unused", { n: d.unused, size: mb(d.unused_bytes) }) : tr("st.boards_unused_none"));
    }
    note.innerHTML = esc(txt) + (d.unused && d.blocked ? ` <em>${esc(d.blocked)}</em>` : "");
    clear.disabled = !d.unused || !!d.blocked;
  };
  api("api/boards").then(boardsText).catch(() => { $("#st-boards").textContent = ""; });
  $("#st-boards-clear").addEventListener("click", async (e) => {
    const b = boards, btn = e.currentTarget;
    if (!b?.unused) return;
    if (!confirm(tr(b.enabled ? "boards.confirm" : "boards.confirm_off", { n: b.unused, size: mb(b.unused_bytes) }))) return;
    btn.disabled = true;
    try {
      const r = await api("api/boards/unused", { method: "DELETE" });
      boardsText(r);
      toast(tr("boards.cleared"), tr("boards.cleared_sub", { size: mb(r.freed) }), false, "bi-trash3");
    } catch (err) {
      btn.disabled = false;
      toast(tr("st.boards_fail"), err.message, true);
    }
  });

  // ------------------------------------------------------------- fondo
  const bgMsg = (txt, bad = false) => { const el = $("#bg-msg"); el.innerHTML = txt; el.classList.toggle("bad", bad); };
  const swatch = (c) => `<span class="swatch" style="background:${esc(c)}"></span>${esc(c)}`;
  function showFondo(f) {
    fd = f;
    applyFondo(f.url);
    $("#bg-prev").style.backgroundImage = f.url ? `url("${f.url}")` : "none";
    $("#bg-tag").textContent = f.custom ? tr("bg.tag_custom") : tr("bg.tag_none");
    const flat = $("#bg-flat");
    flat.classList.toggle("d-none", !(f.custom && f.color));
    flat.classList.toggle("on", f.quitar);
    $("#bg-reset").classList.toggle("d-none", !f.custom);
  }
  async function uploadFondo(file) {
    if (!file) return;
    if (file.type && !/^image\//.test(file.type)) { bgMsg(tr("bg.not_image"), true); return; }
    if (file.size > fd.max_mb * 1024 * 1024) { bgMsg(tr("bg.too_big", { size: fmtBytes(file.size).toLowerCase(), mb: fd.max_mb }), true); return; }
    const form = new FormData();
    form.append("imagen", file);
    const drop = $("#bg-drop");
    drop.classList.add("busy");
    bgMsg(`<i class="bi bi-arrow-repeat spin"></i> ${tr("bg.uploading")}`);
    try {
      const f = await api("api/fondo", { method: "POST", body: form });
      showFondo(f);
      bgMsg(f.color
        ? tr("bg.done_flat", { swatch: swatch(f.color) })
        : tr("bg.done"));
    } catch (err) {
      bgMsg(esc(err.message), true);
    } finally {
      drop.classList.remove("busy");
      $("#bg-file").value = "";
    }
  }
  const drop = $("#bg-drop");
  $("#bg-file").addEventListener("change", (e) => uploadFondo(e.target.files[0]));
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => uploadFondo(e.dataTransfer.files[0]));
  $("#bg-flat").addEventListener("click", async () => {
    try {
      const f = await api("api/fondo", { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quitar: !fd.quitar }) });
      showFondo(f);
      bgMsg(f.quitar ? tr("bg.flat_on", { swatch: swatch(f.color) }) : tr("bg.flat_off"));
    } catch (err) { bgMsg(esc(err.message), true); }
  });
  $("#bg-reset").addEventListener("click", async () => {
    if (!confirm(tr("bg.confirm"))) return;
    try {
      showFondo(await api("api/fondo", { method: "DELETE" }));
      bgMsg(tr("bg.removed"));
    } catch (err) { bgMsg(esc(err.message), true); }
  });
  showFondo(fd);

  go(st.library_host && st.ok ? st.library_host : "");
}

// --------------------------------------------------------------- global ---
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-settings]")) { e.preventDefault(); openSettings(); return; }
  if (e.target.closest("[data-cine]")) { e.preventDefault(); toggleCine(); return; }
  if (e.target.closest("[data-clear-progress]")) { e.preventDefault(); clearProgress(); return; }
  const b = e.target.closest("[data-edit]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  openEditor(b.dataset.edit);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !modal.classList.contains("d-none")) { closeModal(); return; }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (e.key === "/" && !typing && modal.classList.contains("d-none")) { e.preventDefault(); $("#q").focus(); $("#q").select(); }
  if ((e.key === "t" || e.key === "T") && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && modal.classList.contains("d-none")) { toggleCine(); return; }
  // atajos del reproductor (espacio sobre un botón o enlace lo sigue activando a él)
  if (current?.keys && !typing && modal.classList.contains("d-none")
      && !(e.key === " " && /^(BUTTON|A)$/.test(document.activeElement?.tagName))
      && current.keys(e)) e.preventDefault();
});

let qTimer = null;
function goSearch(q, replace) {
  q = q.trim();
  const target = q ? `#/s/${encodeURIComponent(q)}` : "#/";
  if (location.hash === target) return;
  replace ? location.replace(target) : (location.hash = target);
}
$("#search").addEventListener("submit", (e) => { e.preventDefault(); clearTimeout(qTimer); goSearch($("#q").value, false); });
$("#q").addEventListener("input", () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    const q = $("#q").value;
    if (q.trim().length >= 2) goSearch(q, location.hash.startsWith("#/s/"));
    else if (!q.trim() && location.hash.startsWith("#/s/")) goSearch("", true);
  }, 350);
});

$("#rescan").addEventListener("click", async () => {
  try { await api("api/rescan", { method: "POST" }); } catch { /* se reintenta solo */ }
  toast(tr("rescan.title"), tr("rescan.sub"), false, "bi-arrow-repeat");
  setTimeout(() => { refreshView?.(); stats(); }, 2500);
});

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  store.set("vt.theme", t);
  $("#theme i").className = t === "dark" ? "bi bi-sun" : "bi bi-moon";
}
$("#lang").addEventListener("click", () => setLang(LANG === "es" ? "en" : "es"));
$("#theme").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
setTheme(document.documentElement.dataset.theme || "light");

let statsTimer = null;
async function stats() {
  clearTimeout(statsTimer);
  let s = null;
  try { s = await api("api/stats"); } catch { /* reintenta */ }
  if (s) {
    $("#stats").textContent = s.root_ok
      ? `${tn("n_videos", s.videos)} / ${fmtBytes(s.bytes).toLowerCase()}`
      : s.configured ? tr("stats.missing") : tr("stats.none");
    const busy = s.pending > 0 || (!s.ready && s.scanning);
    const chip = $("#indexing");
    chip.classList.toggle("d-none", !busy);
    chip.querySelector("span").textContent = s.waiting ? tr("stats.waiting", { n: s.pending })
      : s.pending ? tr("stats.analyzing", { n: s.pending }) : tr("stats.scanning");
  }
  statsTimer = setTimeout(stats, s && s.waiting ? 10000 : s && (s.pending || !s.ready) ? 2500 : 20000);
}

function route() {
  token++;
  if (cleanup) { try { cleanup(); } catch { /* nada */ } }
  cleanup = null;
  refreshView = null;
  current = null;
  closeModal();
  window.scrollTo(0, 0);
  const h = location.hash.replace(/^#\/?/, "");
  let [kind, ...rest] = h.split("/");
  if (kind === "buscar") kind = "s";
  const arg = rest.map((p) => { try { return decodeURIComponent(p); } catch { return p; } }).join("/");
  if (kind !== "s") $("#q").value = "";
  view.classList.toggle("wide", kind === "v");
  if (!(kind === "v" && arg)) leaveFs();      // de un video a otro se queda en pantalla completa
  if (kind === "v" && arg) return showWatch(arg, token);
  if (kind === "s" && arg) return showSearch(arg, token);
  if (kind === "f" && arg) return showBrowse(arg, token);
  return showBrowse("", token);
}
window.addEventListener("hashchange", route);
route();
stats();
