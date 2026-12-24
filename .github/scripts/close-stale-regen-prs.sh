#!/usr/bin/env bash
# Fecha PRs abertas da home que já não valem (#16865). Usado por regen-home.yml.
#
# Env: GH_TOKEN (token do App), KEEP (número da PR desta run; vazio quando o
# master já tem o conteúdo e, portanto, todas estão obsoletas).
#
# Só branch `regen-home/AAAA-MM-DD` deste repositório. Falhar não derruba a run:
# a home do dia vale mais que a faxina.
set -uo pipefail

PRS=$(gh pr list --base master --state open --limit 100 \
  --json number,headRefName,isCrossRepository \
  --jq '.[] | select((.isCrossRepository | not) and (.headRefName | test("^regen-home/[0-9]{4}-[0-9]{2}-[0-9]{2}$"))) | .number') || {
  echo "::warning::Não consegui listar as PRs antigas da home."
  exit 0
}

for n in $PRS; do
  [ "$n" = "${KEEP:-}" ] && continue
  gh pr close "$n" --delete-branch --comment "Substituída por uma regeneração mais nova da home." \
    || echo "::warning::Não consegui fechar a PR antiga #$n."
done
