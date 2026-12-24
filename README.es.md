# videoteca

[English](README.md) · **Español**

**Tu carpeta de videos con cara de YouTube. Autoalojada, en un contenedor.** Apúntala a la carpeta donde guardas tus videos descargados: muestra carpetas y videos en cuadrícula, los reproduce en el navegador y te deja ponerle a cada uno **un título bonito** y **la miniatura que tú elijas**, sin renombrar ni tocar tus archivos.

![vibe-coded](https://img.shields.io/badge/vibe--coded-hecho_con_IA-b8323a)
![Docker](https://img.shields.io/badge/Docker-listo-1d1b1f?logo=docker&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-24346e?logo=python&logoColor=white)
![ffmpeg](https://img.shields.io/badge/ffmpeg-incluido-ebe5d9)
![i18n](https://img.shields.io/badge/UI-ES_%7C_EN-ebe5d9)
![Licencia](https://img.shields.io/badge/licencia-Apache_2.0-ebe5d9)

> [!NOTE]
> **Este es un proyecto vibe-codeado.** Casi todo el código se escribió conversando con una IA (Claude, de Anthropic): yo describía qué quería, cómo debía verse y qué fallaba, y la IA escribía y probaba el código. Lo uso y funciona, pero no ha pasado por una revisión formal de código. Úsalo con criterio, sobre todo si lo expones fuera de tu red.

![Pantalla principal de videoteca](docs/es/home.jpg)

## ¿Qué es?

Me gusta *poseer* lo que veo: videos musicales, sets en vivo, arte audiovisual que a veces desaparece de YouTube de un día para otro. Por eso los descargo y los guardo en mi disco, con su nombre original para poder buscarlos después. Eso funciona, pero navegar una carpeta llena de `artista_-_cancion_(Official_Video)_[4K].mp4` es feo. videoteca es la cara bonita de esa carpeta. Hace buena pareja con [ytdl-web](https://github.com/Zaporitecua/ytdl-web): uno descarga, el otro muestra.

- **Carpetas como playlists.** Tus carpetas y subcarpetas aparecen como pilas de miniaturas, y los videos en cuadrícula con duración, resolución y tamaño. Ordena por nombre, fecha, duración o peso, o incluye todas las subcarpetas a la vez.
- **Tu título y tu miniatura. Opcional.** Si no cambias nada, se usa el nombre del archivo y una miniatura automática. Si quieres:
  - **Título:** el que quieras. *Limpiar* quita cosas como `(Official Video)`, `[4K]` o guiones bajos; *Original* regresa al nombre del archivo.
  - **Miniatura:** automática, **un segundo exacto** (barra, cuadro por cuadro, tira de 12 cuadros o "usar el cuadro donde va el reproductor"), la **portada incrustada** del archivo (yt-dlp mete ahí la miniatura original de YouTube) o **tu propia imagen**. Todo se ajusta a 16:9; los videos verticales o 4:3 se rellenan con el mismo cuadro desenfocado.
- **Un reproductor como el de YouTube**, con controles propios para que todo esté a la vista: reproducir, siguiente, volumen, **subtítulos**, **pista de audio** (en videos con varios idiomas o comentarios; recuerda el idioma que elijas para los siguientes), **velocidad** (de 0.25× a 2×), **bucle** (repite el video sin parar hasta que lo quites), imagen en imagen, **modo cine** (a todo lo ancho, con la lista de la carpeta abajo) y pantalla completa. Con atajos de teclado: `k` o espacio para pausar, `←` `→` 5 s, `j` `l` 10 s, `f` pantalla completa, `t` modo cine, `c` subtítulos, `+` `-` tamaño de subtítulos, `m` silencio, `r` bucle, `b` marcar un capítulo, `Ctrl` + `←` `→` capítulo anterior o siguiente, `<` `>` velocidad, `i` estadísticas (cuadros perdidos, búfer, modo; sirve para saber de dónde sale un tirón).
- **Vista previa en la barra**: al pasar el mouse por la barra de tiempo (o al arrastrarla) sale arriba un cuadrito de ese momento, como en YouTube. **Apagada por defecto** (`PREVIEWS=1` en `.env` la prende) por lo que cuesta: para hacer cada una se lee el archivo completo, así que la primera vez la app recorre todos los videos de la videoteca, uno por uno y solo mientras no se reproduce nada. Ya hechas se guardan (una imagen de unos cientos de KB por video) y de ahí en adelante solo se hacen las de los videos nuevos. Si el video que abres todavía no tiene la suya, se hace en ese momento, leyendo despacio para que no se trabe. Mientras no está, la barra muestra solo el tiempo. Las de los videos que borras no se quitan solas (así un disco desconectado no las borra todas); en **ajustes** hay un botón para borrar las que ya no se usan, que no hace nada mientras no encuentre la carpeta de videos.
- **Subtítulos** que vienen dentro del archivo (MKV, MP4, WebM; `--embed-subs` de yt-dlp) o que están junto a él con el mismo nombre, como los deja `--write-subs` de yt-dlp (`video.mp4` + `video.es.srt`). Sirven `.srt`, `.vtt` y `.ass` (de los de anime se quitan los dibujos y las capas repetidas, y los letreros van arriba). Si los prendes, los siguientes videos los prenden solos en el mismo idioma. Su tamaño va de 75% a 200% (menú CC, o `+` `-`).
- **Capítulos propios**, como los de YouTube pero sin escribir una descripción: presiona `b` mientras ves el video, escribe el nombre y Enter (sirve también en pantalla completa). Se ven como marcas en la barra, con el nombre al pasar el mouse y junto al tiempo, y debajo del video hay una lista para saltar, renombrar, ajustarlos al momento actual o quitarlos. Si el video ya tiene capítulos en YouTube, cópialos de la descripción o de su lista de capítulos y pégalos con `Ctrl+V` en la página del video: se abre un cuadro para revisarlos y agregarlos (o reemplazar los que tengas). También puedes copiar los tuyos en ese mismo formato. Si el archivo ya trae capítulos (`--embed-chapters` de yt-dlp), salen solos. Se guardan en el servidor y siguen al video aunque lo muevas de carpeta.
- **Seguir viendo** en la página principal: el último video que dejaste a medias, listo para continuar sin buscarlo, con su carpeta a un clic por si prefieres ver otro de ahí. Si lo terminaste, te ofrece el que sigue en su carpeta (el siguiente capítulo).
- **Reanuda donde te quedaste** (barra roja en la miniatura) y pasa al **siguiente** video de la carpeta al terminar (salvo con el bucle prendido). *Limpiar avance* quita todas las barras.
- **Reproduce casi todo.** MP4, WebM y MKV con H.264, VP9 o AV1 van directo. Lo que el navegador no soporta (AVI, WMV, FLV, MPEG-4 Part 2, audio AC-3/DTS…) se convierte al vuelo con ffmpeg. Si la reproducción se traba, a los pocos segundos se reanuda sola.
- **Tus archivos no se tocan.** Tus discos se montan en solo lectura. Títulos y miniaturas siguen a cada video por una huella de su contenido, así que **si lo renombras o lo mueves, los conserva**.
- **Búsqueda** por título, nombre de archivo o carpeta, sin importar acentos (atajo: `/`). **Buscar en YouTube** por el nombre original, o copiarlo.
- **Imagen de fondo opcional**, deslavada a propósito para que resalten los videos. Por defecto no hay ninguna.
- **Tema claro y oscuro**, **español e inglés** (sigue a tu navegador; se cambia con el selector **ES · EN**), funciona en celular y **sin internet**: fuentes e íconos vienen incluidos.

<table>
  <tr>
    <td width="50%"><img src="docs/es/watch.jpg" alt="Viendo un video, con el resto de la carpeta al lado"></td>
    <td width="50%"><img src="docs/es/editor.jpg" alt="Eligiendo el segundo exacto de la miniatura"></td>
  </tr>
  <tr>
    <td><img src="docs/es/theater-dark.jpg" alt="Modo cine con el tema oscuro"></td>
    <td><img src="docs/es/settings.jpg" alt="Ajustes: eligiendo la carpeta de videos"></td>
  </tr>
</table>

<p align="center"><img src="docs/es/mobile.jpg" width="300" alt="Vista en celular"></p>

> Los videos de las capturas son demos ficticios generados con ffmpeg.

## Levantarlo

Solo necesitas **Docker** con **Docker Compose**. Se hizo y se probó en Windows con Docker dentro de WSL2; en Linux y macOS también debería funcionar, ajustando `HOST_DIR` (más abajo).

```bash
git clone https://github.com/Zaporitecua/videoteca.git
cd videoteca
docker compose up -d --build
```

Abre **http://localhost:8080**, entra a **ajustes** (el ícono de controles, arriba a la derecha) y elige la carpeta de tus videos: navegando por los discos o escribiendo la ruta como la ves en Windows (`C:\Users\tú\Videos`). Se puede cambiar cuando quieras, sin tocar el servidor.

La primera construcción tarda un par de minutos porque instala ffmpeg; las siguientes, segundos. La primera vez analiza todos los videos (duración, resolución, códecs) y va generando las miniaturas en segundo plano; puedes empezar a ver desde el principio. Mientras un video corre, ese trabajo espera a que pauses, para no quitarle disco ni CPU. Después solo revisa cambios cada `SCAN_INTERVAL` segundos, o al instante con el botón ↻.

**Fuera de WSL** (Linux nativo, macOS), `/mnt` no es donde están tus archivos. Copia `.env.example` como `.env` y pon en `HOST_DIR` lo que la app puede ver, por ejemplo `HOST_DIR=/home/tu_usuario` o `HOST_DIR=/Users/tu_usuario`. En hosts con SELinux (Fedora, RHEL, Oracle Linux) usa `:ro,z` en ese volumen.

Si el puerto 8080 ya está ocupado (por ejemplo, por [ytdl-web](https://github.com/Zaporitecua/ytdl-web)), crea un archivo `.env` con `PORT=8081` y abre http://localhost:8081.

### Comandos útiles

```bash
docker compose logs -f videoteca      # ver qué está pasando
docker compose restart videoteca      # reiniciar
docker compose down                   # detenerlo (tus títulos y miniaturas se quedan en el volumen)
git pull && docker compose up -d --build   # actualizar a la última versión del proyecto
```

### Sin Compose

```bash
docker build -t videoteca .
docker run -d --name videoteca -p 8080:8080 \
  -v /mnt:/host:ro -v videoteca-datos:/data \
  --restart unless-stopped videoteca
```

`/mnt` es lo que la app puede ver de tu equipo (en solo lectura). Para usar otra carpeta, cámbiala en los dos lados: `-v /home/tu_usuario:/host:ro -e HOST_DIR=/home/tu_usuario`.

### Ponerle contraseña

No tiene cuentas de usuario: está pensada para tu propia computadora o tu red de casa. Si más gente puede entrar, llena `APP_PASSWORD` en `docker-compose.yml` y el navegador pedirá usuario (`APP_USER`, `admin` por defecto) y contraseña antes de mostrar nada. **No la expongas a internet sin contraseña**, y ponla detrás de un proxy con HTTPS (Nginx, Caddy, Traefik…): sin HTTPS la contraseña viaja sin cifrar.

Lo que cambia algo (carpeta, títulos, fondo) solo se acepta si viene de la propia página, así que otro sitio que visites no puede hacerlo por ti.

## Tus archivos no se tocan

- El contenedor ve tus discos en **solo lectura** (`HOST_DIR` montado con `:ro`).
- Títulos, miniaturas, ajustes, tu imagen de fondo y la caché viven en el volumen `datos` (`/data`).
- Cada video se identifica por una huella de su contenido (tamaño + tres trozos del archivo), así que **si lo renombras, lo mueves de carpeta o cambias la carpeta de la videoteca, conserva su título y su miniatura**.
- El avance visto (las barras rojas) se guarda en cada navegador, no en el servidor.

## Modo compatible

El navegador reproduce directo MP4, WebM y MKV con H.264, VP9 o AV1. Para todo lo demás, ffmpeg convierte el video **al vuelo** a MP4 fragmentado (copiando la pista de video cuando se puede, así que es ligero) y la página muestra su propia barra de avance. También se usa cuando eliges una pista de audio que no es la primera, porque el navegador solo sabe tocar esa. Copiando el video solo se puede empezar en un keyframe, así que al saltar puede arrancar unos segundos antes del punto que elegiste (el tiempo y los subtítulos siguen exactos). Si un video "nativo" falla, cambia solo a este modo; también puedes activarlo con el botón *modo compatible*, útil cuando un video se ve pero no suena.

## Imagen de fondo

Por defecto no hay ninguna. En **ajustes → imagen de fondo** subes la tuya (clic o arrastrar; JPG, PNG, WebP o GIF de hasta 64 MB, suficiente para una imagen 4K) y cambia al momento. Se ve deslavada y sin brillo, como ambiente: lo que resalta son los videos.

- El servidor revisa que sea de verdad una imagen y la vuelve a guardar (sin los metadatos del archivo original) en el volumen `datos`, así que sobrevive reinicios y reconstrucciones.
- Si tiene un fondo de un solo color (como un wallpaper vectorial), ese color se vuelve transparente para que solo quede la figura. Se puede desactivar con *quitar fondo liso*.
- *Quitar fondo* regresa a la página sin imagen y **borra tu imagen del servidor**.

Al inicio de `app/static/style.css` (con valores para tema claro y oscuro) puedes ajustar `--art-opacity` (qué tanto se ve), `--art-pos` / `--art-size` (dónde se ancla y de qué tamaño) y `--accent` (color de acento).

## Configuración

Todo se ajusta con variables de entorno en `docker-compose.yml` (o en `.env`):

| Variable | Default | Qué hace |
|---|---|---|
| `PORT` | `8080` | Puerto en tu equipo (solo en `.env`; dentro del contenedor siempre es 8080). |
| `HOST_DIR` | `/mnt` | Lo que la app puede ver de tu equipo, en solo lectura. En WSL, `/mnt` = tus discos de Windows. Para limitarla: `HOST_DIR=/mnt/c/Users/TU_USUARIO`. |
| `VIDEOS_DIR` | vacío | Carpeta inicial (opcional); luego se cambia desde ajustes. |
| `LIBRARY_NAME` | vacío | Nombre de arriba. Vacío = *Mi videoteca* / *My videoteca*. |
| `SCAN_INTERVAL` | `60` | Segundos entre revisiones de la carpeta. |
| `FFMPEG_JOBS` | `2` | Videos que se analizan y miniaturas que se generan en paralelo. |
| `THUMB_WIDTH` | `960` | Ancho de las miniaturas. |
| `APP_USER` / `APP_PASSWORD` | `admin` / vacío | Si pones `APP_PASSWORD`, el navegador pide usuario y contraseña. |
| `MAX_UPLOAD_MB` | `64` | Tamaño máximo de la imagen de fondo que se puede subir. |
| `PREVIEWS` | `0` | `1` prende la vista previa en la barra de tiempo. La primera vez lee todos los videos de la videoteca (solo mientras no se reproduce nada): mucho disco, algo de CPU. Ver `.env.example`. |

Notas:

- Corre como usuario sin privilegios (UID 1000, el de WSL/Ubuntu). Si tus videos están en un disco de Linux y ese usuario no puede leerlos, agrega `user: "TU_UID:TU_GID"` al servicio.
- `docker compose down -v` borra el volumen, y con él tus títulos, miniaturas, ajustes y fondo. Para respaldarlos, copia del volumen `/data/videoteca.db`, `/data/settings.json`, `/data/thumbs` y `/data/fondo`.

## Cómo está hecho

- **Backend:** Python 3.12 + Flask + gunicorn, a propósito con un solo proceso y varios hilos, porque el índice y la cola de análisis viven en memoria. SQLite (WAL) guarda el índice, los títulos y las miniaturas elegidas.
- **Video:** ffprobe lee los metadatos; ffmpeg hace las miniaturas, las vistas previas de la barra (si están prendidas; decodificando nada más los cuadros clave, con prioridad baja), los cuadros del editor, la conversión al vuelo, los subtítulos (a WebVTT) y la imagen de fondo. Los archivos se envían con peticiones por rangos en bloques de 1 MB, y el análisis y las miniaturas en segundo plano esperan mientras algo se reproduce (el reproductor avisa cada pocos segundos).
- **Idiomas:** todos los textos de la interfaz están en `app/i18n.py`. Para agregar un idioma, copia el bloque `"en"` (y sus frases), tradúcelo y agrega su código a `LANGS` y `LOCALES`.
- **Frontend:** HTML, CSS y JavaScript sin frameworks ni paso de compilación. Fuentes Anton y Nunito Sans e íconos de Bootstrap Icons, todo incluido en el proyecto.
- Funciona detrás de un proxy en una subruta, porque todas las rutas de la página son relativas. Para que adelantar sea fluido, usa `proxy_buffering off;` en el proxy.
- Los comentarios del código están en español.

```
videoteca/
├── app/
│   ├── app.py               # servidor: páginas, API, envío de video
│   ├── library.py           # escaneo de carpetas, índice (SQLite), ffprobe/ffmpeg, miniaturas
│   ├── subs.py              # subtítulos (dentro del archivo o junto a él)
│   ├── fondo.py             # imagen de fondo personalizada
│   ├── i18n.py              # textos en español e inglés
│   ├── templates/index.html
│   └── static/              # estilos, JS, fuentes e íconos incluidos
├── docs/                    # capturas de los README (en/ y es/)
├── Dockerfile
├── docker-compose.yml
└── requirements.txt
```

## Aviso

videoteca solo muestra y reproduce archivos que ya están en tu equipo; no descarga nada. Guarda solo contenido que sea tuyo, cuya licencia lo permita o que tengas permiso de conservar. El botón *buscar en youtube* solo abre una búsqueda de YouTube con el nombre del archivo.

## Licencia

[Apache 2.0](LICENSE). Las fuentes Anton y Nunito Sans se distribuyen bajo la SIL Open Font License, y Bootstrap Icons bajo la licencia MIT; sus licencias están junto a cada una en `app/static/vendor/`.
