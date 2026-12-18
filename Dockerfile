# Imagem do servidor Auto Pilot. Os exemplos em docker/ mostram como subir
# com o Postgres em cada modo de login (sem login em localhost, e-mail e senha, OIDC).
#
#   docker build -t autopilot .
#
# A imagem traz só o ambiente (Node, pnpm, git). No primeiro start, o código é
# clonado do git para o volume /srv/autopilot, e a página Atualizações avança esse
# clone como num servidor comum: busca a versão nova, instala as dependências e
# reinicia (o Docker sobe o container de novo), voltando sozinha à versão anterior
# se a nova falhar. Reconstruir a imagem não muda a versão do Auto Pilot.
#
# Volumes:
#   /srv/autopilot  o clone do git e as dependências
#   /data           as chaves (assinatura das máquinas, cifra dos tokens do Claude):
#                   faça backup junto com o banco
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && mkdir -p /srv/autopilot /data \
  && chown node:node /srv/autopilot /data
COPY docker/entrypoint.sh /usr/local/bin/autopilot-entrypoint
USER node
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    AUTOPILOT_GIT_URL=https://github.com/efranceschi/autopilot.git \
    AUTOPILOT_GIT_BRANCH=main \
    AUTOPILOT_RESTART=exit \
    AUTOPILOT_DATA_DIR=/data \
    AUTOPILOT_SECRET_KEY_FILE=/data/secret.key \
    AUTOPILOT_SIGNING_KEY_FILE=/data/signing-key.pem \
    AUTOPILOT_AGENT_BUILD_DIR=/data/agent-bin
WORKDIR /srv/autopilot
VOLUME ["/srv/autopilot", "/data"]
EXPOSE 8787
CMD ["autopilot-entrypoint"]
