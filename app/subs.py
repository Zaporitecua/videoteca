"""Subtítulos de un video, para el botón CC del reproductor.

Salen de dos lados:
- Pistas de texto que vienen dentro del archivo (MKV, MP4, WebM; yt-dlp las mete con
  --embed-subs). Las de imagen (PGS de Blu-ray, VobSub de DVD) no se pueden pasar a texto.
- Archivos .vtt, .srt, .ass o .ssa junto al video con el mismo nombre, como los deja
  yt-dlp con --write-subs: "video.mp4" + "video.es.srt", "video.en.vtt"…

El navegador solo entiende WebVTT, así que lo demás se convierte con ffmpeg y se guarda en
DATA_DIR/cache/subs. Como siempre, la carpeta de videos solo se lee.
"""
import hashlib
import json
import logging
import os
import subprocess
import threading
from pathlib import Path

log = logging.getLogger("videoteca")

SIDE_EXT = {".vtt", ".srt", ".ass", ".ssa"}
TEXT_CODECS = {"subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"}
FF = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y"]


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


class Subs:
    def __init__(self, data_dir):
        self.dir = Path(data_dir) / "cache" / "subs"
        self.dir.mkdir(parents=True, exist_ok=True)
        self._inner = {}   # huella del video -> pistas incrustadas (el contenido no cambia)
        self._locks = {}
        self._lock = threading.Lock()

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
                          "forced": bool(disp.get("forced")), "default": bool(disp.get("default"))})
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
        side = [{k: v for k, v in t.items() if k != "file"} for t in self._sidecars(path)]
        return side + self._embedded(path, fp)

    # -------------------------------------------------------------------- WebVTT
    def vtt(self, path, fp, key):
        """Ruta de un .vtt listo para el navegador, o None si esa pista no existe o no se pudo leer."""
        if key.startswith("s"):
            if not any(t["key"] == key for t in self._embedded(path, fp)):
                return None
            out = self.dir / f"{fp}-{key}.vtt"
            src = ["-i", str(path), "-map", f"0:{key[1:]}"]
        else:
            side = next((t for t in self._sidecars(path) if t["key"] == key), None)
            if side is None:
                return None
            if side["file"].suffix.lower() == ".vtt":
                return side["file"]            # ya es WebVTT: se manda tal cual
            out = self.dir / f"{key}.vtt"
            src = _charenc(side["file"]) + ["-i", str(side["file"])]
        if out.is_file():
            return out
        with self._lock:
            lock = self._locks.setdefault(out.name, threading.Lock())
        with lock:                             # dos peticiones a la vez: se convierte una sola vez
            if out.is_file():
                return out
            tmp = out.with_suffix(".tmp")
            try:
                # sacar una pista incrustada obliga a leer todo el archivo: en videos
                # grandes tarda unos segundos la primera vez
                p = subprocess.run(FF + src + ["-c:s", "webvtt", "-f", "webvtt", str(tmp)],
                                   capture_output=True, timeout=600)
            except subprocess.TimeoutExpired:
                tmp.unlink(missing_ok=True)
                return None
            if p.returncode != 0 or not tmp.is_file():
                log.warning("subtítulos %s: %s", key, p.stderr.decode(errors="replace")[-300:])
                tmp.unlink(missing_ok=True)
                return None
            tmp.replace(out)
        return out
