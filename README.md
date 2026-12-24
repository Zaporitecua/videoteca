# videoteca

**English** · [Español](README.es.md)

**Your video folder, browsed like YouTube. Self-hosted, in a container.** Point it at the folder where you keep your downloaded videos: it shows folders and videos in a grid, plays them in the browser and lets you give each one **a nicer title** and **the thumbnail you choose**, without renaming or touching your files.

![vibe-coded](https://img.shields.io/badge/vibe--coded-made_with_AI-b8323a)
![Docker](https://img.shields.io/badge/Docker-ready-1d1b1f?logo=docker&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-24346e?logo=python&logoColor=white)
![ffmpeg](https://img.shields.io/badge/ffmpeg-inside-ebe5d9)
![i18n](https://img.shields.io/badge/UI-EN_%7C_ES-ebe5d9)
![License](https://img.shields.io/badge/license-Apache_2.0-ebe5d9)

> [!NOTE]
> **This is a vibe-coded project.** Almost all of the code was written by talking to an AI (Claude, by Anthropic): I described what I wanted, how it should look and what was broken, and the AI wrote and tested the code. I use it and it works, but it hasn't gone through a formal code review. Use it with good judgment, especially if you expose it beyond your own network.

![videoteca home screen](docs/en/home.jpg)

## What is it?

I like to *own* the things I watch: music videos, live sets, visual art that sometimes disappears from YouTube from one day to the next. So I download them and keep them on my own drive, with their original file names so I can look them up later. That works, but browsing a folder full of `artist_-_song_(Official_Video)_[4K].mp4` is ugly. videoteca is the nice front end for that folder. It pairs well with [ytdl-web](https://github.com/Zaporitecua/ytdl-web): one downloads, the other shows.

- **Folders as playlists.** Your folders and subfolders show up as stacks of thumbnails, and the videos in a grid with duration, resolution and size. Sort by name, date added, length or size, or include every subfolder at once.
- **Your title, your thumbnail. Optional.** If you change nothing, it uses the file name and an automatic thumbnail. If you want:
  - **Title:** whatever you like. *Clean up* strips things like `(Official Video)`, `[4K]` or underscores; *Original* brings back the file name.
  - **Thumbnail:** automatic, **an exact frame** (slider, frame by frame, a strip of 12 frames, or "use the player's current frame"), the **embedded cover** of the file (yt-dlp puts the original YouTube thumbnail there), or **your own image**. Everything is fitted to 16:9; vertical or 4:3 videos are padded with a blurred copy of the same frame.
- **A player like YouTube's**, with its own controls so everything is always in sight: play, next, volume, **subtitles**, **audio track** (for videos with several languages or commentary; it remembers the language you pick for the next ones), **playback speed** (0.25× to 2×), **loop** (repeats the video until you turn it off), picture in picture, **theater mode** (full width, with the folder list below) and fullscreen. With keyboard shortcuts: `k` or space to pause, `←` `→` 5 s, `j` `l` 10 s, `f` fullscreen, `t` theater mode, `c` subtitles, `+` `-` subtitle size, `m` mute, `r` loop, `b` mark a chapter, `Ctrl` + `←` `→` previous or next chapter, `<` `>` speed, `i` stats (dropped frames, buffer, mode; handy to find where a stutter comes from).
- **Previews on the progress bar**: hover over it (or drag it) and a small frame of that moment shows up above the time, like on YouTube. **Off by default** (`PREVIEWS=1` in `.env` turns them on) because of what they cost: to make each one the whole file is read, so the first time the app goes through every video in the library, one by one, only while nothing is playing. Once made they're kept (one picture of a few hundred KB per video) and after that only new videos get one. If the video you open doesn't have one yet, it's made right away, reading slowly so playback doesn't stutter. Until it's ready, the bar shows just the time. Previews of videos you delete aren't removed on their own (so a disconnected drive doesn't wipe them all); **settings** has a button to delete the ones no longer in use, and it refuses to run while the video folder can't be found.
- **Subtitles** that come inside the file (MKV, MP4, WebM; yt-dlp's `--embed-subs`) or sit next to it with the same name, the way yt-dlp's `--write-subs` leaves them (`video.mp4` + `video.en.srt`). `.srt`, `.vtt` and `.ass` all work (anime `.ass` files lose their vector drawings and repeated layers, and signs go on top). Once you turn them on, the next videos turn them on in the same language. Their size goes from 75% to 200% (CC menu, or `+` `-`).
- **Your own chapters**, like YouTube's but without writing a description: press `b` while watching, type a name and hit Enter (it works in full screen too). They show up as marks on the progress bar, with the name on hover and next to the time, and a list below the video lets you jump, rename, move them to the current moment or remove them. If the video already has chapters on YouTube, copy them from the description or its chapter list and paste them with `Ctrl+V` on the video page: a box opens so you can review and add them (or replace the ones you have). You can also copy yours in that same format. If the file already has chapters (yt-dlp's `--embed-chapters`), they show up on their own. They're stored on the server and follow the video even if you move it to another folder.
- **Continue watching** on the home page: the last video you left halfway, ready to continue without looking for it, with its folder one click away in case you'd rather watch something else from there. If you finished it, you get the next one in its folder (the next episode).
- **Picks up where you left off** (red bar on the thumbnail) and plays the **next** video in the folder when one ends (unless loop is on). *Clear progress* removes every bar.
- **Plays almost anything.** MP4, WebM and MKV with H.264, VP9 or AV1 play directly. Anything the browser can't handle (AVI, WMV, FLV, MPEG-4 Part 2, AC-3/DTS audio…) is converted on the fly with ffmpeg. If playback stalls, it resumes by itself a few seconds later.
- **Your files are never touched.** Your drives are mounted read-only. Titles and thumbnails follow each video by a fingerprint of its content, so **renaming or moving a file keeps them**.
- **Search** by title, file name or folder, accent-insensitive (shortcut: `/`). **Search on YouTube** by the original name, or copy it.
- **Optional background image**, faded on purpose so the videos stand out. None by default.
- **Light and dark theme**, **English and Spanish** (follows your browser; switch with the **ES · EN** toggle), works on a phone and **works offline**: fonts and icons are bundled.

<table>
  <tr>
    <td width="50%"><img src="docs/en/watch.jpg" alt="Watching a video, with the rest of the folder on the side"></td>
    <td width="50%"><img src="docs/en/editor.jpg" alt="Picking the exact frame for a thumbnail"></td>
  </tr>
  <tr>
    <td><img src="docs/en/theater-dark.jpg" alt="Theater mode in the dark theme"></td>
    <td><img src="docs/en/settings.jpg" alt="Settings: choosing the video folder"></td>
  </tr>
</table>

<p align="center"><img src="docs/en/mobile.jpg" width="300" alt="Phone view"></p>

> The videos in the screenshots are fictional demos generated with ffmpeg.

## Running it

All you need is **Docker** with **Docker Compose**. It was made and tested on Windows with Docker inside WSL2; on Linux and macOS it should work too, after setting `HOST_DIR` (see below).

```bash
git clone https://github.com/Zaporitecua/videoteca.git
cd videoteca
docker compose up -d --build
```

Open **http://localhost:8080**, click **settings** (the sliders icon, top right) and choose the folder where your videos live: browse the drives or type the path the way Windows shows it (`C:\Users\you\Videos`). You can change it anytime without touching the server.

The first build takes a couple of minutes because it installs ffmpeg; later builds take seconds. The first time it analyzes every video (duration, resolution, codecs) and generates thumbnails in the background; you can start watching right away. While a video is playing, that work waits until you pause so it doesn't take disk or CPU away from it. After that it only checks for changes every `SCAN_INTERVAL` seconds, or instantly with the ↻ button.

**Outside WSL** (native Linux, macOS), `/mnt` isn't where your files are. Copy `.env.example` to `.env` and set `HOST_DIR` to what the app may see, for example `HOST_DIR=/home/you` or `HOST_DIR=/Users/you`. On SELinux hosts (Fedora, RHEL, Oracle Linux) use `:ro,z` on that volume.

If port 8080 is already taken (for example by [ytdl-web](https://github.com/Zaporitecua/ytdl-web)), create a `.env` file with `PORT=8081` and open http://localhost:8081 instead.

### Useful commands

```bash
docker compose logs -f videoteca      # see what's going on
docker compose restart videoteca      # restart
docker compose down                   # stop it (your titles and thumbnails stay in the volume)
git pull && docker compose up -d --build   # update to the latest version of the project
```

### Without Compose

```bash
docker build -t videoteca .
docker run -d --name videoteca -p 8080:8080 \
  -v /mnt:/host:ro -v videoteca-datos:/data \
  --restart unless-stopped videoteca
```

`/mnt` is what the app may see of your computer (read-only). To use another folder, change it in both places: `-v /home/you:/host:ro -e HOST_DIR=/home/you`.

### Adding a password

There are no user accounts: it's meant for your own computer or home network. If other people can reach it, fill in `APP_PASSWORD` in `docker-compose.yml` and the browser will ask for a user (`APP_USER`, `admin` by default) and password before showing anything. **Don't expose it to the internet without a password**, and put it behind a reverse proxy with HTTPS (Nginx, Caddy, Traefik…): without HTTPS the password travels unencrypted.

Requests that change something (folder, titles, background) are only accepted when they come from the page itself, so another website you visit can't make them on your behalf.

## Your files stay untouched

- The container sees your drives **read-only** (`HOST_DIR` mounted with `:ro`).
- Titles, thumbnails, settings, your background image and the cache live in the `datos` volume (`/data`).
- Each video is identified by a fingerprint of its content (size + three chunks of the file), so **if you rename it, move it to another folder or change the library folder, it keeps its title and thumbnail**.
- The watch progress (red bars) is stored in each browser, not on the server.

## Compatibility mode

The browser plays MP4, WebM and MKV with H.264, VP9 or AV1 directly. For everything else, ffmpeg converts the video **on the fly** to fragmented MP4 (copying the video track when possible, so it's light) and the page shows its own seek bar. It's also used when you pick an audio track other than the first one, since the browser can only play that one. When the video track is copied it can only start on a keyframe, so a jump may begin a few seconds before the point you picked (time and subtitles stay exact). If a "native" video fails, it switches to this mode by itself; you can also turn it on with the *compatibility mode* button, which helps when a video shows up but has no sound.

## Background image

There's none by default. In **settings → background image** you upload your own (click or drag; JPG, PNG, WebP or GIF up to 64 MB, enough for a 4K image) and it changes instantly. It's shown faded and desaturated, as ambience: the videos are what stands out.

- The server checks it's really an image and saves it again (without the original file's metadata) in the `datos` volume, so it survives restarts and rebuilds.
- If it has a single-color background (like a vector wallpaper), that color is made transparent so only the artwork remains. You can turn that off with *remove solid background*.
- *Remove background* goes back to no image and **deletes your image from the server**.

At the top of `app/static/style.css` (with values for the light and the dark theme) you can tweak `--art-opacity` (how visible it is), `--art-pos` / `--art-size` (where it's anchored and how big) and `--accent` (accent color).

## Configuration

Everything is set with environment variables in `docker-compose.yml` (or in `.env`):

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | Port on your computer (only in `.env`; inside the container it's always 8080). |
| `HOST_DIR` | `/mnt` | What the app can see of your computer, read-only. On WSL, `/mnt` = your Windows drives. To limit it: `HOST_DIR=/mnt/c/Users/YOUR_USER`. |
| `VIDEOS_DIR` | empty | Optional starting folder; it's changed later from settings. |
| `LIBRARY_NAME` | empty | Name at the top. Empty = *My videoteca* / *Mi videoteca*. |
| `SCAN_INTERVAL` | `60` | Seconds between checks of the folder. |
| `FFMPEG_JOBS` | `2` | Videos analyzed and thumbnails generated in parallel. |
| `THUMB_WIDTH` | `960` | Thumbnail width. |
| `APP_USER` / `APP_PASSWORD` | `admin` / empty | If `APP_PASSWORD` is set, the browser asks for a user and password. |
| `MAX_UPLOAD_MB` | `64` | Largest background image that can be uploaded. |
| `PREVIEWS` | `0` | `1` turns on the progress bar previews. The first time it reads every video in the library (only while nothing is playing): lots of disk, some CPU. See `.env.example`. |

Notes:

- It runs as an unprivileged user (UID 1000, the default one on WSL/Ubuntu). If your videos are on a Linux disk and that user can't read them, add `user: "YOUR_UID:YOUR_GID"` to the service.
- `docker compose down -v` deletes the volume, and with it your titles, thumbnails, settings and background. To back them up, copy `/data/videoteca.db`, `/data/settings.json`, `/data/thumbs` and `/data/fondo` out of the volume.

## How it's built

- **Backend:** Python 3.12 + Flask + gunicorn, on purpose with a single worker and several threads, because the index and the analysis queue live in one process. SQLite (WAL) stores the index, titles and thumbnail choices.
- **Video:** ffprobe reads the metadata; ffmpeg makes the thumbnails, the bar previews (if turned on; decoding just the keyframes, at low priority), the frames for the editor, the on-the-fly conversion, the subtitles (to WebVTT) and the background image. Files are streamed with range requests in 1 MB chunks, and background analysis and thumbnails wait while something is playing (the player checks in every few seconds).
- **Languages:** all UI text lives in `app/i18n.py`. To add a language, copy the `"en"` block (and its phrases), translate it and add its code to `LANGS` and `LOCALES`.
- **Frontend:** HTML, CSS and JavaScript with no frameworks and no build step. Anton and Nunito Sans fonts plus Bootstrap Icons, all bundled with the project.
- It works behind a reverse proxy on a sub-path, since every route on the page is relative. For smooth seeking, use `proxy_buffering off;` on the proxy.
- Code comments are in Spanish.

```
videoteca/
├── app/
│   ├── app.py               # server: pages, API, video streaming
│   ├── library.py           # folder scanning, index (SQLite), ffprobe/ffmpeg, thumbnails
│   ├── subs.py              # subtitles (inside the file or next to it)
│   ├── fondo.py             # custom background image
│   ├── i18n.py              # UI text in Spanish and English
│   ├── templates/index.html
│   └── static/              # styles, JS, bundled fonts/icons
├── docs/                    # README screenshots (en/ and es/)
├── Dockerfile
├── docker-compose.yml
└── requirements.txt
```

## Disclaimer

videoteca only shows and plays files that are already on your computer; it doesn't download anything. Keep only content you own, content whose license allows it, or content you have permission to save. The *search on YouTube* button just opens a YouTube search with the file name.

## License

[Apache 2.0](LICENSE). The Anton and Nunito Sans fonts are distributed under the SIL Open Font License, and Bootstrap Icons under the MIT license; their licenses sit next to them in `app/static/vendor/`.
