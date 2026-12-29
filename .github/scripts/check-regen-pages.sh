#!/usr/bin/env bash
# #17760 — em `public/p` o regen das 06:00 só troca a nav de página que já
# existe. Confere o índice staged (depois do apply-bot-patch.sh, antes do
# commit) e recusa o resto: página nova ou apagada, rename, symlink, mudança de
# modo, outro arquivo, mudança fora do bloco `<nav class="archive-nav">` e página
# demais. O que vai DENTRO do bloco não é conferido.
#
# Teto de 10: o dia normal muda 1 ou 2 páginas, e a publicação de cada noite já
# repõe o link das duas edições anteriores, então nem dias sem regen acumulam.
# 10 são duas semanas de edições (seg a sex) sem nenhum dos dois. Mudança no
# template da nav reescreve o acervo inteiro e vai em PR própria, com as páginas.
set -euo pipefail
shopt -s inherit_errexit # falha do cat-file dentro de $(without_nav) também derruba
export LC_ALL=C # comparação por byte; em UTF-8 a expansão do bash fica lenta

MAX=10
DIR=workers/site/public/p

# `:modo_antigo modo_novo sha sha status<TAB>caminho`. Caminho com caractere de
# controle sai entre aspas e não casa: recusado.
raw=$(git -c core.quotePath=false diff --cached --raw --no-abbrev --no-renames -- "$DIR")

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

# Conteúdo do blob sem o 1º bloco da nav de edições. O `x` preserva as quebras
# finais, que o `$(...)` comeria.
without_nav() {
  local page open='<nav class="archive-nav"' rest
  page=$(git cat-file blob "$1" && printf x)
  if [[ "$page" == *"$open"* ]]; then
    rest=${page#*"$open"}
    page=${page%%"$open"*}${rest#*</nav>}
  fi
  printf '%s' "$page"
}

while read -r _ _ old new _ path; do
  [ -z "$old" ] && continue
  before=$(without_nav "$old")
  after=$(without_nav "$new")
  if [ "$before" != "$after" ]; then
    echo "::error::O patch do regen muda $path fora do bloco archive-nav."
    exit 1
  fi
done <<< "$raw"
