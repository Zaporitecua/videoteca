"""Índice de la videoteca: escaneo de carpetas, huellas, ffprobe y miniaturas con ffmpeg.

Nunca se escribe nada dentro de la carpeta de videos: títulos, miniaturas y caché
viven en DATA_DIR. Cada video se identifica por una huella de su contenido, así que
si lo renombras, lo mueves de carpeta o cambias la carpeta de la videoteca,
conserva su título y su miniatura.
"""
import hashlib
import json
import logging
import math
import os
import queue
import re
import shutil
import sqlite3
import stat
import subprocess
import threading
import time
import unicodedata
from collections import defaultdict, deque
from pathlib import Path

log = logging.getLogger("videoteca")

VIDEO_EXT = {".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".flv", ".wmv", ".mpg",
             ".mpeg", ".ts", ".m2ts", ".mts", ".3gp", ".ogv", ".vob"}
SKIP_DIRS = {"$RECYCLE.BIN", "System Volume Information", "@eaDir", "lost+found", "#recycle"}
# Archivos a medio descargar (yt-dlp, navegadores): todavía no son videos terminados.
TEMP_RE = re.compile(r"\.(part|ytdl|crdownload|tmp)$|\.(temp|f\d+(-\d+)?)\.\w+$", re.I)

# Lo que un navegador moderno (Chrome/Edge/Firefox) reproduce sin ayuda.
NATIVE_EXT = {".mp4", ".m4v", ".mov", ".webm", ".mkv", ".ogv"}
NATIVE_V = {"h264", "vp8", "vp9", "av1", "hevc", "theora"}
NATIVE_A = {"aac", "mp3", "opus", "vorbis", "flac"}
# En modo compatible estas pistas se copian tal cual a MP4; el resto se convierte.
COPY_V = {"h264", "vp9", "av1"}
COPY_A = {"aac", "mp3", "opus"}

CHUNK = 256 * 1024
FF = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y"]
LOW = ["nice", "-n", "15"]  # trabajo en segundo plano: no le quita CPU a la reproducción


def _idle_io():
    """ionice -c3: el disco solo se lee cuando nadie más lo está leyendo. Se usa si existe y el
    sistema lo deja (algunos contenedores no); si no, ffmpeg corre igual sin él."""
    if not shutil.which("ionice"):
        return []
    try:
        ok = subprocess.run(["ionice", "-c3", "true"], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        ok = False
    return ["ionice", "-c3"] if ok else []


IDLE_IO = _idle_io()
# Vista previa de la barra de tiempo: hasta BOARD_MAX cuadros chiquitos en una sola imagen
BOARD_V, BOARD_MAX, BOARD_COLS, BOARD_SIDE = 1, 200, 10, 160
# Son opcionales (PREVIEWS=1). La del video que abres, si aún no está, se hace aunque lo estés
# viendo: empieza BOARD_DELAY s después de abrirlo para no estorbarle mientras carga, y lee a lo
# más BOARD_BW bytes por segundo para que no se trabe. Las demás, sin tope y solo sin reproducción.
BOARD_DELAY, BOARD_BW = 6, 25 * 1024 * 1024
# Copiando el video, ffmpeg busca 3/23 s antes del -ss cuando el video trae cuadros B (casi
# todo H.264). Con +0.16 s cae en el keyframe que está en t o justo antes, no en el anterior.
COMPAT_NUDGE = 0.16


def is_video_name(name):
    if name.startswith(".") or TEMP_RE.search(name):
        return False
    return os.path.splitext(name)[1].lower() in VIDEO_EXT


def safe_rel(rel):
    """Normaliza una ruta relativa y rechaza cualquier intento de salir de la raíz."""
    rel = (rel or "").replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." or "\x00" in p for p in parts):
        raise ValueError("ruta no válida")
    return "/".join(parts)


def norm_text(s):
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(c for c in s if not unicodedata.combining(c)).casefold()


def fingerprint(path, size):
    """Huella rápida: tamaño + tres trozos del archivo (inicio, mitad y final)."""
    h = hashlib.sha1(str(size).encode())
    with open(path, "rb") as f:
        for off in sorted({0, max(0, size // 2 - CHUNK // 2), max(0, size - CHUNK)}):
            f.seek(off)
            h.update(f.read(CHUNK))
    return h.hexdigest()[:24]


def _fraction(v):
    try:
        a, b = (v or "0/0").split("/")
        return float(a) / float(b) if float(b) else None
    except (ValueError, ZeroDivisionError):
        return None


def parse_probe(data):
    fmt = data.get("format") or {}
    streams = data.get("streams") or []
    info = {"duration": None, "width": None, "height": None, "fps": None, "vcodec": None,
            "acodec": None, "vindex": None, "cover": None}
    try:
        info["duration"] = float(fmt.get("duration")) if fmt.get("duration") else None
    except ValueError:
        pass
    for s in streams:
        kind = s.get("codec_type")
        disp = s.get("disposition") or {}
        tags = {k.lower(): v for k, v in (s.get("tags") or {}).items()}
        if kind == "video" and disp.get("attached_pic"):
            info["cover"] = info["cover"] or f"s{s['index']}"
        elif kind == "video" and info["vindex"] is None:
            info.update(vindex=s["index"], vcodec=s.get("codec_name"), width=s.get("width"),
                        height=s.get("height"),
                        fps=_fraction(s.get("avg_frame_rate")) or _fraction(s.get("r_frame_rate")))
            if not info["duration"] and s.get("duration"):
                try:
                    info["duration"] = float(s["duration"])
                except ValueError:
                    pass
        elif kind == "audio" and info["acodec"] is None:
            info["acodec"] = s.get("codec_name")
        elif kind == "attachment" and str(tags.get("mimetype", "")).startswith("image/"):
            info["cover"] = info["cover"] or f"t{s['index']}"
    if info["fps"] and (info["fps"] > 240 or info["fps"] < 1):
        info["fps"] = None
    return info


def default_mode(r):
    """Si el archivo trae portada incrustada (yt-dlp pone la de YouTube), esa va primero."""
    return r["thumb_mode"] or ("cover" if r["cover"] else "auto")


def fill_filter(src, w, h, pre=""):
    """Encaja el cuadro en w×h. Si no es 16:9, rellena con el mismo cuadro desenfocado."""
    pre = f"{pre}," if pre else ""
    return (f"[{src}]{pre}split[a][b];"
            f"[a]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
            f"boxblur=20:2,eq=brightness=-0.18[bg];"
            f"[b]scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuvj420p[out]")


class Library:
    def __init__(self, data_dir, scan_interval=60, jobs=2, thumb_width=960, previews=False):
        self.data = Path(data_dir)
        self.thumbs = self.data / "thumbs"
        self.frames = self.data / "cache" / "frames"
        self.boards = self.data / "cache" / "boards"
        for d in (self.thumbs, self.frames):
            d.mkdir(parents=True, exist_ok=True)
        self.dbfile = str(self.data / "videoteca.db")
        self.scan_interval = max(10, scan_interval)
        self.tw = thumb_width - thumb_width % 2
        self.th = round(self.tw * 9 / 16 / 2) * 2
        self.jobs = max(1, jobs)

        self.root = None          # carpeta de videos dentro del contenedor
        self.gen = 0              # sube cada vez que cambia la carpeta; descarta trabajo viejo
        self.lock = threading.Lock()    # estado en memoria (cola, carpeta)
        self.wlock = threading.Lock()   # escrituras a la base; las lecturas no esperan a nadie
        self._local = threading.local()
        self._db().executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS files(
              path TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL,
              size INTEGER, mtime REAL, added REAL, fp TEXT, probed INTEGER DEFAULT 0,
              duration REAL, width INTEGER, height INTEGER, fps REAL,
              vcodec TEXT, acodec TEXT, vindex INTEGER, cover TEXT);
            CREATE INDEX IF NOT EXISTS files_folder ON files(folder);
            CREATE INDEX IF NOT EXISTS files_fp ON files(fp);
            CREATE TABLE IF NOT EXISTS meta(
              fp TEXT PRIMARY KEY, title TEXT, thumb_mode TEXT, thumb_time REAL,
              ver INTEGER DEFAULT 0, updated REAL);
            CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
            CREATE TABLE IF NOT EXISTS chapters(fp TEXT PRIMARY KEY, data TEXT NOT NULL, updated REAL);
        """)

        self.q = queue.Queue()      # archivos por analizar (ffprobe + huella)
        self.pending = set()
        self.tq = queue.Queue()     # miniaturas que se adelantan en segundo plano
        self.tpending = set()
        self.scan_lock = threading.Lock()
        self.wake = threading.Event()
        self.scanning = False
        self.full_done = False
        self.last_scan = 0.0
        self.last_stream = 0.0      # última vez que se enviaron bytes de un video
        self.last_play = 0.0        # último aviso del reproductor de que un video va corriendo
        self.thumb_sem = threading.Semaphore(self.jobs)
        self.frame_sem = threading.Semaphore(2)
        self._fp_locks = defaultdict(threading.Lock)
        self._file_chapters = {}    # huella -> capítulos que trae el archivo (no cambian)
        self._audio = {}            # huella -> pistas de audio del archivo
        self.previews = previews    # vistas previas de la barra de tiempo (apagadas por defecto)
        self.bq = deque()           # las que faltan, en segundo plano
        self.bcond = threading.Condition()
        self.board_open = None      # la huella del video abierto en el reproductor
        self.board_urgent = None    # ...si su vista previa todavía no está y hay que hacerla ya
        self.board_since = 0.0

    # ------------------------------------------------------------- base de datos
    def _db(self):
        """Una conexión por hilo: con WAL las lecturas no se bloquean entre sí."""
        c = getattr(self._local, "db", None)
        if c is None:
            c = sqlite3.connect(self.dbfile, isolation_level=None, timeout=30)
            c.row_factory = sqlite3.Row
            self._local.db = c
        return c

    def _q(self, sql, args=()):
        return self._db().execute(sql, args).fetchall()

    def _w(self, sql, args=()):
        with self.wlock:
            self._db().execute(sql, args)

    def _kv(self, k):
        r = self._q("SELECT v FROM kv WHERE k=?", (k,))
        return r[0]["v"] if r else None

    def _kvset(self, k, v):
        self._w("INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))

    # ------------------------------------------------------------------ arranque
    def start(self):
        threading.Thread(target=self._scan_loop, name="escaneo", daemon=True).start()
        for i in range(self.jobs):
            threading.Thread(target=self._probe_loop, name=f"analisis-{i}", daemon=True).start()
        threading.Thread(target=self._thumb_loop, name="miniaturas", daemon=True).start()
        if self.previews:
            threading.Thread(target=self._board_loop, name="vistas-previas", daemon=True).start()

    def set_root(self, path):
        """Cambia la carpeta de videos en caliente. Títulos y miniaturas se conservan (van por huella)."""
        new = str(path) if path else ""
        old = self._kv("root")
        with self.lock:
            self.gen += 1
            self.root = Path(new) if new else None
            self.pending.clear()
            self.full_done = False
        if old is not None and old != new:
            self._w("DELETE FROM files")
        self._kvset("root", new)
        self.trigger_scan()

    def _snap(self):
        with self.lock:
            return self.root, self.gen

    def trigger_scan(self):
        self.wake.set()

    def _scan_loop(self):
        while True:
            try:
                self.full_scan()
            except Exception:
                log.exception("falló el escaneo")
            self.wake.wait(self.scan_interval)
            # el repaso periódico espera a que dejes de ver el video; uno pedido a mano, no
            if not self.wake.is_set():
                while self.busy() and not self.wake.wait(5):
                    pass
            self.wake.clear()

    def _probe_loop(self):
        while True:
            gen, rel = self.q.get()
            try:
                self.wait_idle()
                if gen == self.gen:
                    self._probe(rel, gen)
            except FileNotFoundError:
                if gen == self.gen:
                    self._w("DELETE FROM files WHERE path=?", (rel,))
            except Exception:
                log.exception("no se pudo analizar %s", rel)
            finally:
                with self.lock:
                    if gen == self.gen:
                        self.pending.discard(rel)

    # --------------------------------------------------------------- reproducción
    def stream_tick(self):
        self.last_stream = time.time()

    def play_tick(self):
        self.last_play = time.time()

    def streaming(self, quiet=8):
        return time.time() - self.last_stream < quiet

    def playing(self, quiet=12):
        return time.time() - self.last_play < quiet

    def busy(self):
        """Alguien está viendo un video. El reproductor avisa cada pocos segundos mientras corre
        (los bytes no bastan: con el búfer lleno el navegador deja de pedir un buen rato).
        Bajarle la prioridad al trabajo de fondo con nice no alcanza en WSL2: la máquina
        virtual completa le quita CPU y disco al navegador, que corre en Windows."""
        return self.playing() or self.streaming()

    def wait_idle(self):
        while self.busy():
            time.sleep(2)

    # ------------------------------------------------------------------- escaneo
    def _enqueue(self, rel, gen):
        with self.lock:
            if gen != self.gen or rel in self.pending:
                return
            self.pending.add(rel)
        self.q.put((gen, rel))

    def _touch(self, rel, folder, name, st, gen):
        if gen != self.gen:
            return
        rows = self._q("SELECT size, mtime, probed FROM files WHERE path=?", (rel,))
        row = rows[0] if rows else None
        if row and row["size"] == st.st_size and abs((row["mtime"] or 0) - st.st_mtime) < 0.01:
            if row["probed"]:
                return
        elif row:
            # cambió el archivo: se vuelve a analizar, pero conserva su id mientras tanto
            self._w("UPDATE files SET size=?, mtime=? WHERE path=?", (st.st_size, st.st_mtime, rel))
        else:
            self._w("INSERT OR IGNORE INTO files(path, folder, name, size, mtime, added) VALUES(?,?,?,?,?,?)",
                    (rel, folder, name, st.st_size, st.st_mtime, min(st.st_mtime, time.time())))
        self._enqueue(rel, gen)

    def _scan_dir(self, root, rel, gen):
        """Escanea una sola carpeta. Devuelve (subcarpetas, archivos de video vistos)."""
        dirs, seen = [], set()
        with os.scandir(root / rel if rel else root) as it:
            for e in it:
                if e.name.startswith("."):
                    continue
                try:
                    if e.is_symlink():
                        continue
                    if e.is_dir(follow_symlinks=False):
                        if e.name not in SKIP_DIRS:
                            dirs.append(e.name)
                        continue
                except OSError:
                    continue
                if not is_video_name(e.name):
                    continue
                path = f"{rel}/{e.name}" if rel else e.name
                seen.add(path)  # aunque falle el stat: un error pasajero no debe borrarlo
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode) and st.st_size > 0:
                    self._touch(path, rel, e.name, st, gen)
        return sorted(dirs, key=norm_text), seen

    def _forget_missing(self, root, paths, gen):
        """Solo borra del índice lo que de verdad ya no existe."""
        for p in paths:
            if gen != self.gen:
                return
            if not os.path.lexists(root / p):
                self._w("DELETE FROM files WHERE path=?", (p,))

    def quick_scan(self, root, rel, gen):
        dirs, seen = self._scan_dir(root, rel, gen)
        known = [r["path"] for r in self._q("SELECT path FROM files WHERE folder=?", (rel,))]
        self._forget_missing(root, [p for p in known if p not in seen], gen)
        return dirs

    def full_scan(self):
        if not self.scan_lock.acquire(blocking=False):
            return
        try:
            self.scanning = True
            root, gen = self._snap()
            if root is None or not root.is_dir():
                if root is not None:
                    log.warning("la carpeta de videos %s no existe o no está montada", root)
                self.full_done = True
                return
            seen, stack, failed = set(), [""], []
            while stack:
                if gen != self.gen:
                    return
                rel = stack.pop()
                try:
                    dirs, files = self._scan_dir(root, rel, gen)
                except OSError:
                    failed.append(rel)
                    continue
                seen |= files
                stack.extend(f"{rel}/{d}" if rel else d for d in dirs)
            if gen != self.gen:
                return

            def under_failed(p):
                return any(f == "" or p.startswith(f + "/") for f in failed)

            gone = [r["path"] for r in self._q("SELECT path FROM files")
                    if r["path"] not in seen and not under_failed(r["path"])]
            self._forget_missing(root, gone, gen)
            self._clean_frames()
            if gen == self.gen:
                self.full_done = True
        finally:
            self.last_scan = time.time()
            self.scanning = False
            self.scan_lock.release()

    def _probe(self, rel, gen):
        root = self.root
        if root is None or gen != self.gen:
            return
        full = root / rel
        st = os.stat(full)
        fp = fingerprint(full, st.st_size)
        info = {}
        try:
            out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format",
                                  "-show_streams", str(full)], capture_output=True, timeout=120)
            if out.returncode == 0:
                info = parse_probe(json.loads(out.stdout or b"{}"))
        except (subprocess.TimeoutExpired, json.JSONDecodeError):
            pass
        if gen != self.gen:
            return
        self._w("UPDATE files SET fp=?, probed=1, duration=?, width=?, height=?, fps=?, vcodec=?, "
                "acodec=?, vindex=?, cover=? WHERE path=? AND size=?",
                (fp, info.get("duration"), info.get("width"), info.get("height"), info.get("fps"),
                 info.get("vcodec"), info.get("acodec"), info.get("vindex"), info.get("cover"),
                 rel, st.st_size))
        self._prerender(fp)
        if self.previews:
            self.want_board(fp)

    def _clean_frames(self, max_age=6 * 3600):
        limit = time.time() - max_age
        for p in self.frames.glob("*/*.jpg"):
            try:
                if p.stat().st_mtime < limit:
                    p.unlink()
            except OSError:
                pass

    # ------------------------------------------------ miniaturas por adelantado
    def _prerender(self, fp):
        with self.lock:
            if fp in self.tpending:
                return
            self.tpending.add(fp)
        self.tq.put(fp)

    def _thumb_loop(self):
        """Genera las miniaturas antes de que las pidas, sin estorbarle al video que estás viendo."""
        while True:
            fp = self.tq.get()
            try:
                self.wait_idle()
                r = self.row(fp)
                if r is not None:
                    self.thumb_file(r, background=True)
            except Exception:
                log.exception("no se pudo adelantar la miniatura de %s", fp)
            finally:
                with self.lock:
                    self.tpending.discard(fp)

    # ------------------------------------- vista previa al pasar por la barra de tiempo
    # Como en YouTube: un cuadro chiquito cada tantos segundos, todos en un solo JPG en
    # cuadrícula (unos cientos de KB por video). ffmpeg tiene que leer el archivo completo
    # (decodifica solo los keyframes), por eso son opcionales: la primera vez se recorre toda
    # la videoteca, una por una y solo mientras no estás viendo nada (si pones algo, la que va
    # a medias se cancela y sigue después). Ya hechas no se vuelven a hacer; luego solo las
    # de los videos nuevos.
    # No se borran solas cuando un video desaparece, a propósito: si el disco de los videos no
    # está conectado, para la app "desaparecen" todos, y al volver habría que rehacerlas todas.
    # Las que sobran (videos que borraste) se limpian a mano desde ajustes.
    BOARD_NAME = re.compile(r"^(\.?)([0-9a-f]+)-v(\d+)\.(jpg|json|log)$")

    def board_usage(self):
        """Vistas previas guardadas y cuáles no usa nadie: las de videos que ya no están en la
        videoteca (todas, si están apagadas) y restos de alguna que se cortó a medias."""
        in_use = set()
        if self.previews:
            in_use = {r["fp"] for r in self._q("SELECT DISTINCT fp FROM files WHERE fp IS NOT NULL")}
        stale = time.time() - 7200      # una que se está haciendo no tarda tanto
        done, done_b, unused, unused_b, files = set(), 0, set(), 0, []
        for p in (self.boards.iterdir() if self.boards.is_dir() else []):
            m = self.BOARD_NAME.match(p.name)
            if not m:
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            temp, fp, ver = m.group(1) == ".", m.group(2), int(m.group(3))
            if temp and st.st_mtime > stale:
                continue
            if not temp and m.group(4) == "json":
                done.add(fp)
            if not temp:
                done_b += st.st_size
            if temp or fp not in in_use or ver != BOARD_V:
                unused.add(fp)
                unused_b += st.st_size
                files.append(p)
        return {"stored": len(done), "stored_bytes": done_b, "unused": len(unused),
                "unused_bytes": unused_b, "files": files}

    def board_cleanup_block(self):
        """Por qué no es seguro limpiar ahorita (llave de i18n), o None. Si la carpeta de videos
        no está, o el índice todavía no se arma, parecería que ningún video usa la suya."""
        if not self.previews:
            return None                 # apagadas: ninguna se usa, da igual qué videos haya
        root = self.root
        if root is None or not root.is_dir():
            return "err.boards_no_root"
        if not self.full_done:
            return "err.boards_scanning"
        if not self._q("SELECT 1 FROM files LIMIT 1"):
            return "err.boards_empty"
        return None

    def clean_boards(self):
        """Borra las que no se usan. Devuelve (cuántos videos, bytes liberados)."""
        u = self.board_usage()
        freed = 0
        for p in u["files"]:
            try:
                size = p.stat().st_size
                p.unlink()
                freed += size
            except OSError:
                pass
        return u["unused"], freed

    def board_paths(self, fp):
        return self.boards / f"{fp}-v{BOARD_V}.jpg", self.boards / f"{fp}-v{BOARD_V}.json"

    def board_info(self, r):
        """Datos de la cuadrícula ({} si ese archivo no lleva: sin video o sin duración), o None si aún no está."""
        img, meta = self.board_paths(r["fp"])
        try:
            info = json.loads(meta.read_text())
        except (OSError, ValueError):
            return None
        return info if not info or img.is_file() else None

    def want_board(self, fp):
        """Pone la vista previa de un video al final de la fila (segundo plano)."""
        with self.bcond:
            if fp not in self.bq:
                self.bq.append(fp)
                self.bcond.notify()

    def board_opened(self, fp, missing):
        """El reproductor abrió este video; si su vista previa falta, se hace ya (antes que las demás)."""
        with self.bcond:
            if fp == self.board_open:
                return                          # el mismo (la página pregunta cada tanto)
            self.board_open = fp
            if missing:
                self.board_urgent, self.board_since = fp, time.time()
                self.bcond.notify()

    def _board_backlog(self):
        try:   # las que faltan de videos que ya estaban (las de los nuevos llegan desde _probe)
            for row in self._q("SELECT fp FROM files WHERE probed=1 AND vindex IS NOT NULL AND duration > 0 "
                               "GROUP BY fp ORDER BY MAX(added) DESC"):
                if not self.board_paths(row["fp"])[1].is_file():
                    self.want_board(row["fp"])
        except Exception:
            log.exception("no se pudo revisar qué vistas previas faltan")

    def _board_loop(self):
        start, backlog = time.time(), False
        while True:
            if not backlog and time.time() - start > 15:     # deja arrancar primero al escaneo
                backlog = True
                self._board_backlog()
            with self.bcond:
                fp, urgent, nap = None, False, None if backlog else 5
                if self.board_urgent:
                    wait = self.board_since + BOARD_DELAY - time.time()
                    if wait <= 0:
                        fp, urgent, self.board_urgent = self.board_urgent, True, None
                    else:
                        nap = wait              # deja que el video cargue primero
                if fp is None and self.bq:
                    if self.board_urgent or self.busy():
                        nap = min(nap or 2, 2)  # estás viendo algo: las demás esperan
                    else:
                        fp = self.bq.popleft()
                if fp is None:
                    self.bcond.wait(nap)
                    continue
            done = True
            try:
                r = self.row(fp)
                if r is not None and self.board_info(r) is None:
                    done = self._make_board(r, urgent)
            except Exception:
                log.exception("no se pudo hacer la vista previa de %s", fp)
            if not done:
                with self.bcond:
                    if fp not in self.bq:
                        self.bq.appendleft(fp)  # se interrumpió: sigue después, en segundo plano

    def _make_board(self, r, urgent=False):
        """True si quedó lista (o si ese archivo no lleva); False si se interrumpió."""
        self.boards.mkdir(parents=True, exist_ok=True)
        img, meta = self.board_paths(r["fp"])
        dur = r["duration"] or 0
        if r["vindex"] is None or dur <= 0:
            meta.write_text("{}")
            return True
        src = self.path_of(r)
        if not src.is_file():
            return True     # disco desconectado o archivo movido: se reintenta en el próximo arranque
        every = max(2.0, round(dur / BOARD_MAX, 2))
        count = min(BOARD_MAX, int(dur // every) + 1)
        rows = math.ceil(count / BOARD_COLS)
        w, h = r["width"] or 16, r["height"] or 9
        if w >= h:
            tw, th = BOARD_SIDE, max(2, round(BOARD_SIDE * h / w / 2) * 2)
        else:
            tw, th = max(2, round(BOARD_SIDE * w / h / 2) * 2), BOARD_SIDE
        tmp, logf = img.with_name(f".{img.name}"), img.with_name(f".{img.stem}.log")
        fp = r["fp"]
        rate = []
        if urgent:      # -readrate va en "veces la velocidad del video": sale de cuánto pesa cada segundo
            per_s = (r["size"] or 0) / dur
            rate = ["-readrate", str(round(max(10, min(200, BOARD_BW / per_s)), 1) if per_s else "40")]
        cmd = LOW + IDLE_IO + [
            "ffmpeg", "-nostdin", "-hide_banner", "-v", "verbose", "-y", "-skip_frame", "nokey", *rate,
            "-i", str(src), "-map", f"0:{r['vindex']}", "-an", "-sn",
            # eof_action=pass: si el video tiene un solo keyframe, fps no lo tiraría
            "-vf", f"fps=fps=1/{every}:eof_action=pass,scale={tw}:{th},tile={BOARD_COLS}x{rows}",
            "-frames:v", "1", "-q:v", "6", "-f", "image2", str(tmp)]
        with open(logf, "wb") as err:
            p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=err)
            start = time.time()
            while p.poll() is None:
                # la del video abierto se deja si te cambias a otro; las demás, también si
                # empiezas a ver algo o abres un video cuya vista previa falta
                mine = fp == self.board_open
                stop = not mine if urgent else (not mine and (self.busy() or self.board_urgent is not None))
                if stop or time.time() - start > 1800:
                    p.kill()
                    p.wait()
                    tmp.unlink(missing_ok=True)
                    logf.unlink(missing_ok=True)
                    return not stop             # 30 min sin terminar: se da por perdida
                time.sleep(0.5)
        # Cuántos cuadros salieron de verdad: después del último keyframe ya no hay (y si el
        # video tiene uno solo, sale uno). La barra no pide más allá de esos.
        out = logf.read_text(errors="replace")
        made = re.findall(r"Parsed_fps_\d+ @ \S+\] \d+ frames in, (\d+) frames out", out)
        logf.unlink(missing_ok=True)
        if p.returncode != 0 or not tmp.is_file():
            last = [ln for ln in out.splitlines() if ln.strip()][-1:]
            log.warning("sin vista previa para %s: %s", r["path"], last[0] if last else f"código {p.returncode}")
            tmp.unlink(missing_ok=True)
            meta.write_text("{}")           # no se pudo (archivo raro): no se vuelve a intentar
            return True
        tmp.replace(img)
        count = max(1, min(count, int(made[-1]) if made else count))
        meta.write_text(json.dumps({"every": every, "count": count, "cols": BOARD_COLS, "rows": rows, "w": tw, "h": th}))
        return True

    # ------------------------------------------------------------------ consultas
    SELECT = ("SELECT f.*, m.title, m.thumb_mode, m.thumb_time, COALESCE(m.ver, 0) AS ver "
              "FROM files f LEFT JOIN meta m ON m.fp = f.fp")

    @staticmethod
    def to_dict(r):
        stem, ext = os.path.splitext(r["name"])
        ext = ext.lower()
        vc, ac = r["vcodec"], r["acodec"]
        native = bool(ext in NATIVE_EXT and vc in NATIVE_V and (ac is None or ac in NATIVE_A))
        folder = r["folder"]
        return {
            "id": r["fp"] if r["probed"] else None, "probed": bool(r["probed"]),
            "title": r["title"] or stem, "custom": bool(r["title"]), "original": stem,
            "name": r["name"], "ext": ext.lstrip("."), "path": r["path"], "folder": folder,
            "folder_name": folder.rsplit("/", 1)[-1] if folder else "",
            "size": r["size"], "mtime": r["mtime"], "added": r["added"],
            "duration": r["duration"], "width": r["width"], "height": r["height"], "fps": r["fps"],
            "vcodec": vc, "acodec": ac, "has_video": vc is not None, "cover": bool(r["cover"]),
            "thumb_mode": default_mode(r), "thumb_time": r["thumb_time"], "tv": r["ver"],
            "native": native, "readable": bool(r["probed"]) and (vc is not None or ac is not None),
        }

    def stats(self):
        r = self._q("SELECT COUNT(*) n, COALESCE(SUM(size),0) b, "
                    "COUNT(DISTINCT NULLIF(folder, '')) d FROM files")[0]
        root = self.root
        with self.lock:
            pending = len(self.pending)
        return {"videos": r["n"], "bytes": r["b"], "folders": r["d"], "pending": pending,
                "waiting": pending > 0 and self.busy(),
                "scanning": self.scanning, "ready": self.full_done,
                "configured": root is not None, "root_ok": root is not None and root.is_dir()}

    def _folder_rows(self, rel, recursive):
        if not recursive:
            return self._q(self.SELECT + " WHERE f.folder=?", (rel,))
        if not rel:
            return self._q(self.SELECT)
        pre = rel + "/"
        return self._q(self.SELECT + " WHERE f.folder=? OR substr(f.folder, 1, ?)=?",
                       (rel, len(pre), pre))

    def browse(self, rel, recursive=False):
        root, gen = self._snap()
        if root is None:
            raise LookupError("sin carpeta")
        rel = safe_rel(rel)
        full = root / rel if rel else root
        if not full.is_dir():
            raise FileNotFoundError(rel)
        dirs = self.quick_scan(root, rel, gen)
        folders = []
        for name in dirs:
            path = f"{rel}/{name}" if rel else name
            pre = path + "/"
            where = "(f.folder=? OR substr(f.folder, 1, ?)=?)"
            agg = self._q(f"SELECT COUNT(*) n, COALESCE(SUM(size),0) b FROM files f WHERE {where}",
                          (path, len(pre), pre))[0]
            if agg["n"] == 0 and self.full_done:
                continue  # carpetas sin videos no estorban
            thumbs = self._q(
                f"SELECT f.fp, COALESCE(m.ver, 0) ver FROM files f LEFT JOIN meta m ON m.fp=f.fp "
                f"WHERE {where} AND f.probed=1 AND (f.vcodec IS NOT NULL OR f.cover IS NOT NULL) "
                f"ORDER BY f.folder=? DESC, f.added DESC LIMIT 4", (path, len(pre), pre, path))
            subs = {r["folder"][len(pre):].split("/", 1)[0] for r in self._q(
                "SELECT DISTINCT folder FROM files WHERE substr(folder, 1, ?)=?", (len(pre), pre))}
            folders.append({"path": path, "name": name, "count": agg["n"], "size": agg["b"],
                            "subfolders": len(subs), "thumbs": [{"id": t["fp"], "tv": t["ver"]} for t in thumbs]})
        rows = self._folder_rows(rel, recursive)
        with self.lock:
            pending = len(self.pending)
        return {"path": rel, "folders": folders, "videos": [self.to_dict(r) for r in rows],
                "pending": pending, "ready": self.full_done}

    def search(self, q, limit=600):
        terms = norm_text(q).split()
        if not terms:
            return []
        out = []
        for r in self._q(self.SELECT + " WHERE f.probed=1"):
            hay = norm_text(" ".join(filter(None, (r["title"], r["name"], r["folder"]))))
            if all(t in hay for t in terms):
                out.append(self.to_dict(r))
                if len(out) >= limit:
                    break
        return out

    def row(self, fp):
        root = self.root
        if root is None:
            return None
        for r in self._q(self.SELECT + " WHERE f.fp=? AND f.probed=1", (fp,)):
            if (root / r["path"]).is_file():
                return r
        return None

    def siblings(self, folder):
        return [self.to_dict(r) for r in self._q(self.SELECT + " WHERE f.folder=? AND f.probed=1", (folder,))]

    def path_of(self, r):
        return self.root / r["path"]

    # -------------------------------------------------------------------- edición
    def set_meta(self, fp, **changes):
        with self.wlock:
            db = self._db()
            cur = db.execute("SELECT * FROM meta WHERE fp=?", (fp,)).fetchone()
            data = dict(cur) if cur else {"fp": fp, "title": None, "thumb_mode": None,
                                          "thumb_time": None, "ver": 0}
            data.update(changes)
            data["ver"] = (data.get("ver") or 0) + 1
            db.execute(
                "INSERT INTO meta(fp, title, thumb_mode, thumb_time, ver, updated) VALUES(?,?,?,?,?,?) "
                "ON CONFLICT(fp) DO UPDATE SET title=excluded.title, thumb_mode=excluded.thumb_mode, "
                "thumb_time=excluded.thumb_time, ver=excluded.ver, updated=excluded.updated",
                (fp, data["title"], data["thumb_mode"], data["thumb_time"], data["ver"], time.time()))
        r = self.row(fp)
        if r is not None:
            keep = self.thumb_file(r)  # genera la nueva de una vez
            d = self.thumbs / fp
            for p in d.glob("*.jpg"):
                if p.name != "upload.jpg" and p != keep:
                    p.unlink(missing_ok=True)
        return r

    # ----------------------------------------------------------------- capítulos
    def file_chapters(self, r):
        """Capítulos que ya trae el archivo (yt-dlp los mete con --embed-chapters)."""
        fp = r["fp"]
        if fp in self._file_chapters:
            return self._file_chapters[fp]
        try:
            out = subprocess.run(["ffprobe", "-v", "error", "-show_chapters", "-show_entries", "format=start_time",
                                  "-of", "json", str(self.path_of(r))], capture_output=True, timeout=30).stdout
            data = json.loads(out or b"{}")
        except (subprocess.TimeoutExpired, OSError, ValueError):
            return []
        try:
            t0 = float((data.get("format") or {}).get("start_time") or 0)
        except ValueError:
            t0 = 0.0
        found = {}
        for ch in data.get("chapters") or []:
            try:
                at = round(max(0.0, float(ch.get("start_time")) - t0), 1)
            except (TypeError, ValueError):
                continue
            title = re.sub(r"\s+", " ", str((ch.get("tags") or {}).get("title") or "")).strip()[:200]
            found[at] = title
        res = [{"t": k, "title": v} for k, v in sorted(found.items())]
        self._file_chapters[fp] = res
        return res

    # ------------------------------------------------------------ pistas de audio
    def audio_tracks(self, r):
        """Pistas de audio en el orden del archivo (n es la del -map 0:a:n). El navegador solo
        sabe tocar la primera; las demás van por el modo compatible."""
        fp = r["fp"]
        if fp in self._audio:
            return self._audio[fp]
        try:
            out = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
                 "stream=codec_name,channels:stream_tags=language,title:stream_disposition=default",
                 "-of", "json", str(self.path_of(r))], capture_output=True, timeout=30).stdout
            streams = json.loads(out or b"{}").get("streams") or []
        except (subprocess.TimeoutExpired, OSError, ValueError):
            return []
        tracks = []
        for n, s in enumerate(streams):
            tags = {k.lower(): v for k, v in (s.get("tags") or {}).items()}
            tracks.append({"n": n, "lang": tags.get("language", ""), "title": tags.get("title", ""),
                           "codec": s.get("codec_name") or "", "channels": s.get("channels") or 0,
                           "default": bool((s.get("disposition") or {}).get("default"))})
        self._audio[fp] = tracks
        return tracks

    def chapters(self, r):
        """(capítulos, de dónde salen): los que guardaste tú, o si no, los del archivo."""
        got = self._q("SELECT data FROM chapters WHERE fp=?", (r["fp"],))
        if got:
            try:
                return json.loads(got[0]["data"]), "custom"
            except ValueError:
                pass
        found = self.file_chapters(r)
        return found, ("file" if found else None)

    def set_chapters(self, fp, items):
        if items is None:
            self._w("DELETE FROM chapters WHERE fp=?", (fp,))
        else:
            self._w("INSERT INTO chapters(fp, data, updated) VALUES(?,?,?) "
                    "ON CONFLICT(fp) DO UPDATE SET data=excluded.data, updated=excluded.updated",
                    (fp, json.dumps(items, ensure_ascii=False), time.time()))

    def save_upload(self, fp, src_path):
        d = self.thumbs / fp
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / f".upload.{threading.get_ident()}.jpg"
        ok = self._ff(["-i", str(src_path), "-filter_complex", fill_filter("0:v:0", self.tw, self.th),
                       "-map", "[out]", "-frames:v", "1", "-q:v", "2", str(tmp)])
        if not ok:
            tmp.unlink(missing_ok=True)
            return False
        os.replace(tmp, d / "upload.jpg")
        return True

    # ------------------------------------------------------------------ miniaturas
    def _ff(self, args, timeout=120, low=False):
        try:
            p = subprocess.run((LOW if low else []) + FF + args, capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return False
        out = args[-1]
        ok = p.returncode == 0 and os.path.isfile(out) and os.path.getsize(out) > 0
        if not ok and p.stderr:
            log.warning("ffmpeg falló: %s", p.stderr.decode(errors="replace")[-400:])
        return ok

    def _render_time(self, r, t, out, w, h, low=False):
        dur = r["duration"] or 0
        t = max(0.0, min(t, max(0.0, dur - 0.05))) if dur else max(0.0, t)
        src = f"0:{r['vindex']}"
        for tt in (t, max(0.0, t - 1.0), 0.0):
            if self._ff(["-ss", f"{tt:.3f}", "-i", str(self.path_of(r)), "-filter_complex",
                         fill_filter(src, w, h), "-map", "[out]", "-frames:v", "1", "-q:v", "3", str(out)],
                        low=low):
                return True
        return False

    def _render_auto(self, r, out, low=False):
        dur = r["duration"] or 0
        start = dur * (0.2 if dur > 30 else 0.25)
        win = max(1.0, min(20.0, dur - start - 0.05)) if dur else 8.0
        # Solo keyframes: decodificar cuadro por cuadro un 4K desde el disco de Windows es lento.
        if self._ff(["-skip_frame", "nokey", "-ss", f"{start:.3f}", "-t", f"{win:.3f}",
                     "-i", str(self.path_of(r)), "-filter_complex",
                     fill_filter(f"0:{r['vindex']}", self.tw, self.th, "thumbnail=n=12"),
                     "-map", "[out]", "-frames:v", "1", "-q:v", "3", str(out)], low=low):
            return True
        return self._render_time(r, start, out, self.tw, self.th, low=low)

    def _render_cover(self, r, out, low=False):
        cover = r["cover"] or ""
        src = str(self.path_of(r))
        if cover.startswith("s"):
            return self._ff(["-i", src, "-filter_complex", fill_filter(f"0:{cover[1:]}", self.tw, self.th),
                             "-map", "[out]", "-frames:v", "1", "-q:v", "3", str(out)], low=low)
        if cover.startswith("t"):
            att = out.with_suffix(".att")
            try:
                subprocess.run(FF + [f"-dump_attachment:{cover[1:]}", str(att), "-i", src, "-t", "0",
                                     "-f", "null", "-"], capture_output=True, timeout=60)
                return att.exists() and self._ff(["-i", str(att), "-filter_complex",
                                                  fill_filter("0:v:0", self.tw, self.th), "-map", "[out]",
                                                  "-frames:v", "1", "-q:v", "3", str(out)], low=low)
            finally:
                att.unlink(missing_ok=True)
        return False

    def thumb_file(self, r, mode=None, t=None, background=False, only_ready=False):
        """Ruta de la miniatura (la genera si falta). None si el archivo no tiene imagen.
        Con only_ready=True no genera nada: devuelve False si todavía no existe."""
        fp = r["fp"]
        if mode is None:
            mode, t = default_mode(r), r["thumb_time"]
        d = self.thumbs / fp
        if mode == "custom":
            if (d / "upload.jpg").is_file():
                return d / "upload.jpg"
            mode = "auto"
        if mode == "time" and (t is None or r["vindex"] is None):
            mode = "auto"
        if mode == "cover" and not r["cover"]:
            mode = "auto"
        if mode == "auto" and r["vindex"] is None:
            if not r["cover"]:
                return None
            mode = "cover"
        key = f"t{round(t * 1000)}" if mode == "time" else mode
        out = d / f"{key}.jpg"
        if out.is_file():
            return out
        if only_ready:
            return False
        with self._fp_locks[fp]:
            if out.is_file():
                return out
            d.mkdir(parents=True, exist_ok=True)
            tmp = d / f".{key}.{threading.get_ident()}.jpg"
            sem = self.thumb_sem if not background else threading.Semaphore(1)
            with sem:
                if mode == "time":
                    ok = self._render_time(r, t, tmp, self.tw, self.th, low=background)
                elif mode == "cover":
                    ok = (self._render_cover(r, tmp, low=background)
                          or (r["vindex"] is not None and self._render_auto(r, tmp, low=background)))
                else:
                    ok = self._render_auto(r, tmp, low=background)
            if not ok:
                tmp.unlink(missing_ok=True)
                return None
            os.replace(tmp, out)
            return out

    def frame(self, r, t, w):
        """Cuadro suelto para el editor de miniaturas (se guarda en caché unas horas)."""
        if r["vindex"] is None:
            return None
        h = round(w * 9 / 16 / 2) * 2
        d = self.frames / r["fp"]
        out = d / f"{round(t * 1000)}_{w}.jpg"
        if out.is_file():
            return out
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / f".{out.stem}.{threading.get_ident()}.jpg"
        with self.frame_sem:
            ok = self._render_time(r, t, tmp, w, h)
        if not ok:
            tmp.unlink(missing_ok=True)
            return None
        os.replace(tmp, out)
        return out

    # ------------------------------------------------------------- modo compatible
    def compat_start(self, r, t, audio=None):
        """En qué instante del archivo cae el segundo 0 del modo compatible pedido en t.

        Copiando el video solo se puede empezar en un keyframe (hasta varios segundos antes
        de t), y el MP4 de salida se recorre para que su primer paquete quede en 0. Para no
        adivinar, se corre el mismo comando que el stream, solo medio segundo y con los tiempos
        originales (-copyts): el primer paquete más temprano es el 0 del stream. Lee muy
        poco, así que es rápido aun en el disco de Windows.
        Recodificando, ffmpeg arranca justo en t y no hace falta preguntar.
        Devuelve None si no se pudo averiguar: mejor reintentar que adivinar."""
        if t <= 0 or r["vindex"] is None or r["vcodec"] not in COPY_V:
            return max(0.0, t)
        try:
            p = subprocess.run(self.compat_cmd(r, t, probe=True, audio=audio), capture_output=True, text=True, timeout=60)
        except (subprocess.TimeoutExpired, OSError):
            return None
        tb, first = {}, {}
        for line in p.stdout.splitlines():
            if line.startswith("#tb "):
                idx, _, frac = line[4:].partition(":")
                num, _, den = frac.strip().partition("/")
                try:
                    tb[idx.strip()] = int(num) / int(den)
                except (ValueError, ZeroDivisionError):
                    return None
            elif line and not line.startswith("#"):
                f = [x.strip() for x in line.split(",")]   # pista, dts, pts, duración, tamaño, crc
                if len(f) > 2 and f[0] in tb and f[0] not in first:
                    try:
                        first[f[0]] = int(f[1]) * tb[f[0]]
                    except ValueError:
                        return None
        if "0" not in first:        # la pista 0 es el video
            return None
        return max(0.0, min(first.values()))

    def next_keyframe(self, r, t, window=30.0):
        """Primer keyframe después de t (en la línea de tiempo de -ss), o None. Para que un salto
        hacia adelante en modo compatible no caiga otra vez en el keyframe de donde ya ibas."""
        if r["vindex"] is None:
            return None
        try:
            out = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", f"{r['vindex']}", "-read_intervals", f"{t:.3f}%+{window:.0f}",
                 "-show_entries", "packet=pts_time,flags:format=start_time", "-of", "json", str(self.path_of(r))],
                capture_output=True, timeout=60).stdout
            data = json.loads(out or b"{}")
        except (subprocess.TimeoutExpired, OSError, ValueError):
            return None
        try:
            t0 = float((data.get("format") or {}).get("start_time") or 0)
        except ValueError:
            t0 = 0.0
        best = None
        for pk in data.get("packets") or []:
            try:
                pts = float(pk.get("pts_time")) - t0
            except (TypeError, ValueError):
                continue
            if "K" in (pk.get("flags") or "") and pts > t + 0.05 and (best is None or pts < best):
                best = pts
        return best

    def compat_cmd(self, r, t, probe=False, audio=None):
        """ffmpeg que convierte al vuelo a MP4 fragmentado lo que el navegador no reproduce.
        Con probe=True, el mismo comando pero solo medio segundo, con los tiempos del archivo
        y la lista de paquetes en texto (lo usa compat_start).
        audio: una pista de audio_tracks(); sin ella va la primera, la que tocaría el navegador."""
        vc, ac = r["vcodec"], (audio["codec"] if audio else r["acodec"])
        copy_v = r["vindex"] is not None and vc in COPY_V
        cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error"]
        if probe:
            cmd += ["-copyts", "-start_at_zero"]
        if t > 0:
            cmd += ["-ss", f"{t + (COMPAT_NUDGE if copy_v else 0):.3f}"]
            if copy_v:
                # el audio arranca en el mismo keyframe que el video; si no, ffmpeg lo cortaba
                # en t y se oía silencio desde el keyframe hasta ahí
                cmd += ["-noaccurate_seek"]
        if probe:
            cmd += ["-t", "0.5"]
        cmd += ["-i", str(self.path_of(r))]
        if r["vindex"] is not None:
            cmd += ["-map", f"0:{r['vindex']}"]
            if copy_v:
                cmd += ["-c:v", "copy"]
            else:
                # sin cuadros B: el primer cuadro sale justo en t (con B se corría dos cuadros)
                cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-bf", "0", "-pix_fmt", "yuv420p",
                        "-vf", "scale='min(1920,iw)':-2"]
        if ac:
            cmd += ["-map", f"0:a:{audio['n'] if audio else 0}"] + (
                ["-c:a", "copy"] if ac in COPY_A else ["-c:a", "aac", "-b:a", "192k", "-ac", "2"])
        if probe:
            return cmd + ["-avoid_negative_ts", "disabled", "-f", "framecrc", "-"]
        cmd += ["-avoid_negative_ts", "make_zero", "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                "-f", "mp4", "pipe:1"]
        return cmd
