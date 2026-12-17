"""Subtítulos de un video, para el botón CC del reproductor.

Salen de dos lados:
- Pistas de texto que vienen dentro del archivo (MKV, MP4, WebM; yt-dlp las mete con
  --embed-subs). Las de imagen (PGS de Blu-ray, VobSub de DVD) no se pueden pasar a texto.
- Archivos .vtt, .srt, .ass o .ssa junto al video con el mismo nombre, como los deja
  yt-dlp con --write-subs: "video.mp4" + "video.es.srt", "video.en.vtt"…

El navegador solo entiende WebVTT, así que lo demás se convierte y se guarda en
DATA_DIR/cache/subs. Como siempre, la carpeta de videos solo se lee.

Los .ass (casi todos los de anime) se convierten aquí y no con ffmpeg: traen dibujos
vectoriales que ffmpeg dejaba como texto ("m 0 0 l 100 0…"), letreros repetidos en
varias capas y letreros que siguen a la cámara con un renglón por cuadro.
"""
import hashlib
import html
import json
import logging
import os
import re
import subprocess
import threading
from pathlib import Path

log = logging.getLogger("videoteca")

SIDE_EXT = {".vtt", ".srt", ".ass", ".ssa"}
TEXT_CODECS = {"subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"}
ASS_CODECS = {"ass", "ssa"}
FF = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y"]
CACHE_V = 2   # sube cuando cambia la conversión: los .vtt viejos de la caché ya no se usan


def _charenc(path):
    """Los .srt viejos en español suelen venir en Windows-1252 en vez de UTF-8."""
    try:
        with open(path, "rb") as f:
            raw = f.read(8 * 1024 * 1024)
    except OSError:
        return []
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):  # UTF-16: ffmpeg lo reconoce solo
        return []
    try:
        raw.decode("utf-8")
        return []
    except UnicodeDecodeError:
        return ["-sub_charenc", "CP1252"]


def _read_text(path):
    raw = Path(path).read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


# --------------------------------------------------------------------- .ass → WebVTT
_BLOCK = re.compile(r"\{([^}]*)\}")
_DRAW = re.compile(r"\\p\s*(-?\d+)")
_AN = re.compile(r"\\an\s*(\d)")
_A = re.compile(r"\\a\s*(\d+)")                       # numeración vieja de SSA
_POS = re.compile(r"\\(?:pos|move)\s*\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)")
_ITAL = re.compile(r"\\i(?!clip)\s*([01]?)")
_EV_FORMAT = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"]


def _ass_time(s):
    h, m, sec = s.strip().split(":")
    return int(h) * 3600 + int(m) * 60 + float(sec)


def _vtt_time(t):
    ms = max(0, round(t * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"


def _ass_text(raw, top, italic0, play_y):
    """Texto de un renglón sin etiquetas. Devuelve (texto, arriba) o None si no se ve nada."""
    out, draw, ital = [], False, italic0
    if ital:
        out.append("<i>")

    def emit(chunk):
        if chunk and not draw:
            chunk = chunk.replace("\\N", "\n").replace("\\n", " ").replace("\\h", "\u00a0")
            out.append(html.escape(chunk, quote=False))

    pos = 0
    for m in _BLOCK.finditer(raw):
        emit(raw[pos:m.start()])
        pos = m.end()
        tags = m.group(1)
        if "\\" not in tags:          # {un comentario}
            continue
        for d in _DRAW.findall(tags):
            draw = int(d) > 0         # \p1: lo que sigue es un dibujo, no texto
        an = _AN.findall(tags)
        if an:
            top = an[-1] in "789"
        else:
            a = _A.findall(tags)
            if a:
                top = int(a[-1]) in (5, 6, 7)
        p = _POS.findall(tags)
        if p:
            try:
                top = float(p[-1][1]) < play_y / 2
            except ValueError:
                pass
        want = ital
        if "\\r" in tags:
            want = italic0
        for x in _ITAL.findall(tags):
            want = (x == "1") if x else italic0
        if want != ital:
            out.append("<i>" if want else "</i>")
            ital = want
    emit(raw[pos:])
    if ital:
        out.append("</i>")
    text = re.sub(r"<i>(\s*)</i>", r"\1", "".join(out))
    text = "\n".join(line.strip() for line in text.split("\n") if line.strip())
    if not re.sub(r"</?i>", "", text).strip():
        return None
    return text, top


def ass_to_vtt(src):
    """Convierte el texto de un .ass/.ssa a WebVTT.

    - Los dibujos (\\p1) se quitan; las etiquetas también.
    - Lo que va arriba (\\an7-9, o \\pos en la mitad de arriba) sale con "line:0".
    - Renglones con el mismo texto que se tocan o se enciman se juntan en uno: capas de un
      mismo letrero, o letreros que siguen a la cámara con un renglón por cuadro (cientos
      de cambios por segundo que en la página se veían como parpadeo).
    """
    section, play_y = "", 288.0
    st_format, ev_format, styles, events = None, None, {}, []
    for raw in src.splitlines():
        line = raw.strip()
        if line.startswith("[") and line.endswith("]"):
            section = line.lower()
            continue
        key, sep, val = line.partition(":")
        if not sep:
            continue
        key, val = key.strip().lower(), val.strip()
        if section == "[script info]" and key == "playresy":
            try:
                play_y = float(val) or play_y
            except ValueError:
                pass
        elif section in ("[v4+ styles]", "[v4 styles]"):
            if key == "format":
                st_format = [x.strip().lower() for x in val.split(",")]
            elif key == "style" and st_format:
                d = dict(zip(st_format, (x.strip() for x in val.split(",", len(st_format) - 1))))
                try:
                    al = int(d.get("alignment", "2"))
                except ValueError:
                    al = 2
                top = al in (7, 8, 9) if section == "[v4+ styles]" else al in (5, 6, 7)
                styles[d.get("name", "").lower()] = (top, d.get("italic", "0") not in ("0", ""))
        elif section == "[events]":
            if key == "format":
                ev_format = [x.strip().lower() for x in val.split(",")]
            elif key == "dialogue":
                fmt = ev_format or _EV_FORMAT
                d = dict(zip(fmt, val.split(",", len(fmt) - 1)))
                try:
                    start, end = _ass_time(d["start"]), _ass_time(d["end"])
                except (KeyError, ValueError):
                    continue
                if end <= start:
                    continue
                top, italic = styles.get(d.get("style", "").strip().lower().lstrip("*"), (False, False))
                got = _ass_text(d.get("text", ""), top, italic, play_y)
                if got:
                    events.append([start, end, got[0], got[1]])

    events.sort(key=lambda e: (e[3], e[2], e[0]))
    merged = []
    for e in events:
        last = merged[-1] if merged else None
        if last and last[2] == e[2] and last[3] == e[3] and e[0] <= last[1] + 0.06:
            last[1] = max(last[1], e[1])
        else:
            merged.append(e)
    merged.sort(key=lambda e: e[0])
    parts = ["WEBVTT", ""]
    for start, end, text, top in merged:
        parts += [f"{_vtt_time(start)} --> {_vtt_time(end)}{' line:0' if top else ''}", text, ""]
    return "\n".join(parts)


def _write(out, text):
    tmp = out.with_name(f".{out.name}.{threading.get_ident()}")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(out)


class Subs:
    def __init__(self, data_dir):
        self.dir = Path(data_dir) / "cache" / "subs"
        self.dir.mkdir(parents=True, exist_ok=True)
        for f in self.dir.iterdir():           # restos de una conversión vieja o interrumpida
            if not f.name.endswith(f"-v{CACHE_V}.vtt"):
                f.unlink(missing_ok=True)
        self._inner = {}   # huella del video -> pistas incrustadas (el contenido no cambia)
        self._locks = {}
        self._lock = threading.Lock()

    def _lock_for(self, name):
        with self._lock:
            return self._locks.setdefault(name, threading.Lock())

    # ------------------------------------------------------------------ listas
    def _embedded(self, path, fp):
        if fp in self._inner:
            return self._inner[fp]
        try:
            out = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "s", "-show_entries",
                 "stream=index,codec_name:stream_tags:stream_disposition=default,forced",
                 "-of", "json", str(path)], capture_output=True, timeout=30).stdout
            streams = json.loads(out or b"{}").get("streams", [])
        except (subprocess.TimeoutExpired, ValueError, OSError):
            return []
        found = []
        for s in streams:
            if s.get("codec_name") not in TEXT_CODECS:
                continue
            tags = {k.lower(): v for k, v in (s.get("tags") or {}).items()}
            disp = s.get("disposition") or {}
            found.append({"key": f"s{s['index']}", "lang": tags.get("language", ""), "title": tags.get("title", ""),
                          "forced": bool(disp.get("forced")), "default": bool(disp.get("default")),
                          "codec": s.get("codec_name")})
        self._inner[fp] = found
        return found

    @staticmethod
    def _sidecars(path):
        stem, found = path.stem, []
        try:
            names = sorted(os.listdir(path.parent))
        except OSError:
            return found
        for name in names:
            base, ext = os.path.splitext(name)
            if ext.lower() not in SIDE_EXT or not (base == stem or base.startswith(stem + ".")):
                continue
            f = path.parent / name
            try:
                st = f.stat()
            except OSError:
                continue
            parts = [p for p in base[len(stem) + 1:].split(".") if p]
            forced = any(p.lower() == "forced" for p in parts)
            lang = next((p for p in parts if p.lower() != "forced"), "")
            # la llave cambia si el archivo cambia, así la caché nunca queda vieja
            key = "f" + hashlib.sha1(f"{name}|{st.st_size}|{int(st.st_mtime)}".encode()).hexdigest()[:12]
            found.append({"key": key, "lang": lang, "title": "", "forced": forced, "default": False, "file": f})
        return found

    def list(self, path, fp):
        hide = ("file", "codec")
        return [{k: v for k, v in t.items() if k not in hide} for t in self._sidecars(path) + self._embedded(path, fp)]

    # -------------------------------------------------------------------- WebVTT
    def _out(self, fp, key):
        return self.dir / f"{fp}-{key}-v{CACHE_V}.vtt"

    def vtt(self, path, fp, key):
        """Ruta de un .vtt listo para el navegador, o None si esa pista no existe o no se pudo leer."""
        if key.startswith("s"):
            tracks = self._embedded(path, fp)
            if not any(t["key"] == key for t in tracks):
                return None
            out = self._out(fp, key)
            if not out.is_file():
                self._extract(path, fp, tracks)
            return out if out.is_file() else None

        side = next((t for t in self._sidecars(path) if t["key"] == key), None)
        if side is None:
            return None
        ext = side["file"].suffix.lower()
        if ext == ".vtt":
            return side["file"]                # ya es WebVTT: se manda tal cual
        out = self.dir / f"{key}-v{CACHE_V}.vtt"
        if out.is_file():
            return out
        with self._lock_for(out.name):         # dos peticiones a la vez: se convierte una sola vez
            if out.is_file():
                return out
            if ext in (".ass", ".ssa"):
                try:
                    _write(out, ass_to_vtt(_read_text(side["file"])))
                except OSError as e:
                    log.warning("subtítulos %s: %s", key, e)
                    return None
                return out
            tmp = out.with_name(f".{out.name}.tmp")
            if not self._ff(_charenc(side["file"]) + ["-i", str(side["file"]), "-c:s", "webvtt", "-f", "webvtt", str(tmp)], key):
                tmp.unlink(missing_ok=True)
                return None
            tmp.replace(out)
        return out

    @staticmethod
    def _ff(args, what, timeout=900):
        try:
            p = subprocess.run(FF + args, capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            log.warning("subtítulos %s: ffmpeg tardó demasiado", what)
            return False
        if p.returncode != 0:
            log.warning("subtítulos %s: %s", what, p.stderr.decode(errors="replace")[-300:])
        return p.returncode == 0

    def _extract(self, path, fp, tracks):
        """Saca todas las pistas de texto de una sola pasada: hay que leer el archivo completo
        (en un episodio de 1.5 GB desde el disco de Windows son varios segundos) y así se lee
        una vez aunque luego cambies de idioma."""
        with self._lock_for(fp):
            todo = [t for t in tracks if not self._out(fp, t["key"]).is_file()]
            if not todo:
                return

            def outputs(t, as_ass):
                tmp = self.dir / f".{fp}-{t['key']}.{'ass' if as_ass else 'vtt'}"
                codec = ["-c:s", "copy", "-f", "ass"] if as_ass else ["-c:s", "webvtt", "-f", "webvtt"]
                return tmp, ["-map", f"0:{t['key'][1:]}"] + codec + [str(tmp)]

            def finish(t, tmp):
                try:
                    if tmp.is_file() and tmp.stat().st_size > 0:
                        if tmp.suffix == ".ass":
                            _write(self._out(fp, t["key"]), ass_to_vtt(tmp.read_text(encoding="utf-8", errors="replace")))
                        else:
                            tmp.replace(self._out(fp, t["key"]))
                finally:
                    tmp.unlink(missing_ok=True)

            plan = [(t, *outputs(t, t["codec"] in ASS_CODECS)) for t in todo]
            if self._ff(["-i", str(path)] + [a for _, _, args in plan for a in args], fp):
                for t, tmp, _ in plan:
                    finish(t, tmp)
                return
            # si una pista hace fallar la pasada completa, cada una por su lado (y las .ass que
            # no se dejen copiar, con la conversión de ffmpeg)
            for t, tmp, args in plan:
                tmp.unlink(missing_ok=True)
                ok = self._ff(["-i", str(path)] + args, t["key"])
                if not ok and tmp.suffix == ".ass":
                    tmp.unlink(missing_ok=True)
                    tmp, args = outputs(t, False)
                    ok = self._ff(["-i", str(path)] + args, t["key"])
                if ok:
                    finish(t, tmp)
                else:
                    tmp.unlink(missing_ok=True)
