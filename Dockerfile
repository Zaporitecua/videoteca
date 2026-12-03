FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST_MOUNT=/host \
    DATA_DIR=/data

# ffmpeg/ffprobe: lectura de metadatos, miniaturas y el modo compatible
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ /app/

# Corre sin root. UID 1000 es el usuario normal de WSL/Ubuntu, así que puede leer tus videos.
RUN useradd -u 1000 -M -d /app videoteca \
 && mkdir -p /data && chown videoteca:videoteca /data
USER videoteca

EXPOSE 8080
VOLUME ["/data"]

# Un solo proceso con varios hilos: el índice y la cola de análisis viven en memoria.
# Sin sendfile: sobre el disco de Windows montado en WSL es poco confiable.
CMD ["gunicorn", "-w", "1", "--threads", "24", "-b", "0.0.0.0:8080", "--timeout", "120", "--no-sendfile", "app:app"]
