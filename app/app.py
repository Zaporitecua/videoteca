"""Videoteca: tu carpeta de videos con cara de YouTube (Flask + ffmpeg). Textos en i18n.py."""
import hmac
import json
import logging
import os
import posixpath
import re
import subprocess
import tempfile

from flask import Flask, Response, abort, g, jsonify, render_template, request, send_file

from fondo import Fondo, FondoError
from i18n import Msg, client_bundle, pick_lang, tr
from library import SKIP_DIRS, Library, is_video_name, norm_text
from subs import Subs

logging.basicConfig(level=logging.INFO, format="[%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("videoteca")

DATA_DIR = os.environ.get("DATA_DIR", "/data")
APP_USER = os.environ.get("APP_USER", "admin")
APP_PASSWORD = os.environ.get("APP_PASSWORD", "")
# vacío = "Mi videoteca" / "My videoteca" según el idioma
LIBRARY_NAME = os.environ.get("LIBRARY_NAME", "").strip()
# Lo que el contenedor puede ver del equipo: HOST_DIR (ruta en el equipo, p. ej. /mnt
# en WSL = tus discos de Windows) está montado en solo lectura en HOST_MOUNT.
HOST_DIR = posixpath.normpath(os.environ.get("HOST_DIR") or "/mnt")
HOST_MOUNT = os.environ.get("HOST_MOUNT", "/host")
DEFAULT_LIBRARY = os.environ.get("VIDEOS_DIR", "").strip()
SETTINGS_FILE = os.path.join(DATA_DIR, "settings.json")


def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def env_on(name):
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on", "si", "sí")


# ------------------------------------------------------------------- rutas del equipo
def to_host(raw):
    """Acepta C:\\Users\\tú\\Videos, C:/Users/..., /mnt/c/Users/... y devuelve la ruta en el equipo."""
    p = (raw or "").strip().strip('"').strip("'")
    if not p:
        raise Msg("err.path_empty")
    m = re.match(r"^([A-Za-z]):(?:[\\/]+(.*))?$", p)
    if m:
        p = f"/mnt/{m.group(1).lower()}/" + (m.group(2) or "")
    p = p.replace("\\", "/")
    if not p.startswith("/"):
        raise Msg("err.path_relative")
    return posixpath.normpath(p)


def to_container(host):
    """Ruta en el equipo → ruta dentro del contenedor, sin salirse de lo montado."""
    base = HOST_DIR.rstrip("/")
    if base and host != base and not host.startswith(base + "/"):
        raise Msg("err.path_outside", base=display(HOST_DIR) or "/")
    rel = host[len(base):].lstrip("/")
    cont = posixpath.join(HOST_MOUNT, rel) if rel else HOST_MOUNT
    real, top = os.path.realpath(cont), os.path.realpath(HOST_MOUNT)
    if real != top and not real.startswith(top + "/"):
        raise Msg("err.path_link")
    return cont


def display(host):
    """/mnt/c/Users/ana/Videos → C:\\Users\\ana\\Videos (como la ves en Windows)."""
    m = re.match(r"^/mnt/([a-z])(?:/(.*))?$", host or "")
    if m:
        return f"{m.group(1).upper()}:\\" + (m.group(2) or "").replace("/", "\\")
    return host or ""


def load_settings():
    try:
        with open(SETTINGS_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_settings(data):
    tmp = SETTINGS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, SETTINGS_FILE)


lib = Library(DATA_DIR, scan_interval=env_int("SCAN_INTERVAL", 60),
              jobs=env_int("FFMPEG_JOBS", 2), thumb_width=env_int("THUMB_WIDTH", 960),
              previews=env_on("PREVIEWS"))
state = {"library": None}  # carpeta actual, como ruta del equipo
fondo = Fondo(DATA_DIR)
subs = Subs(DATA_DIR)
MAX_UPLOAD_MB = env_int("MAX_UPLOAD_MB", 64)


def apply_library(raw):
    host = to_host(raw)
    cont = to_container(host)
    if not os.path.isdir(cont):
        raise FileNotFoundError(host)
    if not os.access(cont, os.R_OK | os.X_OK):
        raise PermissionError(host)
    lib.set_root(cont)
    state["library"] = host
    return host


_initial = load_settings().get("library") or DEFAULT_LIBRARY
try:
    if _initial:
        apply_library(_initial)
    else:
        lib.set_root(None)
except (ValueError, OSError) as e:
    log.warning("no pude abrir la carpeta de videos %r: %s", _initial, e)
    try:
        state["library"] = to_host(_initial)
    except ValueError:
        state["library"] = None
    lib.set_root(None)
lib.start()

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = (MAX_UPLOAD_MB + 2) * 1024 * 1024
app.json.ensure_ascii = False

ID_RE = re.compile(r"^[0-9a-f]{24}$")
MODES = {"auto", "time", "cover", "custom"}
MIME = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4", ".webm": "video/webm",
        ".mkv": "video/webm", ".ogv": "video/ogg"}
PLACEHOLDER = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#25252d"/>
<stop offset="1" stop-color="#141418"/></linearGradient></defs><rect width="160" height="90" fill="url(#g)"/>
<g fill="none" stroke="#4a4a55" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">{icon}</g></svg>"""
ICON_AUDIO = '<path d="M72 58V32l22-5v26"/><circle cx="66" cy="58" r="6"/><circle cx="88" cy="53" r="6"/>'
ICON_BROKEN = '<rect x="58" y="30" width="44" height="30" rx="5"/><path d="m70 39 20 12m0-12-20 12"/>'


class TrackedFile:
    """Envía el video en bloques de 1 MB (el disco de Windows visto desde WSL es lento con
    bloques chicos) y avisa que alguien está viendo, para que las miniaturas en segundo
    plano le cedan el disco."""
    filelike = None  # que gunicorn no intente sendfile con esto

    def __init__(self, f, buffer_size=8192):
        self.f = f
        lib.stream_tick()

    def __iter__(self):
        return self

    def __next__(self):
        data = self.f.read(1 << 20)
        if not data:
            raise StopIteration
        lib.stream_tick()
        return data

    def seekable(self):
        return True

    def seek(self, *args):
        return self.f.seek(*args)

    def tell(self):
        return self.f.tell()

    def close(self):
        self.f.close()


def lang():
    if "lang" not in g:
        g.lang = pick_lang(request)
    return g.lang


def t(key, **kw):
    return tr(lang(), key, **kw)


def msg(e):
    """Texto de un error para quien lo pidió, en su idioma."""
    return e.text(lang()) if isinstance(e, Msg) else str(e)


@app.before_request
def guard():
    if APP_PASSWORD:
        a = request.authorization
        if not (a and hmac.compare_digest(a.username or "", APP_USER)
                and hmac.compare_digest(a.password or "", APP_PASSWORD)):
            return Response(t("err.auth"), 401, {"WWW-Authenticate": 'Basic realm="Videoteca"'})
    # Lo que cambia algo solo se acepta si trae el encabezado que pone app.js. Otra página
    # no puede agregarlo sin permiso del servidor (CORS), así que un sitio cualquiera no
    # puede, por ejemplo, cambiarte la carpeta o el fondo mientras tienes la videoteca abierta.
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("X-Videoteca") != "1":
        return jsonify(error=t("err.csrf")), 403
    return None


def get_row(vid):
    if not ID_RE.match(vid or ""):
        abort(404)
    r = lib.row(vid)
    if r is None:
        abort(404)
    return r


def as_float(v, default=None):
    try:
        f = float(v)
        return f if f == f and abs(f) < 1e7 else default
    except (TypeError, ValueError):
        return default


@app.errorhandler(413)
def too_big(_):
    return jsonify(error=t("err.too_big", mb=MAX_UPLOAD_MB)), 413


@app.errorhandler(404)
def not_found(_):
    if request.path.startswith("/api/"):
        return jsonify(error=t("err.not_found_api")), 404
    return t("err.not_found"), 404


# --------------------------------------------------------------------------- páginas
def current_bg():
    """Por defecto no hay fondo; solo el que cada quien sube desde ajustes.
    El ?v= evita que el navegador siga mostrando la imagen anterior cuando la cambias."""
    return f"fondo?v={fondo.version()}" if fondo.image() else None


@app.get("/")
def index():
    lg = lang()
    resp = Response(render_template("index.html", lang=lg, t=t, i18n=client_bundle(lg), bg=current_bg(),
                                    library_name=LIBRARY_NAME or tr(lg, "default_name")))
    resp.headers["Vary"] = "Cookie, Accept-Language"
    return resp


@app.get("/api/stats")
def api_stats():
    return jsonify(lib.stats())


@app.get("/api/browse")
def api_browse():
    try:
        data = lib.browse(request.args.get("path", ""), request.args.get("recursive") == "1")
    except LookupError:
        return jsonify(error=t("err.no_library"), setup=True), 409
    except (ValueError, FileNotFoundError, NotADirectoryError):
        if not request.args.get("path"):
            return jsonify(error=t("err.library_missing", path=display(state["library"])), setup=True), 404
        return jsonify(error=t("err.no_folder")), 404
    except PermissionError:
        return jsonify(error=t("err.no_perm")), 403
    return jsonify(data)


@app.get("/api/search")
def api_search():
    return jsonify(videos=lib.search(request.args.get("q", "")[:200]))


# --------------------------------------------------------------------------- ajustes
def settings_payload():
    host = state["library"]
    st = lib.stats()
    return {"library": display(host), "library_host": host or "", "ok": st["root_ok"],
            "host_dir": display(HOST_DIR) or HOST_DIR, "mounted": os.path.isdir(HOST_MOUNT)}


@app.get("/api/settings")
def api_settings():
    return jsonify(settings_payload())


@app.put("/api/settings")
def api_settings_update():
    raw = str((request.get_json(silent=True) or {}).get("library") or "")
    try:
        host = apply_library(raw)
    except ValueError as e:
        return jsonify(error=msg(e)), 400
    except FileNotFoundError:
        return jsonify(error=t("err.no_folder")), 404
    except PermissionError:
        return jsonify(error=t("err.no_perm")), 403
    data = load_settings()
    data["library"] = host
    save_settings(data)
    log.info("carpeta de videos: %s", host)
    return jsonify(settings_payload())


# --------------------------------------------------------------- imagen de fondo
def fondo_payload():
    meta = fondo.meta() if fondo.image() else {}
    return {"custom": bool(fondo.image()), "url": current_bg(),
            "color": meta.get("color"), "quitar": bool(meta.get("quitar")), "max_mb": MAX_UPLOAD_MB}


@app.get("/fondo")
def fondo_img():
    img = fondo.image()
    if img is None:
        abort(404)
    resp = send_file(img, conditional=True)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable" if "v" in request.args else "no-cache"
    return resp


@app.get("/api/fondo")
def api_fondo():
    return jsonify(fondo_payload())


@app.post("/api/fondo")
def api_fondo_upload():
    f = request.files.get("imagen")
    if not f:
        return jsonify(error=t("err.no_image")), 400
    with tempfile.NamedTemporaryFile(dir=DATA_DIR, suffix=".img", delete=False) as tmp:
        f.save(tmp)
    try:
        if os.path.getsize(tmp.name) > MAX_UPLOAD_MB * 1024 * 1024:
            return jsonify(error=t("err.too_big", mb=MAX_UPLOAD_MB)), 413
        fondo.save(tmp.name)
    except FondoError as e:
        return jsonify(error=msg(e)), 400
    finally:
        os.unlink(tmp.name)
    return jsonify(fondo_payload())


@app.put("/api/fondo")
def api_fondo_update():
    data = request.get_json(silent=True) or {}
    try:
        fondo.set_quitar(bool(data.get("quitar")))
    except FondoError as e:
        return jsonify(error=msg(e)), 400
    return jsonify(fondo_payload())


@app.delete("/api/fondo")
def api_fondo_delete():
    fondo.delete()  # tu imagen (y su original) se borran del servidor
    return jsonify(fondo_payload())


@app.get("/api/fs")
def api_fs():
    """Explorador de carpetas del equipo (solo lectura) para elegir la de tus videos."""
    if not os.path.isdir(HOST_MOUNT):
        return jsonify(error=t("err.no_mount")), 409
    raw = request.args.get("path", "").strip()
    try:
        host = to_host(raw) if raw else HOST_DIR
        cont = to_container(host)
        entries = list(os.scandir(cont))
    except ValueError as e:
        return jsonify(error=msg(e)), 400
    except (FileNotFoundError, NotADirectoryError):
        return jsonify(error=t("err.no_folder")), 404
    except PermissionError:
        return jsonify(error=t("err.no_perm")), 403
    except OSError as e:
        return jsonify(error=t("err.read_folder", e=e.strerror)), 400
    is_root = host == HOST_DIR
    dirs, videos = [], 0
    for e in entries:
        if e.name.startswith(".") or e.name in SKIP_DIRS:
            continue
        if is_root and HOST_DIR == "/mnt" and e.name in ("wsl", "wslg"):
            continue
        try:
            if e.is_dir(follow_symlinks=False):
                dirs.append(e.name)
            elif is_video_name(e.name):
                videos += 1
        except OSError:
            continue
    dirs.sort(key=norm_text)
    parent = None if is_root else posixpath.dirname(host)
    if parent is not None:
        base = HOST_DIR.rstrip("/")
        if base and parent != base and not parent.startswith(base + "/"):
            parent = None

    def label(name):
        return f"{name.upper()}:" if is_root and HOST_DIR == "/mnt" and len(name) == 1 else name

    return jsonify(path=host, display=display(host) if not is_root else "",
                   root=is_root, parent=parent, videos=videos,
                   current=(host == state["library"]),
                   dirs=[{"name": label(d), "path": posixpath.join(host, d)} for d in dirs])


# ------------------------------------------------------------------------- videos
@app.get("/api/videos/<vid>")
def api_video(vid):
    r = get_row(vid)
    return jsonify(video=lib.to_dict(r), siblings=lib.siblings(r["folder"]))


@app.put("/api/videos/<vid>")
def api_video_update(vid):
    r = get_row(vid)
    data = request.get_json(silent=True) or {}
    changes = {}
    if "title" in data:
        title = re.sub(r"\s+", " ", str(data.get("title") or "")).strip()[:300]
        changes["title"] = title or None
    if "thumb_mode" in data:
        mode = data.get("thumb_mode")
        if mode not in MODES:
            return jsonify(error=t("err.bad_mode")), 400
        changes["thumb_mode"] = mode
        changes["thumb_time"] = None
        if mode == "time":
            at = as_float(data.get("thumb_time"))
            if at is None or at < 0:
                return jsonify(error=t("err.bad_time")), 400
            dur = r["duration"] or 0
            changes["thumb_time"] = round(min(at, dur) if dur else at, 3)
    r = lib.set_meta(vid, **changes)
    return jsonify(video=lib.to_dict(r))


def chapters_reply(r):
    items, source = lib.chapters(r)
    return jsonify(chapters=items, source=source, file=len(lib.file_chapters(r)))


@app.get("/api/videos/<vid>/chapters")
def api_chapters(vid):
    return chapters_reply(get_row(vid))


@app.put("/api/videos/<vid>/chapters")
def api_chapters_set(vid):
    """Guarda la lista completa: [{"t": segundos, "title": "..."}]. Vacía también cuenta
    (quiere decir "sin capítulos", aunque el archivo traiga los suyos)."""
    r = get_row(vid)
    items = (request.get_json(silent=True) or {}).get("chapters")
    if not isinstance(items, list) or len(items) > 1000:
        return jsonify(error=t("err.bad_chapters")), 400
    dur = r["duration"] or 0
    found = {}
    for it in items:
        at = as_float(it.get("t")) if isinstance(it, dict) else None
        if at is None or at < 0:
            return jsonify(error=t("err.bad_chapters")), 400
        at = round(min(at, dur) if dur else at, 1)
        found[at] = re.sub(r"\s+", " ", str(it.get("title") or "")).strip()[:200]
    lib.set_chapters(r["fp"], [{"t": k, "title": v} for k, v in sorted(found.items())])
    return chapters_reply(r)


@app.delete("/api/videos/<vid>/chapters")
def api_chapters_reset(vid):
    """Olvida los tuyos y vuelve a los que trae el archivo."""
    r = get_row(vid)
    lib.set_chapters(r["fp"], None)
    return chapters_reply(r)


@app.post("/api/videos/<vid>/upload")
def api_upload(vid):
    get_row(vid)
    f = request.files.get("image")
    if not f:
        return jsonify(error=t("err.no_image")), 400
    with tempfile.NamedTemporaryFile(dir=DATA_DIR, suffix=".img", delete=False) as tmp:
        f.save(tmp)
    try:
        ok = lib.save_upload(vid, tmp.name)
    finally:
        os.unlink(tmp.name)
    if not ok:
        return jsonify(error=t("err.bad_upload")), 400
    return jsonify(ok=True)


@app.post("/api/rescan")
def api_rescan():
    lib.trigger_scan()
    return jsonify(ok=True)


# ------------------------------------------------------------------------ imágenes
def placeholder(r):
    icon = ICON_AUDIO if r["acodec"] and not r["vcodec"] else ICON_BROKEN
    return Response(PLACEHOLDER.format(icon=icon), mimetype="image/svg+xml",
                    headers={"Cache-Control": "no-cache"})


@app.get("/thumb/<vid>.jpg")
def thumb(vid):
    r = get_row(vid)
    # Mientras ves un video, las miniaturas que faltan (las de la lista de al lado, por
    # ejemplo) no se generan: ffmpeg le quitaría CPU y disco a la reproducción. Las que ya
    # existen sí se mandan; app.js vuelve a pedir las demás cuando pausas.
    p = lib.thumb_file(r, only_ready=lib.busy())
    if p is False:
        return Response(status=503, headers={"Retry-After": "10", "Cache-Control": "no-store"})
    if p is None:
        return placeholder(r)
    resp = send_file(p, mimetype="image/jpeg", conditional=True)
    resp.headers["Cache-Control"] = ("public, max-age=31536000, immutable" if "v" in request.args
                                     else "no-cache")
    return resp


@app.get("/api/videos/<vid>/thumbnail")
def thumb_preview(vid):
    r = get_row(vid)
    mode = request.args.get("mode", "auto")
    if mode not in MODES:
        abort(400)
    p = lib.thumb_file(r, mode, as_float(request.args.get("t")))
    if p is None:
        return placeholder(r)
    resp = send_file(p, mimetype="image/jpeg")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/api/videos/<vid>/frame")
def frame(vid):
    r = get_row(vid)
    t = as_float(request.args.get("t"), 0.0)
    w = 256 if request.args.get("w") == "256" else 640
    p = lib.frame(r, max(0.0, round(t, 3)), w)
    if p is None:
        return placeholder(r)
    resp = send_file(p, mimetype="image/jpeg")
    resp.headers["Cache-Control"] = "public, max-age=3600"
    return resp


# ------------------------------------------------------------------------ video
def send_video(r, **kw):
    request.environ["wsgi.file_wrapper"] = TrackedFile
    return send_file(lib.path_of(r), conditional=True, **kw)


@app.get("/media/<vid>")
def media(vid):
    r = get_row(vid)
    ext = os.path.splitext(r["name"])[1].lower()
    resp = send_video(r, mimetype=MIME.get(ext, "application/octet-stream"), etag=True, max_age=0)
    resp.headers["Accept-Ranges"] = "bytes"
    return resp


@app.get("/api/videos/<vid>/seekpoint")
def seekpoint(vid):
    r = get_row(vid)
    t = max(0.0, as_float(request.args.get("t"), 0.0))
    after = as_float(request.args.get("after"))
    audio = audio_param(r)
    start = lib.compat_start(r, t, audio)
    # Salto hacia adelante que caería en el keyframe de donde ya ibas (copiando el video solo
    # se puede empezar en uno): se va al siguiente, para que adelantar siempre adelante.
    if start is not None and after is not None and t > after and start <= after + 0.5:
        nk = lib.next_keyframe(r, t)
        if nk is not None:
            t = round(nk, 3)
            start = lib.compat_start(r, t, audio)
    if start is None:   # app.js reintenta; adivinar desfasaría los subtítulos
        return jsonify(error="seekpoint"), 503
    return jsonify(start=round(start, 3), t=round(t, 3))


@app.post("/api/playing")
def api_playing():
    """El reproductor avisa cada pocos segundos mientras un video corre: el trabajo de fondo espera."""
    lib.play_tick()
    return jsonify(ok=True)


@app.get("/media/<vid>/compat")
def media_compat(vid):
    r = get_row(vid)
    t = max(0.0, as_float(request.args.get("t"), 0.0))
    proc = subprocess.Popen(lib.compat_cmd(r, t, audio=audio_param(r)), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def stream():
        try:
            while True:
                chunk = proc.stdout.read(256 * 1024)
                if not chunk:
                    break
                lib.stream_tick()
                yield chunk
        finally:
            proc.kill()
            proc.wait()

    return Response(stream(), mimetype="video/mp4", direct_passthrough=True,
                    headers={"Cache-Control": "no-store"})


# ------------------------------------------------- vista previa de la barra de tiempo
@app.get("/api/videos/<vid>/board")
def api_board(vid):
    r = get_row(vid)
    if not lib.previews:                        # apagadas (PREVIEWS en .env): la barra muestra solo el tiempo
        return jsonify(ready=False, none=True)
    info = lib.board_info(r)
    lib.board_opened(r["fp"], missing=info is None)     # si falta, la del video que abriste va primero
    if info is None:
        return jsonify(ready=False)
    if not info:                                # sin imagen (solo audio, o ffmpeg no pudo): no hay que esperarla
        return jsonify(ready=False, none=True)
    return jsonify(ready=True, src=f"board/{vid}.jpg?v={r['fp'][:10]}", **info)


def boards_payload():
    u = lib.board_usage()
    block = lib.board_cleanup_block() if u["unused"] else None
    return {"enabled": lib.previews, "stored": u["stored"], "stored_bytes": u["stored_bytes"],
            "unused": u["unused"], "unused_bytes": u["unused_bytes"], "blocked": t(block) if block else None}


@app.get("/api/boards")
def api_boards():
    return jsonify(boards_payload())


@app.delete("/api/boards/unused")
def api_boards_clean():
    block = lib.board_cleanup_block()
    if block:
        return jsonify(error=t(block)), 409
    n, freed = lib.clean_boards()
    log.info("vistas previas sin usar borradas: %d (%d bytes)", n, freed)
    return jsonify(deleted=n, freed=freed, **boards_payload())


@app.get("/board/<vid>.jpg")
def board_img(vid):
    if not lib.previews:
        abort(404)
    img = lib.board_paths(get_row(vid)["fp"])[0]
    if not img.is_file():
        abort(404)
    return send_file(img, mimetype="image/jpeg", max_age=30 * 86400)


# --------------------------------------------------------------- pistas de audio
def audio_param(r):
    """?a=n: la pista de audio elegida (n de audio_tracks); sin a, la primera."""
    n = request.args.get("a")
    if n is None:
        return None
    tracks = lib.audio_tracks(r)
    if not n.isdigit() or int(n) >= len(tracks):
        abort(400)
    return tracks[int(n)]


@app.get("/api/videos/<vid>/audio")
def api_audio(vid):
    return jsonify(tracks=lib.audio_tracks(get_row(vid)))


# ------------------------------------------------------------------- subtítulos
@app.get("/api/videos/<vid>/subs")
def api_subs(vid):
    r = get_row(vid)
    return jsonify(subs=subs.list(lib.path_of(r), vid))


@app.get("/subs/<vid>/<key>.vtt")
def sub_vtt(vid, key):
    r = get_row(vid)
    if not re.fullmatch(r"s\d{1,3}|f[0-9a-f]{12}", key):
        abort(404)
    p = subs.vtt(lib.path_of(r), vid, key)
    if p is None:
        abort(404)
    return send_file(p, mimetype="text/vtt", max_age=3600)


@app.get("/download/<vid>")
def download(vid):
    r = get_row(vid)
    return send_video(r, as_attachment=True, download_name=r["name"])
