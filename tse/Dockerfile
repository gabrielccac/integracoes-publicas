FROM mcr.microsoft.com/playwright:v1.65.1-noble

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    TSE_PYTHON=/opt/venv/bin/python \
    PATH=/opt/venv/bin:$PATH

WORKDIR /app
COPY requirements-browser.txt ./
RUN node -e "if(Number(process.versions.node.split('.')[0])<22)process.exit(1)" \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3-venv xvfb xauth \
    && python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements-browser.txt \
    && rm -rf /var/lib/apt/lists/* /root/.cache/pip

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npx playwright install chrome \
    && rm -rf /var/lib/apt/lists/* /root/.npm

# Uma máquina de CI desnuda — sem fontes, sem WebGL, em inglês — é pontuada como
# automação pelo antifraude do portal: o desafio aparece e o token é recusado
# mesmo quando resolvido. Fontes, Mesa (WebGL por llvmpipe, como num Linux sem
# GPU dedicada) e locale pt-BR aproximam o ambiente de um desktop comum.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-tk \
        fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
        libgl1-mesa-dri libglx-mesa0 libegl-mesa0 mesa-utils \
        locales tzdata \
    && localedef -i pt_BR -c -f UTF-8 /usr/lib/locale/pt_BR.UTF-8 \
    && ln -sf /usr/share/zoneinfo/America/Sao_Paulo /etc/localtime \
    && rm -rf /var/lib/apt/lists/*

ENV LANG=pt_BR.UTF-8 \
    LC_ALL=pt_BR.UTF-8 \
    TZ=America/Sao_Paulo

COPY src ./src
COPY test ./test
COPY validation/*.mjs ./validation/
COPY validation/fixtures/offline-browser.mjs ./validation/fixtures/
COPY validation/docker/entrypoint.sh validation/docker/smoke.mjs ./validation/docker/
RUN sed -i 's/\r$//' validation/docker/entrypoint.sh \
    && chmod +x validation/docker/entrypoint.sh \
    && mkdir -p /app/certidoes /app/validation/results \
    && chown -R pwuser:pwuser /app

USER pwuser
ENTRYPOINT ["/app/validation/docker/entrypoint.sh"]
CMD ["node", "src/server.js"]
