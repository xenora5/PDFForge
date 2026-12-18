FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    libreoffice-writer \
    libreoffice-impress \
    libreoffice-calc \
    libreoffice-common \
    ghostscript \
    poppler-utils \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-noto-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY converter/requirements.txt ./converter/requirements.txt
RUN pip install --no-cache-dir -r converter/requirements.txt

COPY index.html manifest.webmanifest sw.js ./
COPY assets ./assets
COPY styles ./styles
COPY src ./src
COPY vendor ./vendor
COPY converter/server.py ./converter/server.py

EXPOSE 8787

CMD ["uvicorn", "converter.server:app", "--host", "0.0.0.0", "--port", "8787"]
