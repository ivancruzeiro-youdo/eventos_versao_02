#!/usr/bin/env bash
# Deploy para produção (EC2 + Docker) — youdo-v2
#
# Uso:
#   ./scripts/deploy.sh web      # rebuild + recria container web
#   ./scripts/deploy.sh api      # build da imagem da API (código + schema + commit gravados) e recria o container
#   ./scripts/deploy.sh schema   # = api (o prisma generate já vai dentro da imagem)
#   ./scripts/deploy.sh all      # api + web
#
# Travas (incidente de 17/12/2026 — o container da API foi recriado a partir de uma imagem de
# agosto e sem o docker/.env; rodou meio dia com código velho e o sync diário estragou eventos):
#   - o deploy RECUSA se houver mudança não commitada, se não estiver na main, ou se a main local
#     estiver atrás/à frente do GitHub (faça pull/push antes). Emergência: DEPLOY_FORCE=1 (registrado);
#   - o código da API vai DENTRO da imagem (antes era docker cp: recriar o container perdia tudo);
#   - cada deploy grava no AuditLog o commit (`api_deploy`/`web_deploy`); a API confere ao subir
#     (apps/api/src/lib/boot-guard.ts) e, se não bater ou faltar variável, avisa os admins e NÃO
#     liga o sync automático de contratos;
#   - o container é sempre recriado de dentro de docker/ (lê o docker/.env) e o script confere
#     /health (commit) e as variáveis obrigatórias depois de subir.
#
# NUNCA recrie os containers à mão (docker compose up/run de outra pasta): use este script.
#
# Pré-requisito: chave SSH legível em /tmp/ev2key.pem
#   cp ~/Documents/eventos-v2-key.pem /tmp/ev2key.pem && chmod 600 /tmp/ev2key.pem

set -euo pipefail

KEY=/tmp/ev2key.pem
EC2=ec2-user@eventos.youdobrasil.com.br
SSH="ssh -i $KEY -o StrictHostKeyChecking=no -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
SCP="scp -i $KEY -o StrictHostKeyChecking=no -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
REMOTE=/home/ec2-user/youdo-v2
API_URL=https://eventos.youdobrasil.com.br
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FORCED=false
GIT_SHA=""

if [ ! -r "$KEY" ]; then
  echo "ERRO: $KEY não encontrado. Rode:"
  echo "  cp ~/Documents/eventos-v2-key.pem /tmp/ev2key.pem && chmod 600 /tmp/ev2key.pem"
  exit 1
fi

MODE="${1:-}"
case "$MODE" in web|api|schema|all) ;; *) echo "Uso: $0 web|api|schema|all"; exit 1 ;; esac

# Produção só recebe exatamente o que está na main do GitHub.
preflight() {
  cd "$ROOT"
  git fetch -q origin
  local problems="" behind ahead
  [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || problems="$problems
  - não está na branch main"
  [ -z "$(git status --porcelain)" ] || problems="$problems
  - há mudanças não commitadas (git status)"
  behind=$(git rev-list --count HEAD..origin/main)
  ahead=$(git rev-list --count origin/main..HEAD)
  [ "$behind" = "0" ] || problems="$problems
  - a main local está $behind commit(s) ATRÁS do GitHub (git pull --rebase)"
  [ "$ahead" = "0" ] || problems="$problems
  - há $ahead commit(s) não enviados ao GitHub (git push)"
  if [ -n "$problems" ]; then
    if [ "${DEPLOY_FORCE:-}" = "1" ]; then
      echo ""; echo "!!! DEPLOY_FORCE=1 — subindo MESMO ASSIM, apesar de:$problems"; echo ""
      FORCED=true
    else
      echo ""; echo "DEPLOY RECUSADO — produção só recebe exatamente o que está na main do GitHub:$problems"; echo ""
      exit 1
    fi
  fi
  GIT_SHA=$(git rev-parse HEAD)
}

# Registra no AuditLog qual commit foi pra produção — a API confere isso ao subir (lib/boot-guard.ts).
record_deploy() {
  local component="$1" who
  who=$( (git -C "$ROOT" config user.name || whoami) | tr -cd "[:alnum:] ._-")
  $SSH $EC2 "docker exec -i EVENTOS_V2-postgres sh -c 'psql -U \$POSTGRES_USER -d \$POSTGRES_DB -q -v ON_ERROR_STOP=1'" <<SQL
INSERT INTO "AuditLog" (id, action, "entityType", "entityId", after, "createdAt")
VALUES (gen_random_uuid()::text, '${component}_deploy', 'System', '${component}',
        jsonb_build_object('sha', '$GIT_SHA', 'by', '$who', 'forced', $FORCED), now());
SQL
}

sync_sources() {
  echo "==> rsync de TODOS os fontes para o host EC2 (cópia de referência; o build é local)"
  rsync -az --delete -e "$SSH" "$ROOT/apps/web/src/"  "$EC2:$REMOTE/apps/web/src/"
  rsync -az --delete -e "$SSH" "$ROOT/apps/api/src/"  "$EC2:$REMOTE/apps/api/src/"
  rsync -az -e "$SSH" "$ROOT/apps/web/Dockerfile" "$ROOT/apps/web/next.config.js" "$EC2:$REMOTE/apps/web/" 2>/dev/null || true
  rsync -az -e "$SSH" "$ROOT/apps/api/Dockerfile" "$EC2:$REMOTE/apps/api/" 2>/dev/null || true
  rsync -az -e "$SSH" "$ROOT/packages/db/prisma/schema.prisma" "$EC2:$REMOTE/packages/db/prisma/"
}

deploy_api() {
  # Build local (buildx amd64), igual ao web — o EC2 (t3.small) não compila nada.
  echo "==> Build da imagem da API LOCAL (linux/amd64) — commit ${GIT_SHA:0:7}"
  cd "$ROOT"
  docker buildx build --platform linux/amd64 --build-arg GIT_SHA="$GIT_SHA" \
    -t youdo-api:latest -t "youdo-api:${GIT_SHA:0:12}" -f apps/api/Dockerfile . --load

  echo "==> Exportando imagem e enviando pro EC2"
  local TARBALL="/tmp/youdo-api-image.tar.gz"
  docker save youdo-api:latest "youdo-api:${GIT_SHA:0:12}" | gzip > "$TARBALL"
  $SCP "$TARBALL" "$EC2:/tmp/youdo-api-image.tar.gz"
  rm -f "$TARBALL"

  $SSH $EC2 "docker load -i /tmp/youdo-api-image.tar.gz && rm -f /tmp/youdo-api-image.tar.gz"
  record_deploy api

  echo "==> Recriando o container da API (de dentro de docker/, pra ler o docker/.env)"
  $SSH $EC2 "cd $REMOTE/docker && docker compose -f docker-compose.prod.yml up -d --no-deps --no-build --force-recreate api"

  echo "==> Conferindo a API no ar"
  local ok="" i
  for i in $(seq 1 40); do
    sleep 3
    if $SSH $EC2 "docker exec EVENTOS_V2-api wget -qO- http://localhost:3001/health" 2>/dev/null | grep -q "\"commit\":\"$GIT_SHA\""; then ok=1; break; fi
  done
  [ -n "$ok" ] || { echo "ERRO: a API não respondeu com o commit $GIT_SHA em /health"; exit 1; }
  $SSH $EC2 "docker exec EVENTOS_V2-api sh -c 'test -n \"\$YOUDOCHAT_API_KEY\" && test -n \"\$JWT_SECRET\" && test -n \"\$DATABASE_URL\"'" \
    || { echo "ERRO: container da API sem YOUDOCHAT_API_KEY/JWT_SECRET/DATABASE_URL — docker/.env não foi lido!"; exit 1; }
  sleep 2
  $SSH $EC2 "docker logs EVENTOS_V2-api 2>&1 | grep 'boot-guard' | tail -1" || true
  echo "OK: API no commit ${GIT_SHA:0:7}. Se houver coluna nova no schema, rode o SQL da migration no postgres."
}

deploy_web() {
  # O build do Next.js (webpack/terser) é pesado o bastante pra fazer o EC2 (t3.small, 2GB RAM)
  # trocar página em disco enquanto os containers de produção continuam rodando ao vivo — builds
  # que levam ~1-2min localmente passavam a levar 3-4min lá, e havia risco real de OOM matar um
  # container (Postgres/API não têm limite de memória definido). Por isso o build roda aqui na
  # máquina local (16GB, ~10 cores) via buildx cross-compilando pra linux/amd64 (o EC2 é x86_64,
  # não Graviton) — o EC2 só recebe a imagem pronta e recria o container, sem nunca compilar nada.
  echo "==> Build da imagem web LOCAL (linux/amd64 via buildx) — evita build no EC2 (pouca RAM)"
  cd "$ROOT"
  docker buildx build --platform linux/amd64 \
    --build-arg NEXT_PUBLIC_API_URL="$API_URL" \
    -t youdo-web:latest -f apps/web/Dockerfile . --load

  echo "==> Exportando imagem e enviando pro EC2"
  TARBALL="/tmp/youdo-web-image.tar.gz"
  docker save youdo-web:latest | gzip > "$TARBALL"
  $SCP "$TARBALL" "$EC2:/tmp/youdo-web-image.tar.gz"
  rm -f "$TARBALL"

  echo "==> Carregando imagem e recriando o container no EC2"
  $SSH $EC2 "
    docker load -i /tmp/youdo-web-image.tar.gz &&
    rm -f /tmp/youdo-web-image.tar.gz &&
    cd $REMOTE/docker &&
    docker compose -f docker-compose.prod.yml stop web &&
    docker compose -f docker-compose.prod.yml rm -f web &&
    docker compose -f docker-compose.prod.yml up -d --no-build web &&
    sleep 6 && docker logs EVENTOS_V2-web 2>&1 | grep -m1 'Ready'
  "
  echo "==> Verificando que o bundle aponta para $API_URL"
  $SSH $EC2 "docker exec EVENTOS_V2-web sh -c 'grep -rlo \"eventos.youdobrasil.com.br\" /app/apps/web/.next/static/chunks/ | head -1'" \
    || { echo 'ERRO: bundle sem a URL de produção — build arg não foi aplicado!'; exit 1; }
  record_deploy web
}

preflight
sync_sources
case "$MODE" in
  web)        deploy_web ;;
  api|schema) deploy_api ;;
  all)        deploy_api; deploy_web ;;
esac
echo ""
echo "✓ Deploy '$MODE' concluído (commit ${GIT_SHA:0:7})."
