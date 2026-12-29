FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp TZ=America/Sao_Paulo

# Base runtime: TLS certificates for the browser's own downloads, curl for the
# Chrome package below, Xvfb for the window Chrome expects, and the timezone
# database TZ resolves against.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xvfb tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

# Chrome keeps its own layer, so a font or Python change does not download it again.
RUN apt-get update \
    && curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/chrome.deb \
    && apt-get install -y --no-install-recommends /tmp/chrome.deb \
    && rm -rf /var/lib/apt/lists/* /tmp/chrome.deb

# Desktop font fallbacks used by Chrome, including emoji, then the Ubuntu and
# Pop!_OS packages that match the working desktop font set without mounting
# fonts from the host. One layer, because they are installed and change together.
RUN apt-get update && apt-get install -y --no-install-recommends \
        fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core \
    && curl -fsSL 'https://apt.pop-os.org/release/pool/noble/fonts/2da23d5e76bf724c49875e8fd328e1fd5a6de80e/pop-fonts_1.0.3~1629904758~24.04~2da23d5_all.deb' -o /tmp/pop-fonts.deb \
    && curl -fsSL 'https://archive.ubuntu.com/ubuntu/pool/main/f/fonts-ubuntu/fonts-ubuntu_0.869+git20240321-0ubuntu1_all.deb' -o /tmp/fonts-ubuntu.deb \
    && echo 'f5c872d750e4e663938659e7601f62e1a90b949999383c914b39303fdf24bcae  /tmp/pop-fonts.deb' | sha256sum -c - \
    && echo '52c09a231239029c0b53167d7dffd0c9d6a714d5eaf83e758fc15c9718e3b653  /tmp/fonts-ubuntu.deb' | sha256sum -c - \
    && apt-get install -y --no-install-recommends fonts-open-sans /tmp/pop-fonts.deb /tmp/fonts-ubuntu.deb \
    && rm -rf /var/lib/apt/lists/* /tmp/pop-fonts.deb /tmp/fonts-ubuntu.deb

# PDF text extraction, and libatomic1 because Playwright's bundled node links
# against it and slim does not ship it.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils libatomic1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies are installed from pyproject.toml before the source is copied, so
# editing src/ only rebuilds the package itself below instead of reinstalling them.
COPY pyproject.toml ./
RUN --mount=type=cache,target=/var/cache/pip \
    python -c 'import subprocess,sys,tomllib; deps=tomllib.load(open("pyproject.toml","rb"))["project"]["dependencies"]; print("dependencies:", *deps); subprocess.check_call([sys.executable,"-m","pip","install","--disable-pip-version-check","--cache-dir","/var/cache/pip",*deps])'

COPY src/ src/
RUN --mount=type=cache,target=/var/cache/pip \
    pip install --disable-pip-version-check --cache-dir /var/cache/pip --no-deps .

COPY README.md runner.py docker_run.py ./
COPY scripts/ scripts/
COPY tests/ tests/
USER 1000:1000
ENTRYPOINT ["python", "runner.py"]
