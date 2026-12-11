#!/bin/sh
set -eu
export TSE_PYTHON=/opt/venv/bin/python

# Xvfb sobe aqui, não via xvfb-run: como PID 1, o xvfb-run fica preso no `wait`
# do SIGUSR1 do Xvfb e a aplicação nunca inicia. Iniciar o servidor X direto,
# esperando a disponibilidade do display, é determinístico e mantém o stdout do
# processo principal ligado ao `docker logs`.
DISPLAY_NUM="${TSE_DISPLAY_NUM:-99}"
Xvfb ":$DISPLAY_NUM" -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

export DISPLAY=":$DISPLAY_NUM"
ready=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 \
         26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 \
         49 50; do
  if xdpyinfo -display ":$DISPLAY_NUM" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$XVFB_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

if [ "$ready" -ne 1 ]; then
  echo "display :$DISPLAY_NUM indisponível" >&2
  cat /tmp/xvfb.log >&2 || true
  kill "$XVFB_PID" 2>/dev/null || true
  exit 1
fi

exec "$@"
