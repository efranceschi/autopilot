# Imagem do servidor Auto Pilot. Os exemplos em docker/ mostram como subir
# com o Postgres em cada modo de login (sem login em localhost, e-mail e senha, OIDC).
#
#   docker build -t autopilot .
#
# O servidor guarda as chaves (assinatura das máquinas, cifra do token do Claude)
# em /app/data: monte um volume ali e inclua-o no backup junto com o banco.

# 1. Dependências e binários do agente (Go só nesta etapa)
FROM node:22-bookworm-slim AS build
COPY --from=golang:1.27-bookworm /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile
COPY . .
# Binários do agente para todos os sistemas: o servidor os entrega sem Go nem acesso ao GitHub.
RUN pnpm build:agent dist/agent
# A imagem usa glibc (Debian): as variantes musl das dependências nativas só ocupam espaço.
RUN rm -rf node_modules/.pnpm/*-musl*

# 2. Imagem final, sem o Go
FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    AUTOPILOT_AGENT_DIST=/app/dist/agent \
    AUTOPILOT_UPDATES=off
VOLUME /app/data
EXPOSE 8787
CMD ["/app/node_modules/.bin/tsx", "apps/server/src/main.ts"]
