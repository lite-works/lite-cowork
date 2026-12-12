FROM python:3.11.17-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OMP_NUM_THREADS=2
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/lile
LABEL io.lile.ordering-workers="r1"
COPY requirements.txt forecast.py ocr.py ./
RUN python -m pip install --no-cache-dir --disable-pip-version-check -r requirements.txt \
    && chown -R 10001:10001 /opt/lile
USER 10001:10001
WORKDIR /work
