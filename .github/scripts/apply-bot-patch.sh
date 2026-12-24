#!/usr/bin/env bash
# Aplica o patch gerado pelo job sem segredo e recusa qualquer mudança fora do
# escopo (#16865). Usado por regen-home.yml e weekly-bug-heatmap.yml.
#
# Uso: apply-bot-patch.sh <patch> <caminho>...   (arquivo ou diretório)
#
# `--include` sozinho não basta: ele filtra pelo nome de DESTINO, então um rename
# de fora para dentro do escopo apaga o arquivo de origem. Por isso o índice é
# conferido depois, com `--no-renames`.
set -euo pipefail

PATCH=$1
shift

include=()
for p in "$@"; do
  include+=("--include=$p" "--include=$p/*")
done
git apply --index "${include[@]}" "$PATCH"

changed=$(git diff --cached --name-only --no-renames)
while IFS= read -r f; do
  [ -z "$f" ] && continue
  ok=false
  for p in "$@"; do
    case "$f" in "$p" | "$p"/*) ok=true ;; esac
  done
  if [ "$ok" != true ]; then
    echo "::error::O patch mexe fora do escopo: $f"
    exit 1
  fi
done <<< "$changed"
