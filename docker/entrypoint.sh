#!/bin/sh
# Prepara o clone do Auto Pilot no volume e sobe o servidor.
# Roda a cada start do container, inclusive depois de uma atualização pela interface.
set -eu
APP=/srv/autopilot

if [ ! -d "$APP/.git" ]; then
  if [ -n "$(ls -A "$APP")" ]; then
    echo "$APP não está vazio e não é um clone do git: apague o volume e suba de novo." >&2
    exit 1
  fi
  echo "Clonando $AUTOPILOT_GIT_URL ($AUTOPILOT_GIT_BRANCH) em $APP..."
  git clone --branch "$AUTOPILOT_GIT_BRANCH" "$AUTOPILOT_GIT_URL" "$APP"
fi

cd "$APP"
# Rápido quando nada mudou; completa uma instalação que um reinício tenha interrompido.
CI=true pnpm install --frozen-lockfile --prefer-offline

exec node_modules/.bin/tsx apps/server/src/main.ts
