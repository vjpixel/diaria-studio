#!/usr/bin/env bash
# #17760 — em `public/p` o regen das 06:00 só troca a nav de página que já
# existe. Confere o índice staged (depois do apply-bot-patch.sh, antes do
# commit) e recusa o resto: página nova ou apagada, rename, symlink, mudança de
# modo, outro arquivo e página demais.
#
# Teto de 10: o dia normal muda 1 ou 2 páginas, e a publicação de cada noite já
# repõe o link das duas edições anteriores, então nem dias sem regen acumulam.
# 10 são duas semanas de edições (seg a sex) sem nenhum dos dois. Mudança no
# template da nav reescreve o acervo inteiro e vai em PR própria, com as páginas.
set -euo pipefail

MAX=10
DIR=workers/site/public/p

# `:modo_antigo modo_novo sha sha status<TAB>caminho`. Caminho com caractere de
# controle sai entre aspas e não casa: recusado.
raw=$(git -c core.quotePath=false diff --cached --raw --no-renames -- "$DIR")

ok_line="^:100644 100644 [0-9a-f]+ [0-9a-f]+ M"$'\t'"$DIR/[^/]+/index\.html$"
count=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if ! [[ "$line" =~ $ok_line ]]; then
    echo "::error::O patch do regen só pode modificar $DIR/*/index.html existente (modo, status, caminho recusados): $line"
    exit 1
  fi
  count=$((count + 1))
done <<< "$raw"

if [ "$count" -gt "$MAX" ]; then
  echo "::error::O patch do regen mexe em $count páginas de $DIR (teto: $MAX). Rode 'npx tsx scripts/backfill-archive-page-links-seo.ts --sync-nav-only' numa PR, confira o diff e rode o workflow de novo."
  exit 1
fi
