"""Imagen de fondo personalizada que se sube desde la app.

Todo con ffmpeg (ya viene en el contenedor): se revisa que sea de verdad una imagen, se
re-codifica (sin los metadatos del archivo original) y, si tiene un fondo de un solo
color, se vuelve transparente para que en la página solo quede la figura. Se guarda en
DATA_DIR/fondo, así que sobrevive reinicios y reconstrucciones del contenedor.
"""
import json
import shutil
import subprocess
import threading
import time
from pathlib import Path

from i18n import Msg

OK_CODECS = {"mjpeg", "png", "webp", "gif", "bmp", "tiff"}
MAX_SIDE = 3840          # hasta 4K se conserva tal cual; más grande se reduce
MIN_SIDE = 200
FF = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y"]


class FondoError(Msg):
    """Mensaje para quien subió la imagen (la llave se traduce en i18n.py)."""


def _run(cmd, timeout=90):
    try:
        return subprocess.run(cmd, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise FondoError("fondo.timeout")


def probe(path):
    p = _run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
              "stream=codec_name,width,height", "-of", "json", str(path)], timeout=30)
    try:
        s = json.loads(p.stdout or b"{}")["streams"][0]
    except (ValueError, KeyError, IndexError):
        raise FondoError("fondo.unreadable")
    if s.get("codec_name") not in OK_CODECS:
        raise FondoError("fondo.not_image")
    w, h = int(s.get("width") or 0), int(s.get("height") or 0)
    if min(w, h) < MIN_SIDE:
        raise FondoError("fondo.too_small", w=w, h=h, min=MIN_SIDE)
    if max(w, h) > 16000:
        raise FondoError("fondo.too_large", w=w, h=h)
    return w, h


def flat_color(path):
    """Color del fondo si la orilla de la imagen es de un solo color (p. ej. un wallpaper vectorial)."""
    W, H = 96, 54
    p = _run(FF[:-1] + ["-i", str(path), "-frames:v", "1", "-vf", f"scale={W}:{H}:flags=area",
                        "-f", "rawvideo", "-pix_fmt", "rgba", "-"], timeout=30)
    data = p.stdout
    if len(data) != W * H * 4:
        return None
    px = lambda x, y: data[(y * W + x) * 4:(y * W + x) * 4 + 4]
    border = [px(x, 0) for x in range(W)] + [px(x, H - 1) for x in range(W)] + \
             [px(0, y) for y in range(1, H - 1)] + [px(W - 1, y) for y in range(1, H - 1)]
    solid = [b for b in border if b[3] > 200]
    if len(solid) < len(border) * 0.5:
        return None  # ya es transparente en la orilla: no hay nada que quitar
    med = [sorted(b[i] for b in solid)[len(solid) // 2] for i in range(3)]
    near = sum(1 for b in solid if sum((b[i] - med[i]) ** 2 for i in range(3)) <= 24 ** 2)
    if near < len(border) * 0.6:
        return None
    return "#{:02x}{:02x}{:02x}".format(*med)


class Fondo:
    def __init__(self, data_dir):
        self.dir = Path(data_dir) / "fondo"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.orig = self.dir / "original.png"
        self.meta_file = self.dir / "fondo.json"
        self.lock = threading.Lock()

    # ------------------------------------------------------------------ estado
    def image(self):
        for name in ("fondo.webp", "fondo.png"):
            p = self.dir / name
            if p.is_file():
                return p
        return None

    def meta(self):
        try:
            return json.loads(self.meta_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def version(self):
        img = self.image()
        return int(img.stat().st_mtime) if img else 0

    # ----------------------------------------------------------------- cambios
    def save(self, src):
        """Nueva imagen subida. Por defecto quita el fondo liso si lo detecta."""
        probe(src)
        with self.lock:
            tmp = self.dir / ".original.tmp.png"
            p = _run(FF + ["-i", str(src), "-frames:v", "1",
                           # solo reduce (nunca agranda) para que quepa en MAX_SIDE×MAX_SIDE
                           "-vf", f"scale='min(iw,{MAX_SIDE})':'min(ih,{MAX_SIDE})':"
                                  f"force_original_aspect_ratio=decrease:flags=lanczos,format=rgba",
                           str(tmp)])
            if p.returncode != 0 or not tmp.is_file():
                tmp.unlink(missing_ok=True)
                raise FondoError("fondo.decode")
            tmp.replace(self.orig)
            meta = {"color": flat_color(self.orig), "subido": time.time()}
            meta["quitar"] = bool(meta["color"])
            self._render(meta)
            return meta

    def set_quitar(self, quitar):
        with self.lock:
            meta = self.meta()
            if not self.orig.is_file():
                raise FondoError("fondo.no_custom")
            meta["quitar"] = bool(quitar) and bool(meta.get("color"))
            self._render(meta)
            return meta

    def delete(self):
        with self.lock:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.dir.mkdir(parents=True, exist_ok=True)

    def _render(self, meta):
        vf = "format=rgba"
        if meta.get("quitar") and meta.get("color"):
            # similitud ~13/255 (ruido de JPEG) y orilla suave hasta ~40/255
            vf = f"colorkey=0x{meta['color'][1:]}:0.03:0.06,format=rgba"
        out_webp, out_png = self.dir / ".fondo.tmp.webp", self.dir / ".fondo.tmp.png"
        p = _run(FF + ["-i", str(self.orig), "-vf", vf + ",format=yuva420p", "-c:v", "libwebp",
                       "-quality", "85", "-compression_level", "4", str(out_webp)])
        if p.returncode == 0 and out_webp.is_file() and out_webp.stat().st_size > 0:
            final = self.dir / "fondo.webp"
            out_webp.replace(final)
        else:  # ffmpeg sin libwebp: PNG
            out_webp.unlink(missing_ok=True)
            p = _run(FF + ["-i", str(self.orig), "-vf", vf, str(out_png)])
            if p.returncode != 0 or not out_png.is_file():
                out_png.unlink(missing_ok=True)
                raise FondoError("fondo.render")
            final = self.dir / "fondo.png"
            out_png.replace(final)
        for other in ("fondo.webp", "fondo.png"):
            if self.dir / other != final:
                (self.dir / other).unlink(missing_ok=True)
        tmp = self.meta_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta), encoding="utf-8")
        tmp.replace(self.meta_file)
