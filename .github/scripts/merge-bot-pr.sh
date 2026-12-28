#!/usr/bin/env bash
# Espera os checks de uma PR de bot e mergeia (#16376, #8489).
# Usado por regen-home.yml e weekly-bug-heatmap.yml.
#
# Env: PR (número), HEAD_SHA (commit enviado), GH_TOKEN (GITHUB_TOKEN, só
# leitura), MERGE_TOKEN (token do App). O token do App não tem Actions:read,
# que `gh pr checks` pede; por isso a leitura usa o GITHUB_TOKEN.
#
# Sem check nenhum é erro: a PR aberta com o token do App dispara a CI.
# Erro passageiro da API é retentado (#16865); teste instável, não: isso pede
# nova run (na home, o watchdog redispara).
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
# Erro da API e check vermelho saem com o mesmo código: retentar os dois é
# inofensivo (o vermelho volta a falhar na hora).
watch_checks() {
  local i
  for i in 1 2 3; do
    gh pr checks "$PR" --watch --fail-fast && return 0
    echo "::warning::gh pr checks falhou na PR #$PR (tentativa $i de 3)."
    [ "$i" -lt 3 ] && sleep 30
  done
  return 1
}

prev=""
stable=false
for _ in $(seq 1 20); do
  watch_checks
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

# Check vermelho aborta antes daqui (`set -e`), mas check CANCELADO sai 0 no
# `gh pr checks`: confere o bucket de cada um. Com `--json` o gh sai 0 seja qual
# for o resultado, então o que vale é a lista; erro da API não libera o merge.
listed=false
for i in 1 2 3; do
  if bad=$(gh pr checks "$PR" --json bucket,name \
    --jq '.[] | select(.bucket != "pass" and .bucket != "skipping") | "\(.name): \(.bucket)"'); then
    listed=true
    break
  fi
  echo "::warning::Não consegui listar os checks da PR #$PR (tentativa $i de 3)."
  [ "$i" -lt 3 ] && sleep 30
done
if [ "$listed" != true ] || [ -n "$bad" ]; then
  echo "::error::PR #$PR com check fora de pass/skipping ou ilegível; não mergeio. ${bad:-}"
  exit 1
fi

# Só avisa: o merge já deu certo e o exit code não muda (#17285).
warn_leftover_branch() {
  local branch refs
  if ! branch=$(gh pr view "$PR" --json headRefName -q .headRefName) || [ -z "$branch" ] ||
    ! refs=$(gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/heads/$branch" --jq '.[].ref'); then
    echo "::warning::PR #$PR mergeada; não consegui conferir se a branch remota foi apagada."
    return 0
  fi
  # matching-refs casa por prefixo: só a linha exata conta.
  if grep -qxF "refs/heads/$branch" <<<"$refs"; then
    echo "::warning::PR #$PR mergeada, mas a branch remota $branch ficou. Apague à mão."
  fi
}

# `--match-head-commit` torna a repetição segura.
# `--repo` faz o gh não mexer na branch local: no checkout de `github.sha` não
# há `master`, e ele sairia antes de apagar a branch remota (#17285).
for i in 1 2 3; do
  if GH_TOKEN="$MERGE_TOKEN" gh pr merge "$PR" --repo "$GITHUB_REPOSITORY" --squash --delete-branch --match-head-commit "$HEAD_SHA"; then
    warn_leftover_branch
    exit 0
  fi
  # A resposta pode se perder com o merge já feito (ou só o delete da branch falhar).
  state=$(gh pr view "$PR" --json state -q .state 2>/dev/null || echo "")
  if [ "$state" = "MERGED" ]; then
    warn_leftover_branch
    exit 0
  fi
  echo "::warning::gh pr merge falhou na PR #$PR (tentativa $i de 3)."
  [ "$i" -lt 3 ] && sleep 30
done
echo "::error::Não consegui mergear a PR #$PR."
exit 1
