#!/usr/bin/env bash
# Espera os checks de uma PR de bot e mergeia (#16376, #8489).
# Usado por regen-home.yml e weekly-bug-heatmap.yml.
#
# Env: PR (número), HEAD_SHA (commit enviado), GH_TOKEN (GITHUB_TOKEN, só
# leitura), MERGE_TOKEN (token do App). O token do App não tem Actions:read,
# que `gh pr checks` pede; por isso a leitura usa o GITHUB_TOKEN.
#
# Sem check nenhum é erro: a PR aberta com o token do App dispara a CI.
set -euo pipefail
export HEAD_SHA

# Só conta check quando a PR já aponta para o commit enviado.
count() {
  gh pr view "$PR" --json headRefOid,statusCheckRollup \
    -q 'if .headRefOid == env.HEAD_SHA then (.statusCheckRollup | length) else 0 end' 2>/dev/null || echo "0"
}

n=0
for _ in $(seq 1 30); do
  n=$(count)
  [ "${n:-0}" -gt 0 ] && break
  sleep 10
done
if [ "${n:-0}" -eq 0 ]; then
  echo "::error::Nenhum check apareceu na PR #$PR em 5min; não mergeio sem CI."
  exit 1
fi

# Os checks vêm de vários workflows e jobs com `needs:` e não se registram no
# mesmo instante: repete o --watch até a contagem estabilizar.
prev=""
stable=false
for _ in $(seq 1 20); do
  gh pr checks "$PR" --watch --fail-fast
  n=$(count)
  if [ "$n" != "0" ] && [ "$n" = "$prev" ]; then
    stable=true
    break
  fi
  prev=$n
  sleep 20
done
if [ "$stable" != true ]; then
  echo "::error::Contagem de checks da PR #$PR não estabilizou; não mergeio."
  exit 1
fi

# Check vermelho aborta antes daqui (`set -e`): a PR fica aberta.
GH_TOKEN="$MERGE_TOKEN" gh pr merge "$PR" --squash --delete-branch --match-head-commit "$HEAD_SHA"
